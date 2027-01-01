// 檔案用途：測試 PipelineCallSession 的回合狀態機、應答提示音、全文字安全攔截、紅旗告警去重、插話打斷與無原文遙測。
// 所在層：test/voice；以 MockWebSocket 與模擬供應商驗證完整生命週期。
// 主要關聯：src/voice/pipelineSession.ts、src/voice/pipelineProtocol.ts 與 src/privacy/sensitiveFilter.ts。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resolvePipelineConfig } from "../../src/voice/pipelineProtocol"
import type { PipelineProviderClient } from "../../src/voice/pipelineProviders"
import { PipelineCallSession } from "../../src/voice/pipelineSession"
import { bytesToBase64 } from "../../src/voice/tts"

class MockClientSocket {
  readyState = 1
  sent: string[] = []
  closed = false
  private listeners = new Map<string, Array<(ev: { data?: unknown }) => void>>()

  addEventListener(type: string, cb: (ev: { data?: unknown }) => void): void {
    const arr = this.listeners.get(type) ?? []
    arr.push(cb)
    this.listeners.set(type, arr)
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    this.readyState = 3
    this.closed = true
  }

  emitMessage(payload: unknown): void {
    for (const cb of this.listeners.get("message") ?? []) {
      cb({ data: JSON.stringify(payload) })
    }
  }

  parsed(): Array<Record<string, unknown>> {
    return this.sent.map((raw) => {
      const value: unknown = JSON.parse(raw)
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        return Object.fromEntries(Object.entries(value))
      }
      return {}
    })
  }
}

const makeSpeechFrameBase64 = (bytes = 4000, amp = 5000): string => {
  const pcm = new Uint8Array(bytes)
  const view = new DataView(pcm.buffer)
  for (let i = 0; i < bytes / 2; i++) {
    view.setInt16(i * 2, i % 2 === 0 ? amp : -amp, true)
  }
  return bytesToBase64(pcm)
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

describe("PipelineCallSession", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("emits call_connected, ack tone excluded from TTFA, telemetry without transcripts, and persists turns", async () => {
    const ws = new MockClientSocket()
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    const persistTurn = vi.fn().mockResolvedValue(undefined)
    const onDistressSignal = vi.fn().mockResolvedValue(true)
    const onCallEnded = vi.fn().mockResolvedValue(undefined)
    let extraMs = 0

    const providers: PipelineProviderClient = {
      transcribe: vi.fn().mockImplementation(async () => {
        extraMs += 400
        return { transcript: "我剛去樓下走走", latencyMs: 400, provider: "deepgram" }
      }),
      streamReply: vi.fn().mockImplementation(async (_sys, _hist, userText, onDelta) => {
        if (userText === "早安開場") {
          onDelta("早安呀。")
          return {
            fullText: "早安呀。",
            ttftMs: 120,
            latencyMs: 180,
            model: "gemini-2.5-flash-lite"
          }
        }
        extraMs += 200
        onDelta("聽起來真舒服！")
        return {
          fullText: "聽起來真舒服！",
          ttftMs: 200,
          latencyMs: 300,
          model: "gemini-2.5-flash-lite"
        }
      }),
      streamTts: vi.fn().mockImplementation(async (_text, callbacks) => {
        extraMs += 250
        callbacks.onFirstChunk?.(250)
        callbacks.onPcmChunk(new Uint8Array([1, 2, 3, 4]))
        return { totalBytes: 4, ttfbMs: 250, latencyMs: 280, provider: "azure" }
      })
    }

    const session = new PipelineCallSession({
      callId: "c1",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "早安開場",
      config: resolvePipelineConfig({
        DEEPGRAM_API_KEY: "dg",
        AZURE_SPEECH_KEY: "a",
        AZURE_SPEECH_REGION: "eastasia"
      }),
      providers,
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      silenceMs: 500,
      minUtteranceBytes: 2_000,
      now: () => Date.now() + extraMs,
      persistTurn,
      onDistressSignal,
      onCallEnded
    })

    session.start()
    await flushMicrotasks()

    expect(ws.parsed()[0]).toEqual({
      type: "call_connected",
      callId: "c1",
      maxDurationSec: 180
    })

    const countBeforeUtterance = ws.parsed().length
    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    await vi.advanceTimersByTimeAsync(500)
    await flushMicrotasks()

    const after = ws.parsed().slice(countBeforeUtterance)
    // 第一筆音訊為即時應答提示音，但 TTFA telemetry 只計算實際語音回覆，
    // 且從最後語音音框起算以誠實包含 VAD 靜音等待（500+400+200+250=1350ms）。
    expect(after[0]?.type).toBe("audio")
    const telemetryMsg = after.find((m) => m.type === "telemetry")
    expect(telemetryMsg).toEqual({
      type: "telemetry",
      ttfaMs: 1350,
      sttMs: 400,
      llmTtftMs: 200,
      ttsTtfbMs: 250
    })
    expect(persistTurn).toHaveBeenCalledWith("mom", "我剛去樓下走走")
    expect(persistTurn).toHaveBeenCalledWith("bot", "聽起來真舒服！")

    await session.end("client_hangup")
    const logged = consoleSpy.mock.calls.map((c) => c.join(" ")).join("\n")
    expect(logged).toContain("voice_call_ended")
    expect(logged).not.toContain("我剛去樓下走走")
    expect(logged).not.toContain("聽起來真舒服")
  })

  it("blocks sensitive words spanning across streamed deltas before TTS and persists only safe fallback", async () => {
    const ws = new MockClientSocket()
    const persistTurn = vi.fn().mockResolvedValue(undefined)
    const streamTts = vi.fn().mockImplementation(async (_text, callbacks) => {
      callbacks.onPcmChunk(new Uint8Array([1, 2]))
      return { totalBytes: 2, ttfbMs: 50, latencyMs: 60, provider: "azure" }
    })

    const providers: PipelineProviderClient = {
      transcribe: vi
        .fn()
        .mockResolvedValue({ transcript: "", latencyMs: 10, provider: "deepgram" }),
      streamReply: vi.fn().mockImplementation(async (_sys, _hist, _user, onDelta) => {
        onDelta("您最近是不是失")
        onDelta("智了。")
        return { fullText: "您最近是不是失智了。", ttftMs: 50, latencyMs: 80, model: "m" }
      }),
      streamTts
    }

    const session = new PipelineCallSession({
      callId: "c-safe",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({}),
      providers,
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      persistTurn,
      onDistressSignal: vi.fn().mockResolvedValue(true),
      onCallEnded: vi.fn().mockResolvedValue(undefined)
    })

    session.start()
    await flushMicrotasks()

    expect(streamTts).toHaveBeenCalledOnce()
    expect(streamTts.mock.calls[0]?.[0]).not.toContain("失智")
    expect(persistTurn).toHaveBeenCalledOnce()
    expect(persistTurn.mock.calls[0]?.[1]).not.toContain("失智")
    await session.end("client_hangup")
  })

  it("emits interrupted and replaces with safe fallback when blocked word appears after clause 1 already streamed", async () => {
    const ws = new MockClientSocket()
    const persistTurn = vi.fn().mockResolvedValue(undefined)
    let resolveClause1Audio: (() => void) | undefined
    const clause1AudioSent = new Promise<void>((resolve) => {
      resolveClause1Audio = resolve
    })
    const streamTts = vi.fn().mockImplementation(async (text, callbacks) => {
      callbacks.onPcmChunk(new Uint8Array([1, 2, 3, 4]))
      if (String(text).includes("散步")) resolveClause1Audio?.()
      return { totalBytes: 4, ttfbMs: 30, latencyMs: 40, provider: "azure" }
    })

    const providers: PipelineProviderClient = {
      transcribe: vi
        .fn()
        .mockResolvedValue({ transcript: "", latencyMs: 10, provider: "deepgram" }),
      streamReply: vi.fn().mockImplementation(async (_sys, _hist, _user, onDelta) => {
        onDelta("我記得您以前很喜歡散步。")
        // 等第一子句音訊確定送出後，才送第二子句觸發跨子句攔截與 interrupted 清佇列。
        await clause1AudioSent
        onDelta("難道妳忘了嗎？")
        return {
          fullText: "我記得您以前很喜歡散步。難道妳忘了嗎？",
          ttftMs: 20,
          latencyMs: 60,
          model: "m"
        }
      }),
      streamTts
    }

    const session = new PipelineCallSession({
      callId: "c-cross-clause",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({}),
      providers,
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      persistTurn,
      onDistressSignal: vi.fn().mockResolvedValue(true),
      onCallEnded: vi.fn().mockResolvedValue(undefined)
    })

    session.start()
    await flushMicrotasks()

    expect(ws.parsed().some((m) => m.type === "interrupted")).toBe(true)
    expect(persistTurn).toHaveBeenCalledOnce()
    expect(persistTurn.mock.calls[0]?.[1]).not.toContain("忘了嗎")
    await session.end("client_hangup")
  })

  it("deduplicates caregiver distress alerts across multiple utterances", async () => {
    const ws = new MockClientSocket()
    const onDistressSignal = vi.fn().mockResolvedValue(true)

    const providers: PipelineProviderClient = {
      transcribe: vi
        .fn()
        .mockResolvedValue({ transcript: "我剛剛跌倒了", latencyMs: 100, provider: "deepgram" }),
      streamReply: vi.fn().mockImplementation(async (_sys, _hist, _user, onDelta) => {
        onDelta("我馬上請家人來看您。")
        return { fullText: "我馬上請家人來看您。", ttftMs: 50, latencyMs: 60, model: "m" }
      }),
      streamTts: vi
        .fn()
        .mockResolvedValue({ totalBytes: 0, ttfbMs: null, latencyMs: 10, provider: "azure" })
    }

    const session = new PipelineCallSession({
      callId: "c-distress",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({ PIPELINE_ACK_TONE_ENABLED: "false" }),
      providers,
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      silenceMs: 300,
      minUtteranceBytes: 2_000,
      persistTurn: vi.fn().mockResolvedValue(undefined),
      onDistressSignal,
      onCallEnded: vi.fn().mockResolvedValue(undefined)
    })

    session.start()
    await flushMicrotasks()

    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    await vi.advanceTimersByTimeAsync(300)
    await flushMicrotasks()

    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    await vi.advanceTimersByTimeAsync(300)
    await flushMicrotasks()

    expect(onDistressSignal).toHaveBeenCalledTimes(1)
    expect(onDistressSignal).toHaveBeenCalledWith("跌倒")
    await session.end("client_hangup")
  })

  it("aborts in-flight assistant turn and emits interrupted on sustained barge-in speech", async () => {
    const ws = new MockClientSocket()
    let greetingSignal: AbortSignal | undefined

    const providers: PipelineProviderClient = {
      transcribe: vi
        .fn()
        .mockResolvedValue({ transcript: "", latencyMs: 10, provider: "deepgram" }),
      streamReply: vi.fn().mockImplementation(async (_sys, _hist, _user, _onDelta, signal) => {
        greetingSignal = signal
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve())
        })
        return { fullText: "", ttftMs: null, latencyMs: 10, model: "m" }
      }),
      streamTts: vi
        .fn()
        .mockResolvedValue({ totalBytes: 0, ttfbMs: null, latencyMs: 10, provider: "azure" })
    }

    const session = new PipelineCallSession({
      callId: "c-barge",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({}),
      providers,
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      silenceMs: 500,
      minUtteranceBytes: 2_000,
      persistTurn: vi.fn().mockResolvedValue(undefined),
      onDistressSignal: vi.fn().mockResolvedValue(true),
      onCallEnded: vi.fn().mockResolvedValue(undefined)
    })

    session.start()
    await flushMicrotasks()
    expect(greetingSignal?.aborted).toBe(false)

    // 連續兩個高能量音框觸發 barge-in。
    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    await flushMicrotasks()

    expect(greetingSignal?.aborted).toBe(true)
    expect(ws.parsed().some((m) => m.type === "interrupted")).toBe(true)
    await session.end("client_hangup")
  })

  it("keeps playback interruptible after TTS HTTP stream completes until queued audio duration elapses", async () => {
    const ws = new MockClientSocket()
    let nowMs = 1_000
    // 48000 bytes @ 24kHz mono PCM16 = 1000ms of queued playback.
    const oneSecPcm = new Uint8Array(48_000)
    const providers: PipelineProviderClient = {
      transcribe: vi
        .fn()
        .mockResolvedValue({ transcript: "", latencyMs: 10, provider: "deepgram" }),
      streamReply: vi.fn().mockImplementation(async (_sys, _hist, _user, onDelta) => {
        onDelta("早安呀，今天天氣真不錯。")
        return { fullText: "早安呀，今天天氣真不錯。", ttftMs: 20, latencyMs: 30, model: "m" }
      }),
      streamTts: vi.fn().mockImplementation(async (_text, callbacks) => {
        callbacks.onPcmChunk(oneSecPcm)
        return { totalBytes: oneSecPcm.length, ttfbMs: 10, latencyMs: 20, provider: "azure" }
      })
    }

    const session = new PipelineCallSession({
      callId: "c-tail-barge",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({}),
      providers,
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      now: () => nowMs,
      persistTurn: vi.fn().mockResolvedValue(undefined),
      onDistressSignal: vi.fn().mockResolvedValue(true),
      onCallEnded: vi.fn().mockResolvedValue(undefined)
    })

    session.start()
    await flushMicrotasks()
    expect(ws.parsed().some((m) => m.type === "turn_complete")).toBe(true)

    // 串流雖已完成但客戶端仍剩約 700ms 播放中；連續兩個語音音框仍須送出 interrupted。
    nowMs += 300
    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    expect(ws.parsed().some((m) => m.type === "interrupted")).toBe(true)
    await session.end("client_hangup")
  })

  it("emits interrupted once even after delivery delay exceeds raw audio duration", async () => {
    const ws = new MockClientSocket()
    let nowMs = 1_000
    const oneSecPcm = new Uint8Array(48_000)
    const providers: PipelineProviderClient = {
      transcribe: vi
        .fn()
        .mockResolvedValue({ transcript: "", latencyMs: 10, provider: "deepgram" }),
      streamReply: vi.fn().mockImplementation(async (_sys, _hist, _user, onDelta) => {
        onDelta("早安。")
        return { fullText: "早安。", ttftMs: 10, latencyMs: 20, model: "m" }
      }),
      streamTts: vi.fn().mockImplementation(async (_text, callbacks) => {
        callbacks.onPcmChunk(oneSecPcm)
        return { totalBytes: oneSecPcm.length, ttfbMs: 10, latencyMs: 20, provider: "azure" }
      })
    }

    const session = new PipelineCallSession({
      callId: "c-delayed-barge",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({}),
      providers,
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      now: () => nowMs,
      persistTurn: vi.fn().mockResolvedValue(undefined),
      onDistressSignal: vi.fn().mockResolvedValue(true),
      onCallEnded: vi.fn().mockResolvedValue(undefined)
    })

    session.start()
    await flushMicrotasks()

    // 即使網路延遲讓播放時間超出伺服器端原始音長 + 20ms，只要還沒送過 interrupted 仍須補送一次，且不重複送出。
    nowMs = 2_500
    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    expect(ws.parsed().filter((m) => m.type === "interrupted")).toHaveLength(1)
    await session.end("client_hangup")
  })

  it("preserves completed delivered clauses in history and persistence when interrupted mid-reply", async () => {
    const ws = new MockClientSocket()
    const persisted: Array<[string, string]> = []
    const historyByPrompt = new Map<string, Array<{ role: string; content: string }>>()
    let resolveClause1Audio: (() => void) | undefined
    const clause1Sent = new Promise<void>((resolve) => {
      resolveClause1Audio = resolve
    })

    const providers: PipelineProviderClient = {
      transcribe: vi
        .fn()
        .mockResolvedValue({ transcript: "為什麼？", latencyMs: 20, provider: "dg" }),
      streamReply: vi.fn().mockImplementation(async (_sys, hist, userText, onDelta, signal) => {
        historyByPrompt.set(userText, [...hist])
        if (userText === "Hi") {
          onDelta("早安呀，今天天氣很好。")
          await clause1Sent
          // 保持 LLM 串流尚未結束直到插話中止，模擬「已聽完第一句後被打斷」。
          await new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve())
          })
          return {
            fullText: "早安呀，今天天氣很好。尚未說出口的第二句。",
            ttftMs: 10,
            latencyMs: 20,
            model: "m"
          }
        }
        onDelta("因為陽光很舒服。")
        return { fullText: "因為陽光很舒服。", ttftMs: 10, latencyMs: 20, model: "m" }
      }),
      streamTts: vi.fn().mockImplementation(async (text, callbacks) => {
        callbacks.onPcmChunk(new Uint8Array([1, 2, 3, 4]))
        if (String(text).includes("今天天氣很好")) resolveClause1Audio?.()
        return { totalBytes: 4, ttfbMs: 10, latencyMs: 20, provider: "azure" }
      })
    }

    const session = new PipelineCallSession({
      callId: "c-interrupt-preserve",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({ PIPELINE_ACK_TONE_ENABLED: "false" }),
      providers,
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      silenceMs: 200,
      minUtteranceBytes: 2_000,
      persistTurn: vi.fn().mockImplementation(async (role, content) => {
        persisted.push([role, content])
      }),
      onDistressSignal: vi.fn().mockResolvedValue(true),
      onCallEnded: vi.fn().mockResolvedValue(undefined)
    })

    session.start()
    await flushMicrotasks()

    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    await vi.advanceTimersByTimeAsync(200)
    await flushMicrotasks()
    await session.end("client_hangup")

    expect(historyByPrompt.get("為什麼？")).toEqual([
      { role: "bot", content: "早安呀，今天天氣很好。" }
    ])
    expect(persisted).toEqual([
      ["bot", "早安呀，今天天氣很好。"],
      ["mom", "為什麼？"],
      ["bot", "因為陽光很舒服。"]
    ])
  })

  it("does not persist undelivered reply text when TTS fails on first or later clause", async () => {
    const ws = new MockClientSocket()
    const persistTurn = vi.fn().mockResolvedValue(undefined)
    let callCount = 0

    const providers: PipelineProviderClient = {
      transcribe: vi
        .fn()
        .mockResolvedValue({ transcript: "", latencyMs: 10, provider: "deepgram" }),
      streamReply: vi.fn().mockImplementation(async (_sys, _hist, _user, onDelta) => {
        onDelta("第一句有播出。")
        onDelta("第二句失敗不該記下。")
        return {
          fullText: "第一句有播出。第二句失敗不該記下。",
          ttftMs: 20,
          latencyMs: 30,
          model: "m"
        }
      }),
      streamTts: vi.fn().mockImplementation(async (_text, callbacks) => {
        callCount++
        if (callCount === 2) throw new Error("azure_tts_http_500")
        callbacks.onPcmChunk(new Uint8Array([1, 2, 3, 4]))
        return { totalBytes: 4, ttfbMs: 20, latencyMs: 30, provider: "azure" }
      })
    }

    const session = new PipelineCallSession({
      callId: "c-tts-partial",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({}),
      providers,
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      persistTurn,
      onDistressSignal: vi.fn().mockResolvedValue(true),
      onCallEnded: vi.fn().mockResolvedValue(undefined)
    })

    session.start()
    await flushMicrotasks()

    expect(persistTurn).toHaveBeenCalledTimes(1)
    expect(persistTurn).toHaveBeenCalledWith("bot", "第一句有播出。")
    expect(ws.parsed().some((m) => m.type === "turn_error" && m.stage === "tts")).toBe(true)
    expect(ws.parsed().some((m) => m.type === "turn_complete")).toBe(false)
    await session.end("client_hangup")
  })

  it("routes empty LLM completions and mid-stream LLM failures through fallback and turn_error", async () => {
    const emptyWs = new MockClientSocket()
    const emptyTts = vi.fn().mockImplementation(async (_text, callbacks) => {
      callbacks.onPcmChunk(new Uint8Array([1, 2]))
      return { totalBytes: 2, ttfbMs: 10, latencyMs: 20, provider: "azure" }
    })
    const emptyOnFailure = vi.fn()
    const emptyOnCallEnded = vi.fn().mockResolvedValue(undefined)

    const emptySession = new PipelineCallSession({
      callId: "c-empty-llm",
      householdId: 1,
      clientWs: emptyWs,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({}),
      providers: {
        transcribe: vi
          .fn()
          .mockResolvedValue({ transcript: "", latencyMs: 10, provider: "deepgram" }),
        streamReply: vi.fn().mockImplementation(async (_sys, _hist, _user, onDelta) => {
          onDelta("   ")
          return { fullText: "   ", ttftMs: 10, latencyMs: 20, model: "m" }
        }),
        streamTts: emptyTts
      },
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      persistTurn: vi.fn().mockResolvedValue(undefined),
      onDistressSignal: vi.fn().mockResolvedValue(true),
      onFailure: emptyOnFailure,
      onCallEnded: emptyOnCallEnded
    })

    emptySession.start()
    await flushMicrotasks()
    expect(emptyTts).toHaveBeenCalledOnce()
    expect(emptyOnFailure).toHaveBeenCalledWith("llm")
    expect(emptyWs.parsed().some((m) => m.type === "turn_error" && m.stage === "llm")).toBe(true)
    expect(emptyWs.parsed().some((m) => m.type === "turn_complete")).toBe(false)
    await emptySession.end("client_hangup")
    expect(emptyOnCallEnded).toHaveBeenCalledWith(expect.objectContaining({ turnCount: 0 }))

    const partialWs = new MockClientSocket()
    const partialPersist = vi.fn().mockResolvedValue(undefined)
    let resolveFirstClause: (() => void) | undefined
    const firstClauseSent = new Promise<void>((resolve) => {
      resolveFirstClause = resolve
    })
    const partialTts = vi.fn().mockImplementation(async (text, callbacks) => {
      callbacks.onPcmChunk(new Uint8Array([1, 2]))
      if (String(text).includes("先說第一句")) resolveFirstClause?.()
      return { totalBytes: 2, ttfbMs: 10, latencyMs: 20, provider: "azure" }
    })
    const partialOnCallEnded = vi.fn().mockResolvedValue(undefined)

    const partialSession = new PipelineCallSession({
      callId: "c-partial-llm",
      householdId: 1,
      clientWs: partialWs,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({}),
      providers: {
        transcribe: vi
          .fn()
          .mockResolvedValue({ transcript: "", latencyMs: 10, provider: "deepgram" }),
        streamReply: vi.fn().mockImplementation(async (_sys, _hist, _user, onDelta) => {
          onDelta("先說第一句。")
          await firstClauseSent
          throw new Error("llm_stream_dropped")
        }),
        streamTts: partialTts
      },
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      persistTurn: partialPersist,
      onDistressSignal: vi.fn().mockResolvedValue(true),
      onCallEnded: partialOnCallEnded
    })

    partialSession.start()
    await flushMicrotasks()
    expect(partialTts).toHaveBeenCalledTimes(2)
    expect(partialWs.parsed().some((m) => m.type === "turn_error" && m.stage === "llm")).toBe(true)
    expect(partialWs.parsed().some((m) => m.type === "turn_complete")).toBe(false)
    expect(partialPersist).toHaveBeenCalledTimes(1)
    expect(partialPersist.mock.calls[0]?.[1]).toContain("先說第一句。")
    expect(partialPersist.mock.calls[0]?.[1]).toContain("我在這邊陪您慢慢說")
    await partialSession.end("client_hangup")
    expect(partialOnCallEnded).toHaveBeenCalledWith(expect.objectContaining({ turnCount: 0 }))
  })

  it("preserves capture order in history and persistence when concurrent STT requests finish out of order", async () => {
    const ws = new MockClientSocket()
    const persisted: Array<[string, string]> = []
    const onDistressSignal = vi.fn().mockResolvedValue(true)
    const historyByPrompt = new Map<string, Array<{ role: string; content: string }>>()
    let resolveFirst:
      ((v: { transcript: string; latencyMs: number; provider: string }) => void) | undefined
    let sttCalls = 0

    const providers: PipelineProviderClient = {
      transcribe: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            sttCalls++
            if (sttCalls === 1) resolveFirst = resolve
            else if (sttCalls === 2) {
              resolve({ transcript: "Actually, make that coffee", latencyMs: 40, provider: "dg" })
            } else {
              resolve({ transcript: "我剛剛跌倒了", latencyMs: 40, provider: "dg" })
            }
          })
      ),
      streamReply: vi.fn().mockImplementation(async (_sys, hist, userText, onDelta) => {
        historyByPrompt.set(userText, [...hist])
        if (userText === "Hi") return { fullText: "", ttftMs: null, latencyMs: 10, model: "m" }
        const reply = userText.includes("coffee") ? "Okay, coffee!" : "Hold on."
        onDelta(reply)
        return { fullText: reply, ttftMs: 10, latencyMs: 20, model: "m" }
      }),
      streamTts: vi.fn().mockImplementation(async (_text, callbacks) => {
        callbacks.onPcmChunk(new Uint8Array([1, 2]))
        return { totalBytes: 2, ttfbMs: 10, latencyMs: 20, provider: "azure" }
      })
    }

    const session = new PipelineCallSession({
      callId: "c-stt-order",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({ PIPELINE_ACK_TONE_ENABLED: "false" }),
      providers,
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      silenceMs: 200,
      minUtteranceBytes: 2_000,
      persistTurn: vi.fn().mockImplementation(async (role, content) => {
        persisted.push([role, content])
      }),
      onDistressSignal,
      onCallEnded: vi.fn().mockResolvedValue(undefined)
    })

    session.start()
    await flushMicrotasks()
    persisted.length = 0

    // 第 1 句（慢返回）先開口
    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    await vi.advanceTimersByTimeAsync(200)
    await flushMicrotasks()

    // 第 2 句（快返回）後開口但先完成轉錄與回覆
    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    await vi.advanceTimersByTimeAsync(200)
    await flushMicrotasks()

    // 第 3 句含紅旗詞：應立刻觸發告警，且 LLM history 已看見第 2 句與其回覆
    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    await vi.advanceTimersByTimeAsync(200)
    await flushMicrotasks()

    expect(onDistressSignal).toHaveBeenCalledWith("跌倒")
    expect(historyByPrompt.get("我剛剛跌倒了")).toEqual(
      expect.arrayContaining([
        { role: "mom", content: "Actually, make that coffee" },
        { role: "bot", content: "Okay, coffee!" }
      ])
    )
    expect(persisted).toEqual([])

    // 第 1 句最後返回：先讓其 STT continuation 完成並寫入插槽，再由 end() 等待整條有序落盤鏈結束。
    resolveFirst?.({ transcript: "I want tea", latencyMs: 500, provider: "dg" })
    await flushMicrotasks()
    await session.end("client_hangup")

    expect(persisted).toEqual([
      ["mom", "I want tea"],
      ["mom", "Actually, make that coffee"],
      ["bot", "Okay, coffee!"],
      ["mom", "我剛剛跌倒了"],
      ["bot", "Hold on."]
    ])
  })

  it("persists completed user transcript even if caller hangs up while assistant reply is still pending", async () => {
    const ws = new MockClientSocket()
    const persistTurn = vi.fn().mockResolvedValue(undefined)
    const providers: PipelineProviderClient = {
      transcribe: vi
        .fn()
        .mockResolvedValue({ transcript: "我今天有點想女兒", latencyMs: 80, provider: "deepgram" }),
      streamReply: vi.fn().mockImplementation(async (_sys, _hist, userText, _onDelta, signal) => {
        if (userText === "Hi") {
          return { fullText: "", ttftMs: null, latencyMs: 10, model: "m" }
        }
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve())
        })
        return { fullText: "", ttftMs: null, latencyMs: 10, model: "m" }
      }),
      streamTts: vi
        .fn()
        .mockResolvedValue({ totalBytes: 0, ttfbMs: null, latencyMs: 10, provider: "azure" })
    }

    const session = new PipelineCallSession({
      callId: "c-persist-mom",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({ PIPELINE_ACK_TONE_ENABLED: "false" }),
      providers,
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      silenceMs: 300,
      minUtteranceBytes: 2_000,
      persistTurn,
      onDistressSignal: vi.fn().mockResolvedValue(true),
      onCallEnded: vi.fn().mockResolvedValue(undefined)
    })

    session.start()
    await flushMicrotasks()

    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    await vi.advanceTimersByTimeAsync(300)
    await flushMicrotasks()

    await session.end("client_hangup")
    expect(persistTurn).toHaveBeenCalledWith("mom", "我今天有點想女兒")
  })

  it("sends each recognized utterance only once to LLM history and ignores short noise padded with silence", async () => {
    const ws = new MockClientSocket()
    const historySnapshots: Array<Array<{ role: string; content: string }>> = []
    const transcribe = vi
      .fn()
      .mockResolvedValue({ transcript: "今天煮了魚湯", latencyMs: 50, provider: "deepgram" })

    const providers: PipelineProviderClient = {
      transcribe,
      streamReply: vi.fn().mockImplementation(async (_sys, hist, userText, onDelta) => {
        historySnapshots.push([...hist])
        if (userText === "今天煮了魚湯") onDelta("聽起來真香。")
        return { fullText: "聽起來真香。", ttftMs: 10, latencyMs: 20, model: "m" }
      }),
      streamTts: vi.fn().mockImplementation(async (_text, callbacks) => {
        callbacks.onPcmChunk(new Uint8Array([1, 2, 3, 4]))
        return { totalBytes: 4, ttfbMs: 10, latencyMs: 20, provider: "azure" }
      })
    }

    const session = new PipelineCallSession({
      callId: "c-noise-dup",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({ PIPELINE_ACK_TONE_ENABLED: "false" }),
      providers,
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      silenceMs: 300,
      minUtteranceBytes: 8_000,
      persistTurn: vi.fn().mockResolvedValue(undefined),
      onDistressSignal: vi.fn().mockResolvedValue(true),
      onCallEnded: vi.fn().mockResolvedValue(undefined)
    })

    session.start()
    await flushMicrotasks()

    // 單一 3200-byte 雜訊音框加上大量靜音尾音，不應觸發 STT。
    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(3200, 5000) })
    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(12000, 0) })
    await vi.advanceTimersByTimeAsync(300)
    await flushMicrotasks()
    expect(transcribe).not.toHaveBeenCalled()

    // 真正超過門檻的語音（10000 speech bytes >= 8000）才觸發 STT，且 LLM history 不得重複包含當下句子。
    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(10000, 5000) })
    await vi.advanceTimersByTimeAsync(300)
    await flushMicrotasks()
    expect(transcribe).toHaveBeenCalledTimes(1)
    const turnHistory = historySnapshots[historySnapshots.length - 1] ?? []
    expect(turnHistory.some((t) => t.content === "今天煮了魚湯")).toBe(false)
    await session.end("client_hangup")
  })

  it("keeps STT distress detection running when a newer utterance arrives before the first STT finishes", async () => {
    const ws = new MockClientSocket()
    const onDistressSignal = vi.fn().mockResolvedValue(true)
    let resolveFirst:
      ((v: { transcript: string; latencyMs: number; provider: string }) => void) | undefined
    let sttCalls = 0

    const providers: PipelineProviderClient = {
      transcribe: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            sttCalls++
            if (sttCalls === 1) resolveFirst = resolve
            else resolve({ transcript: "我在喝茶", latencyMs: 50, provider: "deepgram" })
          })
      ),
      streamReply: vi
        .fn()
        .mockResolvedValue({ fullText: "", ttftMs: null, latencyMs: 10, model: "m" }),
      streamTts: vi
        .fn()
        .mockResolvedValue({ totalBytes: 0, ttfbMs: null, latencyMs: 10, provider: "azure" })
    }

    const session = new PipelineCallSession({
      callId: "c-overlap-stt",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({ PIPELINE_ACK_TONE_ENABLED: "false" }),
      providers,
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      silenceMs: 200,
      minUtteranceBytes: 2_000,
      persistTurn: vi.fn().mockResolvedValue(undefined),
      onDistressSignal,
      onCallEnded: vi.fn().mockResolvedValue(undefined)
    })

    session.start()
    await flushMicrotasks()

    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    await vi.advanceTimersByTimeAsync(200)
    await flushMicrotasks()

    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    await vi.advanceTimersByTimeAsync(200)
    await flushMicrotasks()

    resolveFirst?.({ transcript: "我剛剛跌倒了", latencyMs: 50, provider: "deepgram" })
    await flushMicrotasks()

    expect(onDistressSignal).toHaveBeenCalledWith("跌倒")
    await session.end("client_hangup")
  })

  it("blocks emoji-obfuscated sensitive phrases after stripForSpeech and handles STT failure with fallback", async () => {
    const ws = new MockClientSocket()
    const streamTts = vi.fn().mockImplementation(async (_text, callbacks) => {
      callbacks.onPcmChunk(new Uint8Array([1, 2]))
      return { totalBytes: 2, ttfbMs: 10, latencyMs: 20, provider: "azure" }
    })
    const onFailure = vi.fn()

    const providers: PipelineProviderClient = {
      transcribe: vi.fn().mockRejectedValue(new Error("deepgram_stt_http_500")),
      streamReply: vi.fn().mockImplementation(async (_sys, _hist, _user, onDelta) => {
        onDelta("您沒有失😀智。")
        return { fullText: "您沒有失😀智。", ttftMs: 10, latencyMs: 20, model: "m" }
      }),
      streamTts
    }

    const session = new PipelineCallSession({
      callId: "c-emoji-stt",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({ PIPELINE_ACK_TONE_ENABLED: "false" }),
      providers,
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      silenceMs: 200,
      minUtteranceBytes: 2_000,
      persistTurn: vi.fn().mockResolvedValue(undefined),
      onDistressSignal: vi.fn().mockResolvedValue(true),
      onFailure,
      onCallEnded: vi.fn().mockResolvedValue(undefined)
    })

    session.start()
    await flushMicrotasks()
    expect(streamTts).toHaveBeenCalledOnce()
    expect(streamTts.mock.calls[0]?.[0]).not.toContain("失智")

    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    await vi.advanceTimersByTimeAsync(200)
    await flushMicrotasks()
    expect(onFailure).toHaveBeenCalledWith("stt")
    expect(ws.parsed().some((m) => m.type === "turn_error" && m.stage === "stt")).toBe(true)
    await session.end("client_hangup")
  })

  it("snapshots endedAt and invokes onCleanupStart synchronously before awaiting distress alert", async () => {
    const ws = new MockClientSocket()
    let nowMs = 1_000
    let resolveAlert: ((sent: boolean) => void) | undefined
    let cleanupCalledBeforeAlertSettled = false
    let alertSettled = false
    const onCallEnded = vi.fn().mockResolvedValue(undefined)

    const providers: PipelineProviderClient = {
      transcribe: vi
        .fn()
        .mockResolvedValue({ transcript: "我胸口痛", latencyMs: 10, provider: "deepgram" }),
      streamReply: vi
        .fn()
        .mockResolvedValue({ fullText: "", ttftMs: null, latencyMs: 10, model: "m" }),
      streamTts: vi
        .fn()
        .mockResolvedValue({ totalBytes: 0, ttfbMs: null, latencyMs: 10, provider: "azure" })
    }

    const session = new PipelineCallSession({
      callId: "c-duration",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({ PIPELINE_ACK_TONE_ENABLED: "false" }),
      providers,
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      silenceMs: 200,
      minUtteranceBytes: 2_000,
      now: () => nowMs,
      persistTurn: vi.fn().mockResolvedValue(undefined),
      onDistressSignal: () =>
        new Promise<boolean>((resolve) => {
          resolveAlert = (v) => {
            alertSettled = true
            resolve(v)
          }
        }),
      onCleanupStart: () => {
        cleanupCalledBeforeAlertSettled = !alertSettled
      },
      onCallEnded
    })

    session.start()
    await flushMicrotasks()
    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    await vi.advanceTimersByTimeAsync(200)
    await flushMicrotasks()

    nowMs = 2_000 // 通話實際 1 秒
    const endPromise = session.end("client_hangup")
    expect(cleanupCalledBeforeAlertSettled).toBe(true)

    nowMs = 12_000 // 模擬緊急推播卡住 10 秒才完成
    resolveAlert?.(true)
    await endPromise
    expect(onCallEnded).toHaveBeenCalledWith(expect.objectContaining({ durationSec: 1 }))
  })

  it("rejects empty TTS output on a subsequent clause even when an earlier clause emitted audio", async () => {
    const ws = new MockClientSocket()
    const onFailure = vi.fn()
    const persistTurn = vi.fn().mockResolvedValue(undefined)
    let ttsCall = 0

    const providers: PipelineProviderClient = {
      transcribe: vi.fn(),
      streamReply: vi.fn().mockImplementation(async (_sys, _hist, _user, onDelta) => {
        onDelta("第一句。第二句。")
        return { fullText: "第一句。第二句。", ttftMs: 10, latencyMs: 20, model: "m" }
      }),
      streamTts: vi.fn().mockImplementation(async (_text, callbacks) => {
        ttsCall++
        if (ttsCall === 1) {
          callbacks.onPcmChunk(new Uint8Array([1, 2]))
          return { totalBytes: 2, ttfbMs: 10, latencyMs: 20, provider: "azure" }
        }
        return { totalBytes: 0, ttfbMs: null, latencyMs: 20, provider: "azure" }
      })
    }

    const session = new PipelineCallSession({
      callId: "c-empty-clause",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({ PIPELINE_ACK_TONE_ENABLED: "false" }),
      providers,
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      persistTurn,
      onDistressSignal: vi.fn().mockResolvedValue(true),
      onFailure,
      onCallEnded: vi.fn().mockResolvedValue(undefined)
    })

    session.start()
    await flushMicrotasks()
    expect(onFailure).toHaveBeenCalledWith("tts")
    expect(ws.parsed().some((m) => m.type === "turn_error" && m.stage === "tts")).toBe(true)
    expect(ws.parsed().some((m) => m.type === "turn_complete")).toBe(false)
    expect(persistTurn).toHaveBeenCalledWith("bot", "第一句。")
    await session.end("client_hangup")
  })

  it("reports TTS failure and skips turn_complete when blocked reply fallback cannot be spoken", async () => {
    const ws = new MockClientSocket()
    const onFailure = vi.fn()
    const persistTurn = vi.fn().mockResolvedValue(undefined)

    const providers: PipelineProviderClient = {
      transcribe: vi.fn(),
      streamReply: vi.fn().mockImplementation(async (_sys, _hist, _user, onDelta) => {
        onDelta("您有失智。")
        return { fullText: "您有失智。", ttftMs: 10, latencyMs: 20, model: "m" }
      }),
      streamTts: vi
        .fn()
        .mockResolvedValue({ totalBytes: 0, ttfbMs: null, latencyMs: 20, provider: "azure" })
    }

    const session = new PipelineCallSession({
      callId: "c-blocked-fallback-fail",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({ PIPELINE_ACK_TONE_ENABLED: "false" }),
      providers,
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      persistTurn,
      onDistressSignal: vi.fn().mockResolvedValue(true),
      onFailure,
      onCallEnded: vi.fn().mockResolvedValue(undefined)
    })

    session.start()
    await flushMicrotasks()
    expect(onFailure).toHaveBeenCalledWith("tts")
    expect(ws.parsed().some((m) => m.type === "turn_error" && m.stage === "tts")).toBe(true)
    expect(ws.parsed().some((m) => m.type === "turn_complete")).toBe(false)
    expect(persistTurn).not.toHaveBeenCalled()
    await session.end("client_hangup")
  })

  it("runs distress detection and persists buffered speech after hangup without starting LLM/TTS", async () => {
    const ws = new MockClientSocket()
    const persistTurn = vi.fn().mockResolvedValue(undefined)
    const onDistressSignal = vi.fn().mockResolvedValue(true)
    const streamReply = vi
      .fn()
      .mockResolvedValue({ fullText: "", ttftMs: null, latencyMs: 10, model: "m" })

    const providers: PipelineProviderClient = {
      transcribe: vi
        .fn()
        .mockResolvedValue({ transcript: "我跌倒了快來", latencyMs: 10, provider: "deepgram" }),
      streamReply,
      streamTts: vi
        .fn()
        .mockResolvedValue({ totalBytes: 0, ttfbMs: null, latencyMs: 10, provider: "azure" })
    }

    const session = new PipelineCallSession({
      callId: "c-hangup-distress",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({ PIPELINE_ACK_TONE_ENABLED: "false" }),
      providers,
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      silenceMs: 1_200,
      minUtteranceBytes: 2_000,
      persistTurn,
      onDistressSignal,
      onCallEnded: vi.fn().mockResolvedValue(undefined)
    })

    session.start()
    await flushMicrotasks()
    streamReply.mockClear()

    // 在靜音計時器到期前直接掛斷，確認緩衝區語音仍完成 STT、紅旗告警與落盤，但不再呼叫 LLM。
    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    await session.end("client_hangup")

    expect(providers.transcribe).toHaveBeenCalledOnce()
    expect(onDistressSignal).toHaveBeenCalledOnce()
    expect(persistTurn).toHaveBeenCalledWith("mom", "我跌倒了快來")
    expect(streamReply).not.toHaveBeenCalled()
  })

  it("persists completed safe clauses on hangup while LLM is still streaming, and clears prefix when blocked", async () => {
    const ws = new MockClientSocket()
    const persistTurn = vi.fn().mockResolvedValue(undefined)
    let resolveLlm: (() => void) | undefined

    const providers: PipelineProviderClient = {
      transcribe: vi.fn(),
      streamReply: vi.fn().mockImplementation(async (_sys, _hist, _user, onDelta) => {
        onDelta("午安呀。")
        await new Promise<void>((resolve) => {
          resolveLlm = resolve
        })
        return { fullText: "午安呀。", ttftMs: 10, latencyMs: 50, model: "m" }
      }),
      streamTts: vi.fn().mockImplementation(async (_text, callbacks) => {
        callbacks.onPcmChunk(new Uint8Array([1, 2]))
        return { totalBytes: 2, ttfbMs: 10, latencyMs: 20, provider: "azure" }
      })
    }

    const session = new PipelineCallSession({
      callId: "c-hangup-clause",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({ PIPELINE_ACK_TONE_ENABLED: "false" }),
      providers,
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      persistTurn,
      onDistressSignal: vi.fn().mockResolvedValue(true),
      onCallEnded: vi.fn().mockResolvedValue(undefined)
    })

    session.start()
    await flushMicrotasks()

    await session.end("client_hangup")
    resolveLlm?.()
    await flushMicrotasks()

    expect(persistTurn).toHaveBeenCalledTimes(1)
    expect(persistTurn).toHaveBeenCalledWith("bot", "午安呀。")

    // 驗證第二子句觸發違禁詞封鎖後掛斷，不得落盤第一句的不安全前綴。
    const blockedWs = new MockClientSocket()
    const blockedPersist = vi.fn().mockResolvedValue(undefined)
    let releaseBlockedLlm: (() => void) | undefined
    const blockedSession = new PipelineCallSession({
      callId: "c-hangup-blocked",
      householdId: 1,
      clientWs: blockedWs,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({ PIPELINE_ACK_TONE_ENABLED: "false" }),
      providers: {
        transcribe: vi.fn(),
        streamReply: vi.fn().mockImplementation(async (_sys, _hist, _user, onDelta) => {
          onDelta("午安呀。")
          await flushMicrotasks()
          onDelta("您有失智。")
          await new Promise<void>((resolve) => {
            releaseBlockedLlm = resolve
          })
          return { fullText: "午安呀。您有失智。", ttftMs: 10, latencyMs: 50, model: "m" }
        }),
        streamTts: vi.fn().mockImplementation(async (_text, callbacks) => {
          callbacks.onPcmChunk(new Uint8Array([1, 2]))
          return { totalBytes: 2, ttfbMs: 10, latencyMs: 20, provider: "azure" }
        })
      },
      maxDurationMs: 180_000,
      idleTimeoutMs: 60_000,
      persistTurn: blockedPersist,
      onDistressSignal: vi.fn().mockResolvedValue(true),
      onCallEnded: vi.fn().mockResolvedValue(undefined)
    })

    blockedSession.start()
    await flushMicrotasks()
    await blockedSession.end("client_hangup")
    releaseBlockedLlm?.()
    await flushMicrotasks()

    expect(blockedPersist).not.toHaveBeenCalled()
  })

  it("ends pipeline call on silence_timeout even when silent frames keep idleTimer alive, and resets on real transcripts", async () => {
    const ws = new MockClientSocket()
    const onCallEnded = vi.fn().mockResolvedValue(undefined)
    const transcribe = vi.fn().mockResolvedValue({
      transcript: "我今天有散步喔",
      latencyMs: 10,
      provider: "deepgram"
    })
    const providers: PipelineProviderClient = {
      transcribe,
      streamReply: vi.fn().mockImplementation(async (_sys, _hist, _user, onDelta) => {
        onDelta("真棒喔。")
        return { fullText: "真棒喔。", ttftMs: 10, latencyMs: 20, model: "m" }
      }),
      streamTts: vi.fn().mockImplementation(async (_text, callbacks) => {
        callbacks.onPcmChunk(new Uint8Array([1, 2]))
        return { totalBytes: 2, ttfbMs: 10, latencyMs: 20, provider: "azure" }
      })
    }

    const session = new PipelineCallSession({
      callId: "c-silence",
      householdId: 1,
      clientWs: ws,
      systemInstruction: "sys",
      initialHistory: [],
      greetingPrompt: "Hi",
      config: resolvePipelineConfig({ PIPELINE_ACK_TONE_ENABLED: "false" }),
      providers,
      maxDurationMs: 1_200_000,
      idleTimeoutMs: 60_000,
      silenceTimeoutMs: 150_000,
      silenceMs: 200,
      minUtteranceBytes: 2_000,
      persistTurn: vi.fn().mockResolvedValue(undefined),
      onDistressSignal: vi.fn().mockResolvedValue(true),
      onCallEnded
    })

    session.start()
    await flushMicrotasks()

    // 先送空白音框 120 秒（保活 idleTimer），再講一句真實的話，應重置通話靜音計時器而不會在 150 秒掛斷。
    const silentB64 = btoa("\0".repeat(640))
    for (let t = 0; t < 120; t += 30) {
      ws.emitMessage({ type: "audio", data: silentB64 })
      await vi.advanceTimersByTimeAsync(30_000)
    }
    expect(onCallEnded).not.toHaveBeenCalled()
    ws.emitMessage({ type: "audio", data: makeSpeechFrameBase64(4000) })
    await vi.advanceTimersByTimeAsync(200)
    await flushMicrotasks()
    expect(transcribe).toHaveBeenCalledOnce()

    // 再經過 120 秒靜音仍不可掛斷（因上一句已重置）；滿 150 秒靜音則應觸發 silence_timeout。
    for (let t = 0; t < 120; t += 30) {
      ws.emitMessage({ type: "audio", data: silentB64 })
      await vi.advanceTimersByTimeAsync(30_000)
    }
    expect(onCallEnded).not.toHaveBeenCalled()
    ws.emitMessage({ type: "audio", data: silentB64 })
    await vi.advanceTimersByTimeAsync(30_000)
    await flushMicrotasks()

    expect(onCallEnded).toHaveBeenCalledOnce()
    expect(onCallEnded.mock.calls[0]?.[0]).toMatchObject({ reason: "silence_timeout" })
  })
})
