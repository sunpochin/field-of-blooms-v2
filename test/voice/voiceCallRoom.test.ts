// 檔案用途：測試 VoiceCallRoom Durable Object 的待機響鈴、家人語音留言通知與跨戶隔離、Gemini Live 雙向橋接、Barge-in、紅旗告警與最長通話時間熔斷。
// 所在層：test/voice；以 FakeD1 與記憶體 MockWebSocket 驗證完整生命週期與隔離規則。
// 主要關聯：src/voice/voiceCallRoom.ts、src/voice/liveProtocol.ts 與 src/privacy/sensitiveFilter.ts。

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { FakeD1 } from "../testUtils/fakeD1"
import { bytesToBase64 } from "../../src/voice/tts"
import { VOICE_CALL_FEEDBACK_QUICK_REPLIES } from "../../src/domain/voiceCallFeedback"
import type { Env } from "../../src/config/env"

vi.mock("../../src/line/client", () => ({
  pushText: vi.fn().mockResolvedValue(true)
}))
vi.mock("../../src/gemini/client", () => ({
  callGemini: vi.fn().mockResolvedValue(null),
  callGeminiTts: vi.fn().mockResolvedValue(null)
}))
vi.mock("../../src/voice/fcmPush", () => ({
  hasFcmConfig: vi.fn().mockReturnValue(false),
  sendFcmIncomingCallPush: vi
    .fn()
    .mockResolvedValue({ sent: 0, sentTokens: [], invalidTokens: [], failed: 0 })
}))

const lineClient = await import("../../src/line/client")
const geminiClient = await import("../../src/gemini/client")
const fcmPush = await import("../../src/voice/fcmPush")
const repo = await import("../../src/db/repo")
const {
  VoiceCallRoom,
  sanitizeMailboxSenderLabel,
  triggerHouseholdMailboxVoice,
  triggerHouseholdVoiceRing
} = await import("../../src/voice/voiceCallRoom")

class MockWebSocket {
  readyState = 1
  sent: string[] = []
  closedWith: { code?: number; reason?: string } | null = null
  private listeners = new Map<string, Array<(ev: { data?: unknown }) => void>>()
  private attachment: unknown = null

  addEventListener(type: string, cb: (ev: { data?: unknown }) => void): void {
    const arr = this.listeners.get(type) ?? []
    arr.push(cb)
    this.listeners.set(type, arr)
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.closedWith = { code, reason }
    this.emit("close", {})
  }

  accept(): void {}

  serializeAttachment(value: unknown): void {
    this.attachment = value
  }

  deserializeAttachment(): unknown {
    return this.attachment
  }

  emit(type: string, ev: { data?: unknown; code?: number } = {}): void {
    for (const cb of this.listeners.get(type) ?? []) cb(ev)
  }

  parsedSent(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>)
  }
}

const createMockDoState = (sharedStore = new Map<string, unknown>()) => {
  const accepted = new Map<WebSocket, string[]>()
  const alarmState: { scheduledAt: number | null } = { scheduledAt: null }
  return {
    alarmState,
    storage: {
      async get<T>(key: string): Promise<T | undefined> {
        return sharedStore.get(key) as T | undefined
      },
      async put(key: string, value: unknown): Promise<void> {
        sharedStore.set(key, value)
      },
      async delete(key: string): Promise<boolean> {
        return sharedStore.delete(key)
      },
      async setAlarm(scheduledTime: number | Date): Promise<void> {
        alarmState.scheduledAt =
          scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime
      },
      async deleteAlarm(): Promise<void> {
        alarmState.scheduledAt = null
      }
    },
    acceptWebSocket(ws: WebSocket, tags: string[] = []) {
      accepted.set(ws, tags)
    },
    getWebSockets(tag?: string) {
      return [...accepted.entries()]
        .filter(([, tags]) => !tag || tags.includes(tag))
        .map(([ws]) => ws)
        .filter((ws) => ws.readyState === 1)
    }
  } as unknown as DurableObjectState & { alarmState: { scheduledAt: number | null } }
}

const asD1 = (fake: FakeD1) => fake as unknown as D1Database

describe("VoiceCallRoom Durable Object", () => {
  let fake: FakeD1
  let upstreamSockets: MockWebSocket[]
  let pairs: Array<{ client: MockWebSocket; server: MockWebSocket }>

  beforeEach(() => {
    fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    upstreamSockets = []
    pairs = []
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const makeRoom = (
    envOverrides: Partial<Env> = {},
    nowFn?: () => number,
    sharedStore = new Map<string, unknown>(),
    pipelineClient?: import("../../src/voice/pipelineProviders").PipelineProviderClient
  ) => {
    const env = {
      DB: asD1(fake),
      GEMINI_API_KEY: "gemini-key",
      LINE_CHANNEL_SECRET: "sec",
      LINE_CHANNEL_ACCESS_TOKEN: "line-tok",
      MOM_LINE_USER_ID: "MOM_1",
      SON_LINE_USER_ID: "SON_1",
      CAREGIVER_NAME: "小美",
      ...envOverrides
    } as Env

    const state = createMockDoState(sharedStore)
    const room = new VoiceCallRoom(state, env, {
      pipelineClient,
      createUpstreamSocket: () => {
        const ws = new MockWebSocket()
        upstreamSockets.push(ws)
        return ws as unknown as WebSocket
      },
      createWebSocketPair: () => {
        const client = new MockWebSocket()
        const server = new MockWebSocket()
        pairs.push({ client, server })
        return {
          client: client as unknown as WebSocket,
          server: server as unknown as WebSocket
        }
      },
      createWebSocketResponse: (client) =>
        ({ status: 101, webSocket: client }) as unknown as Response,
      now: nowFn
    })
    return { room, state, env }
  }

  it("registers hibernating standby socket and delivers /internal/ring broadcasts", async () => {
    const { room } = makeRoom()

    const offlineRing = await room.fetch(
      new Request("https://voice-room.internal/internal/ring", {
        method: "POST",
        body: JSON.stringify({ reason: "測試響鈴" })
      })
    )
    expect(await offlineRing.json()).toMatchObject({ delivered: 0 })

    const wsRes = await room.fetch(
      new Request("https://voice-room.internal/ws?mode=standby&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    expect(wsRes.status).toBe(101)
    const standbyServer = pairs[0]!.server
    // 新連線立刻補推尚在有效期內的來電通知
    expect(standbyServer.parsedSent().map((m) => m.type)).toEqual(["ready", "incoming_call"])

    await room.webSocketMessage(
      standbyServer as unknown as WebSocket,
      JSON.stringify({ type: "ping" })
    )
    expect(standbyServer.parsedSent().at(-1)).toEqual({ type: "pong" })

    const onlineRing = await room.fetch(
      new Request("https://voice-room.internal/internal/ring", {
        method: "POST",
        body: JSON.stringify({ reason: "下午散步關心" })
      })
    )
    expect(await onlineRing.json()).toMatchObject({ delivered: 1 })
    expect(standbyServer.parsedSent().at(-1)).toMatchObject({
      type: "incoming_call",
      reason: "下午散步關心",
      ringTimeoutMs: 90_000
    })
  })

  it("bridges live call audio, barge-in, TTFA telemetry, distress alert, and D1 persistence", async () => {
    let clock = 1000
    const { room } = makeRoom({}, () => clock)

    await room.fetch(
      new Request("https://voice-room.internal/internal/ring", {
        method: "POST",
        body: JSON.stringify({
          reason: "大廳散步關心",
          greetingPrompt: "用親切台語招呼問候"
        })
      })
    )

    const callRes = await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    expect(callRes.status).toBe(101)
    const tabletWs = pairs[0]!.server
    const geminiWs = upstreamSockets[0]!

    // 1. Gemini 收到 setup（含 Leda、系統提示詞與 2 秒靜音斷句 VAD 設定）
    const setupMsg = geminiWs.parsedSent()[0] as {
      setup: {
        model: string
        generationConfig: {
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: string } } }
        }
        realtimeInputConfig: {
          automaticActivityDetection: {
            disabled: boolean
            endOfSpeechSensitivity: string
            silenceDurationMs: number
          }
        }
      }
    }
    expect(setupMsg.setup.model).toContain("gemini-2.5-flash-native-audio-latest")
    expect(
      setupMsg.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName
    ).toBe("Leda")
    expect(setupMsg.setup.realtimeInputConfig).toEqual({
      automaticActivityDetection: {
        disabled: false,
        endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
        silenceDurationMs: 2_000
      }
    })

    // 2. Gemini 回覆 setupComplete（以二進位 ArrayBuffer 模擬真實 Live API 幀）
    const encoder = new TextEncoder()
    geminiWs.emit("message", {
      data: encoder.encode(JSON.stringify({ setupComplete: {} })).buffer
    })
    await Promise.resolve()

    expect(tabletWs.parsedSent().map((m) => m.type)).toContain("call_connected")
    expect(geminiWs.parsedSent().at(-1)).toMatchObject({
      clientContent: {
        turnComplete: true,
        turns: [{ role: "user", parts: [{ text: "用親切台語招呼問候" }] }]
      }
    })

    // 3. 平板送出 16kHz PCM 音訊 → 轉發 Gemini；經過 420ms 後 Gemini 回傳 24kHz 音訊並計算 TTFA
    clock = 1500
    tabletWs.emit("message", { data: JSON.stringify({ type: "audio", data: "MIC_PCM_16K" }) })
    await Promise.resolve()
    expect(geminiWs.parsedSent().at(-1)).toEqual({
      realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "MIC_PCM_16K" } }
    })

    clock = 1920
    geminiWs.emit("message", {
      data: JSON.stringify({
        serverContent: {
          inputTranscription: { text: "我剛才差點跌倒" },
          outputTranscription: { text: "天啊，您先坐下來休息，我馬上通知家人" },
          modelTurn: {
            parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "BOT_PCM_24K" } }]
          },
          turnComplete: true
        }
      })
    })
    await new Promise((r) => setTimeout(r, 10))

    expect(tabletWs.parsedSent()).toContainEqual({ type: "telemetry", ttfaMs: 420 })
    expect(tabletWs.parsedSent()).toContainEqual({ type: "audio", data: "BOT_PCM_24K" })
    expect(tabletWs.parsedSent()).toContainEqual({ type: "turn_complete" })

    // 偵測「跌倒」紅旗詞，應立刻私訊照護者
    expect(lineClient.pushText).toHaveBeenCalledWith(
      "SON_1",
      expect.stringContaining("跌倒"),
      "line-tok"
    )
    // 對話寫回 D1 chat_turns
    expect(fake.chatTurns.map((t) => ({ role: t.role, content: t.content }))).toEqual([
      { role: "mom", content: "我剛才差點跌倒" },
      { role: "bot", content: "天啊，您先坐下來休息，我馬上通知家人" }
    ])

    // 4. Barge-in interrupted 應立即透傳給平板清空播放佇列
    geminiWs.emit("message", {
      data: JSON.stringify({ serverContent: { interrupted: true } })
    })
    await Promise.resolve()
    expect(tabletWs.parsedSent()).toContainEqual({ type: "interrupted" })

    // 5. 平板掛斷後應自動私訊照護者通話摘要（不含對話原文），並寫入參與統計
    clock = 66_000
    tabletWs.emit("message", { data: JSON.stringify({ type: "hangup" }) })
    await new Promise((r) => setTimeout(r, 10))
    expect(tabletWs.readyState).toBe(3)
    expect(geminiWs.readyState).toBe(3)
    expect(lineClient.pushText).toHaveBeenCalledWith(
      "SON_1",
      expect.stringContaining("小花田語音通話已結束"),
      "line-tok",
      VOICE_CALL_FEEDBACK_QUICK_REPLIES
    )
    const summaryCall = vi
      .mocked(lineClient.pushText)
      .mock.calls.find(([, text]) => text.includes("小花田語音通話已結束"))
    expect(summaryCall?.[1]).toContain("對話輪數：1 輪")
    expect(summaryCall?.[1]).toContain("通話時長：1 分 5 秒")
    expect(summaryCall?.[1]).not.toContain("跌倒")
  })

  it("enforces hard max duration circuit breaker to avoid pinned outbound WebSocket cost", async () => {
    vi.useFakeTimers()
    const { room } = makeRoom({ VOICE_CALL_MAX_DURATION_MS: "50" })

    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const tabletWs = pairs[0]!.server
    const geminiWs = upstreamSockets[0]!

    await vi.advanceTimersByTimeAsync(60)

    expect(tabletWs.parsedSent()).toContainEqual({
      type: "call_ended",
      reason: "max_duration_reached"
    })
    expect(tabletWs.readyState).toBe(3)
    expect(geminiWs.readyState).toBe(3)
  })

  it("keeps active conversations alive up to default 20-minute cap and reports dynamic caregiver summary", async () => {
    vi.useFakeTimers()
    const { room } = makeRoom()

    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const tabletWs = pairs[0]!.server
    const geminiWs = upstreamSockets[0]!

    geminiWs.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
    await Promise.resolve()

    expect(tabletWs.parsedSent()).toContainEqual(
      expect.objectContaining({ type: "call_connected", maxDurationSec: 1200 })
    )

    // 每 30 秒送心跳、每 2 分鐘模擬真實語音轉錄，驗證只要有對話就不會被 2 分 30 秒靜音逾時切斷，
    // 直到滿 20 分鐘硬上限才結束。
    for (let i = 1; i <= 39; i++) {
      await vi.advanceTimersByTimeAsync(30_000)
      tabletWs.emit("message", { data: JSON.stringify({ type: "ping" }) })
      if (i % 4 === 0) {
        geminiWs.emit("message", {
          data: JSON.stringify({ serverContent: { inputTranscription: { text: "嗯嗯" } } })
        })
      }
    }
    await vi.advanceTimersByTimeAsync(30_000)

    expect(tabletWs.parsedSent()).toContainEqual({
      type: "call_ended",
      reason: "max_duration_reached"
    })
    const summaryCall = vi
      .mocked(lineClient.pushText)
      .mock.calls.find(([, text]) => text.includes("小花田語音通話已結束"))
    expect(summaryCall?.[1]).toContain("結束方式：已達單次最長 20 分鐘上限")
  })

  it("formats non-minute custom max duration dynamically in caregiver summary", async () => {
    vi.useFakeTimers()
    const { room } = makeRoom({ VOICE_CALL_MAX_DURATION_MS: "125000" })

    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const tabletWs = pairs[0]!.server
    const geminiWs = upstreamSockets[0]!

    geminiWs.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
    await Promise.resolve()

    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(30_000)
      tabletWs.emit("message", { data: JSON.stringify({ type: "ping" }) })
    }
    await vi.advanceTimersByTimeAsync(5_000)

    const summaryCall = vi
      .mocked(lineClient.pushText)
      .mock.calls.find(([, text]) => text.includes("小花田語音通話已結束"))
    expect(summaryCall?.[1]).toContain("結束方式：已達單次最長 2 分 5 秒上限")
  })

  it("hangs up after 2.5 minutes of true speech silence even when silent audio packets keep streaming", async () => {
    vi.useFakeTimers()
    const { room } = makeRoom()

    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const tabletWs = pairs[0]!.server
    const geminiWs = upstreamSockets[0]!

    geminiWs.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
    await Promise.resolve()

    // 模擬平板開著麥克風持續送背景安靜封包與心跳，但完全沒有語音轉錄或 AI 回話。
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(30_000)
      tabletWs.emit("message", { data: JSON.stringify({ type: "audio", data: "AAAA" }) })
    }
    await vi.advanceTimersByTimeAsync(29_000)
    tabletWs.emit("message", { data: JSON.stringify({ type: "audio", data: "AAAA" }) })
    expect(tabletWs.parsedSent().some((m) => m.type === "call_ended")).toBe(false)

    await vi.advanceTimersByTimeAsync(1_000)

    expect(tabletWs.parsedSent()).toContainEqual({
      type: "call_ended",
      reason: "silence_timeout"
    })
    const summaryCall = vi
      .mocked(lineClient.pushText)
      .mock.calls.find(([, text]) => text.includes("小花田語音通話已結束"))
    expect(summaryCall?.[1]).toContain("結束方式：連續 2 分 30 秒無人說話自動結束")
  })

  it("seamlessly resumes Gemini Live session on goAway without dropping call, resending greeting, or leaking handle", async () => {
    vi.useFakeTimers()
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    try {
      const { room } = makeRoom()

      await room.fetch(
        new Request("https://voice-room.internal/ws?mode=call&household=1", {
          headers: { Upgrade: "websocket" }
        })
      )
      const tabletWs = pairs[0]!.server
      const firstGeminiWs = upstreamSockets[0]!

      firstGeminiWs.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
      await Promise.resolve()
      firstGeminiWs.emit("message", {
        data: JSON.stringify({
          sessionResumptionUpdate: { newHandle: "secret-handle-1", resumable: true }
        })
      })
      await Promise.resolve()
      firstGeminiWs.emit("message", {
        data: JSON.stringify({ goAway: { timeLeft: "40s" } })
      })
      await Promise.resolve()

      expect(upstreamSockets).toHaveLength(2)
      const secondGeminiWs = upstreamSockets[1]!
      const secondSetup = secondGeminiWs.parsedSent()[0]
      expect(secondSetup).toMatchObject({
        setup: {
          sessionResumption: { handle: "secret-handle-1" }
        }
      })
      // make-before-break：新連線尚未 setupComplete 前，舊連線仍保持連線。
      expect(firstGeminiWs.readyState).toBe(1)

      secondGeminiWs.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
      await Promise.resolve()
      await Promise.resolve()

      expect(firstGeminiWs.readyState).toBe(3)
      expect(secondGeminiWs.readyState).toBe(1)
      expect(tabletWs.readyState).toBe(1)
      // 續接後不可重送開場白，也不可重複發 call_connected 或 call_ended。
      expect(tabletWs.parsedSent().filter((m) => m.type === "call_connected")).toHaveLength(1)
      expect(tabletWs.parsedSent().some((m) => m.type === "call_ended")).toBe(false)
      expect(secondGeminiWs.parsedSent().some((m) => "clientContent" in m)).toBe(false)

      // 後續平板音訊必須改送往新連線，不可再送進已關閉的舊連線。
      const firstSentBefore = firstGeminiWs.sent.length
      tabletWs.emit("message", { data: JSON.stringify({ type: "audio", data: "NEW_CHUNK" }) })
      await Promise.resolve()
      expect(firstGeminiWs.sent.length).toBe(firstSentBefore)
      expect(secondGeminiWs.parsedSent()).toContainEqual({
        realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "NEW_CHUNK" } }
      })

      // 不可對管理員誤發系統中斷告警，也不可將 handle 印入 log 或送給平板。
      expect(
        vi.mocked(lineClient.pushText).mock.calls.some(([, text]) => text.includes("小花田告警"))
      ).toBe(false)
      expect(JSON.stringify(tabletWs.sent)).not.toContain("secret-handle-1")
      expect(JSON.stringify(logSpy.mock.calls)).not.toContain("secret-handle-1")
    } finally {
      logSpy.mockRestore()
    }
  })

  it("defers reconnect until a resumable handle arrives after goAway, and stops after max attempts", async () => {
    vi.useFakeTimers()
    const { room } = makeRoom()

    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const firstGeminiWs = upstreamSockets[0]!

    firstGeminiWs.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
    await Promise.resolve()
    // 先收到 goAway 但尚無 handle，此時不可盲開無 handle 新連線。
    firstGeminiWs.emit("message", { data: JSON.stringify({ goAway: { timeLeft: "30s" } }) })
    await Promise.resolve()
    expect(upstreamSockets).toHaveLength(1)

    // 補收到可用 handle 後立即啟動續接。
    firstGeminiWs.emit("message", {
      data: JSON.stringify({
        sessionResumptionUpdate: { newHandle: "deferred-handle", resumable: true }
      })
    })
    await Promise.resolve()
    expect(upstreamSockets).toHaveLength(2)

    // 主連線斷掉後，連續 3 次續接皆失敗應放棄並告警結束通話。
    firstGeminiWs.emit("close", { code: 1006 })
    upstreamSockets[1]!.emit("close", { code: 1006 })
    upstreamSockets[2]!.emit("close", { code: 1006 })
    upstreamSockets[3]!.emit("close", { code: 1006 })
    await vi.advanceTimersByTimeAsync(10)

    expect(upstreamSockets).toHaveLength(4)
    expect(pairs[0]!.server.parsedSent()).toContainEqual({
      type: "call_ended",
      reason: "gemini_closed"
    })
    expect(
      vi.mocked(lineClient.pushText).mock.calls.some(([, text]) => text.includes("小花田告警"))
    ).toBe(true)
  })

  it("defers planned goAway reconnect while resumable is false even if an older handle is retained", async () => {
    vi.useFakeTimers()
    const { room } = makeRoom()

    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const firstGeminiWs = upstreamSockets[0]!

    firstGeminiWs.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
    await Promise.resolve()

    // 先拿到可用 handle，之後 Gemini 進入生成中等不可續接狀態（resumable: false）。
    firstGeminiWs.emit("message", {
      data: JSON.stringify({
        sessionResumptionUpdate: { newHandle: "stale-handle", resumable: true }
      })
    })
    firstGeminiWs.emit("message", {
      data: JSON.stringify({
        sessionResumptionUpdate: { resumable: false }
      })
    })
    await Promise.resolve()

    // 此時收到 goAway 不可用舊 handle 搶先切換，以免截斷回覆或遺失脈絡。
    firstGeminiWs.emit("message", { data: JSON.stringify({ goAway: { timeLeft: "30s" } }) })
    await Promise.resolve()
    expect(upstreamSockets).toHaveLength(1)

    // 恢復 resumable 並收到新 handle 後，才應啟動計畫性無縫續接。
    firstGeminiWs.emit("message", {
      data: JSON.stringify({
        sessionResumptionUpdate: { newHandle: "fresh-handle", resumable: true }
      })
    })
    await Promise.resolve()
    expect(upstreamSockets).toHaveLength(2)
    expect(upstreamSockets[1]!.parsedSent()[0]).toMatchObject({
      setup: { sessionResumption: { handle: "fresh-handle" } }
    })
  })

  it("buffers bounded microphone audio during unexpected reconnect and flushes it in order once resumed", async () => {
    vi.useFakeTimers()
    const { room } = makeRoom()

    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const clientWs = pairs[0]!.server
    const firstGeminiWs = upstreamSockets[0]!

    firstGeminiWs.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
    firstGeminiWs.emit("message", {
      data: JSON.stringify({
        sessionResumptionUpdate: { newHandle: "buf-handle", resumable: true }
      })
    })
    await Promise.resolve()

    // 主連線意外斷開後進入背景重連，此時長輩繼續說話應暫存於有上限的佇列。
    firstGeminiWs.emit("close", { code: 1006 })
    await Promise.resolve()
    expect(upstreamSockets).toHaveLength(2)

    // 送出 105 筆音訊驗證 FIFO 上限為 100 筆（對齊 10 秒握手逾時，丟棄最舊 5 筆並保留最新語音）。
    for (let i = 1; i <= 105; i++) {
      clientWs.emit("message", {
        data: JSON.stringify({ type: "audio", data: `chunk-${i}` })
      })
    }
    await Promise.resolve()

    const secondGeminiWs = upstreamSockets[1]!
    secondGeminiWs.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
    await Promise.resolve()

    const sentAudio = secondGeminiWs
      .parsedSent()
      .map((msg) => {
        if (typeof msg !== "object" || msg === null || !("realtimeInput" in msg)) return undefined
        const realtimeInput = msg.realtimeInput
        if (
          typeof realtimeInput !== "object" ||
          realtimeInput === null ||
          !("audio" in realtimeInput)
        ) {
          return undefined
        }
        const audio = realtimeInput.audio
        return typeof audio === "object" && audio !== null && "data" in audio
          ? audio.data
          : undefined
      })
      .filter((d): d is string => typeof d === "string")

    expect(sentAudio).toHaveLength(100)
    expect(sentAudio[0]).toBe("chunk-6")
    expect(sentAudio[99]).toBe("chunk-105")
  })

  it("buffers microphone audio during planned goAway handoff and alerts when recovery fails after clean 1000 close", async () => {
    vi.useFakeTimers()
    const { room } = makeRoom()

    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const clientWs = pairs[0]!.server
    const firstGeminiWs = upstreamSockets[0]!

    firstGeminiWs.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
    firstGeminiWs.emit("message", {
      data: JSON.stringify({
        sessionResumptionUpdate: { newHandle: "planned-handle", resumable: true }
      })
    })
    await Promise.resolve()

    // 計畫性 goAway 啟動續接後，握手期間的麥克風音訊不可再送往舊連線，應改送新連線。
    firstGeminiWs.emit("message", { data: JSON.stringify({ goAway: { timeLeft: "30s" } }) })
    await Promise.resolve()
    expect(upstreamSockets).toHaveLength(2)

    const firstSentBefore = firstGeminiWs.sent.length
    clientWs.emit("message", { data: JSON.stringify({ type: "audio", data: "handoff-chunk" }) })
    await Promise.resolve()
    expect(firstGeminiWs.sent.length).toBe(firstSentBefore)

    const secondGeminiWs = upstreamSockets[1]!
    secondGeminiWs.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
    await Promise.resolve()
    expect(secondGeminiWs.parsedSent()).toContainEqual({
      realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "handoff-chunk" } }
    })

    // 若新主連線因 goAway 正常關閉（1000），但後續續接連線以 1008 失敗，仍必須觸發告警不可被 1000 掩蓋。
    secondGeminiWs.emit("message", {
      data: JSON.stringify({
        sessionResumptionUpdate: { newHandle: "planned-handle-2", resumable: true }
      })
    })
    secondGeminiWs.emit("message", { data: JSON.stringify({ goAway: { timeLeft: "30s" } }) })
    await Promise.resolve()
    expect(upstreamSockets).toHaveLength(3)

    secondGeminiWs.emit("close", { code: 1000 })
    upstreamSockets[2]!.emit("close", { code: 1008 })
    await vi.advanceTimersByTimeAsync(10)

    expect(pairs[0]!.server.parsedSent()).toContainEqual({
      type: "call_ended",
      reason: "gemini_closed"
    })
    expect(
      vi.mocked(lineClient.pushText).mock.calls.some(([, text]) => text.includes("小花田告警"))
    ).toBe(true)
  })

  it("fails fast without reconnecting when Gemini closes with policy/auth code 1008", async () => {
    vi.useFakeTimers()
    const { room } = makeRoom()

    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const firstGeminiWs = upstreamSockets[0]!

    firstGeminiWs.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
    await Promise.resolve()
    firstGeminiWs.emit("message", {
      data: JSON.stringify({
        sessionResumptionUpdate: { newHandle: "handle-no-retry", resumable: true }
      })
    })
    await Promise.resolve()

    firstGeminiWs.emit("close", { code: 1008 })
    await Promise.resolve()
    await Promise.resolve()

    expect(upstreamSockets).toHaveLength(1)
    expect(pairs[0]!.server.parsedSent()).toContainEqual({
      type: "call_ended",
      reason: "gemini_closed"
    })
  })

  it("persists pendingRing across Durable Object hibernation and replays custom greeting", async () => {
    const sharedStore = new Map<string, unknown>()
    const { room: beforeSleep } = makeRoom({}, undefined, sharedStore)

    await beforeSleep.fetch(
      new Request("https://voice-room.internal/internal/ring", {
        method: "POST",
        body: JSON.stringify({
          reason: "提醒吃藥與散步",
          greetingPrompt: "自訂休眠前問候語"
        })
      })
    )

    // 模擬 DO 進入 Hibernation 後重新實例化（記憶體欄位歸零，只剩 ctx.storage）
    const { room: afterWake } = makeRoom({}, undefined, sharedStore)
    await afterWake.fetch(
      new Request("https://voice-room.internal/ws?mode=standby&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    expect(pairs[0]!.server.parsedSent().at(-1)).toMatchObject({
      type: "incoming_call",
      reason: "提醒吃藥與散步"
    })

    await afterWake.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const geminiWs = upstreamSockets[0]!
    geminiWs.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
    await Promise.resolve()

    expect(geminiWs.parsedSent().at(-1)).toMatchObject({
      clientContent: {
        turns: [{ role: "user", parts: [{ text: "自訂休眠前問候語" }] }]
      }
    })
  })

  it("prevents duplicate outbound Gemini WebSockets when two /ws?mode=call requests race concurrently", async () => {
    const { room } = makeRoom()
    const [res1, res2] = await Promise.all([
      room.fetch(
        new Request("https://voice-room.internal/ws?mode=call&household=1", {
          headers: { Upgrade: "websocket" }
        })
      ),
      room.fetch(
        new Request("https://voice-room.internal/ws?mode=call&household=1", {
          headers: { Upgrade: "websocket" }
        })
      )
    ])

    expect(res1.status).toBe(101)
    expect(res2.status).toBe(101)
    expect(upstreamSockets).toHaveLength(1)
    expect(pairs[0]!.server.readyState).toBe(3)
    expect(pairs[1]!.server.readyState).toBe(1)
  })

  it("returns 503 when GEMINI_API_KEY is missing for active call", async () => {
    const { room } = makeRoom({ GEMINI_API_KEY: undefined })
    const res = await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    expect(res.status).toBe(503)
    expect(upstreamSockets).toHaveLength(0)
  })

  it("deduplicates emergency LINE pushes when distress chunks arrive while push is in flight", async () => {
    let resolvePush!: (ok: boolean) => void
    vi.mocked(lineClient.pushText).mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolvePush = resolve
        })
    )

    const { room } = makeRoom()
    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const tabletWs = pairs[0]!.server
    const geminiWs = upstreamSockets[0]!
    geminiWs.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
    await Promise.resolve()

    // 連續兩段含有紅旗詞的串流轉錄在第一次 LINE HTTP 回傳前同時到達，再加上掛斷掃描
    geminiWs.emit("message", {
      data: JSON.stringify({ serverContent: { inputTranscription: { text: "我剛才跌倒" } } })
    })
    geminiWs.emit("message", {
      data: JSON.stringify({ serverContent: { inputTranscription: { text: "在客廳" } } })
    })
    await new Promise((r) => setTimeout(r, 10))
    // 改為精準檢查緊急紅旗告警僅送出一次；掛斷後的通話摘要不得重複紅旗推播或夾帶原文。
    const distressCalls = () =>
      vi.mocked(lineClient.pushText).mock.calls.filter(([, text]) => text.includes("跌倒"))
    expect(distressCalls()).toHaveLength(1)

    const hangupPromise = (async () => {
      tabletWs.emit("message", { data: JSON.stringify({ type: "hangup" }) })
    })()
    resolvePush(true)
    await hangupPromise
    await new Promise((r) => setTimeout(r, 10))

    expect(distressCalls()).toHaveLength(1)
  })

  it("expires stale pendingRing after TTL and handles decline_call safely", async () => {
    let clock = 10_000
    const { room } = makeRoom({}, () => clock)

    const ringRes = await room.fetch(
      new Request("https://voice-room.internal/internal/ring", {
        method: "POST",
        body: JSON.stringify({ reason: "晚間關心" })
      })
    )
    const { callId } = (await ringRes.json()) as { callId: string }

    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=standby&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const standbyWs = pairs[0]!.server

    // 錯誤 callId 的拒接不可清掉現役來電
    await room.webSocketMessage(
      standbyWs as unknown as WebSocket,
      JSON.stringify({ type: "decline_call", callId: "wrong-id" })
    )
    expect(standbyWs.parsedSent().some((m) => m.type === "call_declined")).toBe(false)

    // 正確 callId 拒接會廣播 call_declined 並清除 pendingRing
    await room.webSocketMessage(
      standbyWs as unknown as WebSocket,
      JSON.stringify({ type: "decline_call", callId })
    )
    expect(standbyWs.parsedSent().at(-1)).toEqual({ type: "call_declined", callId })

    // 再次響鈴後在 90 秒 TTL 內重連應收到對應剩餘響鈴時間，超過 90 秒後則不應補推過期來電
    await room.fetch(
      new Request("https://voice-room.internal/internal/ring", {
        method: "POST",
        body: JSON.stringify({ reason: "會過期的鈴聲" })
      })
    )
    clock += 30_000
    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=standby&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    expect(pairs[1]!.server.parsedSent().at(-1)).toMatchObject({
      type: "incoming_call",
      reason: "會過期的鈴聲",
      ringTimeoutMs: 60_000
    })

    // 超過 60 秒但仍在 90 秒寬限內仍會補推，讓長輩不必急著走動
    clock += 31_000
    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=standby&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    expect(pairs[2]!.server.parsedSent().at(-1)).toMatchObject({
      type: "incoming_call",
      reason: "會過期的鈴聲",
      ringTimeoutMs: 29_000
    })

    // 超過 90 秒 TTL 後新連線不應收到過期來電，且會自動觸發一次未接聽通知
    clock += 30_000
    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=standby&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    expect(pairs[3]!.server.parsedSent().map((m) => m.type)).toEqual(["ready"])
    expect(lineClient.pushText).toHaveBeenCalledWith(
      "SON_1",
      expect.stringContaining("響鈴 90 秒未接聽"),
      "line-tok"
    )
  })

  it("tracks standby heartbeat across hibernation and reports online status", async () => {
    let clock = Date.parse("2026-07-06T02:00:00Z")
    const sharedStore = new Map<string, unknown>()
    const { room } = makeRoom({}, () => clock, sharedStore)

    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=standby&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const standbyWs = pairs[0]!.server

    clock += 120_000
    await room.webSocketMessage(
      standbyWs as unknown as WebSocket,
      JSON.stringify({ type: "heartbeat" })
    )
    expect(standbyWs.parsedSent().at(-1)).toEqual({ type: "heartbeat_ack", ts: clock })

    const onlineRes = await room.fetch(new Request("https://voice-room.internal/internal/status"))
    expect(await onlineRes.json()).toEqual({
      standbyCount: 1,
      online: true,
      inCall: false,
      activeCallId: null,
      lastHeartbeatAt: clock
    })

    // 模擬 DO 休眠後重啟且平板已斷線，仍保留最後心跳時間戳
    const { room: afterWake } = makeRoom({}, () => clock + 60_000, sharedStore)
    const offlineRes = await afterWake.fetch(
      new Request("https://voice-room.internal/internal/status")
    )
    expect(await offlineRes.json()).toEqual({
      standbyCount: 0,
      online: false,
      inCall: false,
      activeCallId: null,
      lastHeartbeatAt: clock
    })
  })

  it("schedules DO alarm for 90s unanswered ring, reschedules early wakeup, and records missed stats once", async () => {
    let clock = Date.parse("2026-07-06T02:00:00Z")
    const sharedStore = new Map<string, unknown>()
    const { room, state } = makeRoom({}, () => clock, sharedStore)

    await room.fetch(
      new Request("https://voice-room.internal/internal/ring", {
        method: "POST",
        body: JSON.stringify({ householdId: 1, reason: "早安關心" })
      })
    )
    expect(state.alarmState.scheduledAt).toBe(clock + 90_000)

    // 提早喚醒時不可誤發未接通知，應補排回原到期時間
    clock += 30_000
    await room.alarm()
    expect(lineClient.pushText).not.toHaveBeenCalled()
    expect(state.alarmState.scheduledAt).toBe(Date.parse("2026-07-06T02:00:00Z") + 90_000)

    // 滿 90 秒後只發送一次照護者未接私訊並累加未接統計
    clock += 60_000
    await room.alarm()
    await room.alarm()
    expect(lineClient.pushText).toHaveBeenCalledTimes(1)
    expect(lineClient.pushText).toHaveBeenCalledWith(
      "SON_1",
      expect.stringContaining("響鈴 90 秒未接聽"),
      "line-tok"
    )
    const repo = await import("../../src/db/repo")
    const stats = await repo.getParticipationStats(asD1(fake), "2026-07-06", 1)
    expect(stats.voiceCallMissedCount).toBe(1)
  })

  it("triggers sendOpsAlert fail-loudly on Gemini connection/setup failures and broken standby ring delivery", async () => {
    // 1. 缺 GEMINI_API_KEY
    const { room: noKeyRoom } = makeRoom({ GEMINI_API_KEY: undefined })
    await noKeyRoom.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    expect(lineClient.pushText).toHaveBeenCalledWith(
      "SON_1",
      expect.stringContaining("未設定 GEMINI_API_KEY"),
      "line-tok"
    )

    // 2. Gemini WS error 後接 close 僅告警一次（避免重複轟炸）
    vi.clearAllMocks()
    const { room: failRoom } = makeRoom()
    await failRoom.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const geminiWs = upstreamSockets.at(-1)!
    geminiWs.emit("error")
    geminiWs.emit("close", { data: undefined })
    await new Promise((r) => setTimeout(r, 10))
    const alertCalls = vi
      .mocked(lineClient.pushText)
      .mock.calls.filter(([, text]) => text.includes("小花田告警"))
    expect(alertCalls).toHaveLength(1)
    expect(alertCalls[0]?.[1]).toContain("Gemini Live")

    // 3. 待機連線存在但寫入失敗（delivered === 0）
    vi.clearAllMocks()
    const { room: ringFailRoom } = makeRoom()
    await ringFailRoom.fetch(
      new Request("https://voice-room.internal/ws?mode=standby&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const standbyWs = pairs.at(-1)!.server
    standbyWs.send = () => {
      throw new Error("socket write failed")
    }
    const res = await ringFailRoom.fetch(
      new Request("https://voice-room.internal/internal/ring", {
        method: "POST",
        body: JSON.stringify({ householdId: 1, reason: "測試寫入失敗" })
      })
    )
    expect(await res.json()).toMatchObject({ delivered: 0 })
    expect(lineClient.pushText).toHaveBeenCalledWith(
      "SON_1",
      expect.stringContaining("客廳平板響鈴送達失敗"),
      "line-tok"
    )
  })

  it("sanitizes mailbox sender labels to kinship terms or generic 家人", () => {
    expect(sanitizeMailboxSenderLabel("兒子")).toBe("兒子")
    expect(sanitizeMailboxSenderLabel(" 大女兒 ")).toBe("大女兒")
    expect(sanitizeMailboxSenderLabel("孫女")).toBe("孫女")
    expect(sanitizeMailboxSenderLabel("U1234567890abcdef1234567890abcdef")).toBe("家人")
    expect(sanitizeMailboxSenderLabel("user@example.com")).toBe("家人")
    expect(sanitizeMailboxSenderLabel("0912345678")).toBe("家人")
    expect(sanitizeMailboxSenderLabel("王大明")).toBe("家人")
    expect(sanitizeMailboxSenderLabel("")).toBe("家人")
  })

  it("persists mailbox_voice across hibernation, expires after 7 days, and handles safe dismiss", async () => {
    let clock = 1_000_000
    const sharedStore = new Map<string, unknown>()
    const { room: roomBefore } = makeRoom({}, () => clock, sharedStore)

    // 拒收非 http/https 音檔網址與非法 householdId
    const badUrlRes = await roomBefore.fetch(
      new Request("https://voice-room.internal/internal/mailbox-voice", {
        method: "POST",
        body: JSON.stringify({ householdId: 1, messageId: "bad", audioUrl: "javascript:alert(1)" })
      })
    )
    expect(badUrlRes.status).toBe(400)

    const badHhRes = await roomBefore.fetch(
      new Request("https://voice-room.internal/internal/mailbox-voice", {
        method: "POST",
        body: JSON.stringify({
          householdId: 0,
          messageId: "bad-hh",
          audioUrl: "https://pub.example/mailbox/a.m4a"
        })
      })
    )
    expect(badHhRes.status).toBe(400)

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    try {
      const postRes = await roomBefore.fetch(
        new Request("https://voice-room.internal/internal/mailbox-voice", {
          method: "POST",
          body: JSON.stringify({
            householdId: 1,
            messageId: "mb-1",
            audioUrl: "https://pub.example/mailbox/2026-12-29-1-mb1.m4a",
            senderLabel: "Udeadbeef1234567890",
            durationMs: 4200,
            sentAt: clock
          })
        })
      )
      expect(postRes.status).toBe(200)
      expect(await postRes.json()).toEqual({ delivered: 0, messageId: "mb-1" })
      const logs = logSpy.mock.calls.map((c) => String(c[0]))
      expect(logs.some((l) => l.includes("https://pub.example/mailbox/"))).toBe(false)
    } finally {
      logSpy.mockRestore()
    }

    // 模擬 DO 休眠後重啟，第 1 戶平板連線應收到未讀留言補推（稱謂已去識別化）
    const { room: roomAfter } = makeRoom({}, () => clock, sharedStore)
    await roomAfter.fetch(
      new Request("https://voice-room.internal/ws?mode=standby&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const hh1Ws = pairs[0]!.server
    expect(hh1Ws.parsedSent().at(-1)).toEqual({
      type: "mailbox_voice",
      messageId: "mb-1",
      audioUrl: "https://pub.example/mailbox/2026-12-29-1-mb1.m4a",
      senderLabel: "家人",
      durationMs: 4200,
      sentAt: clock
    })

    // 舊或錯誤 messageId 的收起訊號不可誤清現役未讀留言
    await roomAfter.webSocketMessage(
      hh1Ws as unknown as WebSocket,
      JSON.stringify({ type: "mailbox_voice_dismiss", messageId: "stale-id" })
    )
    expect(hh1Ws.parsedSent().some((m) => m.type === "mailbox_voice_dismissed")).toBe(false)

    // 正確 messageId 收起後應廣播並清除未讀狀態
    await roomAfter.webSocketMessage(
      hh1Ws as unknown as WebSocket,
      JSON.stringify({ type: "mailbox_voice_dismiss", messageId: "mb-1" })
    )
    expect(hh1Ws.parsedSent().at(-1)).toEqual({
      type: "mailbox_voice_dismissed",
      messageId: "mb-1"
    })

    // 再送一則留言並推進超過 7 天，重連時不應再補推過期提示
    await roomAfter.fetch(
      new Request("https://voice-room.internal/internal/mailbox-voice", {
        method: "POST",
        body: JSON.stringify({
          householdId: 1,
          messageId: "mb-expired",
          audioUrl: "https://pub.example/mailbox/expired.m4a",
          senderLabel: "女兒",
          durationMs: 2500,
          sentAt: clock
        })
      })
    )
    clock += 7 * 24 * 60 * 60 * 1000 + 1
    await roomAfter.fetch(
      new Request("https://voice-room.internal/ws?mode=standby&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    expect(pairs[1]!.server.parsedSent().map((m) => m.type)).toEqual(["ready"])
  })

  it("strictly isolates mailbox_voice across households (room separation, 403 mismatch, and replay guard)", async () => {
    const sharedStore1 = new Map<string, unknown>()
    const sharedStore2 = new Map<string, unknown>()
    const { room: room1 } = makeRoom({}, undefined, sharedStore1)
    const { room: room2 } = makeRoom({}, undefined, sharedStore2)

    await room1.fetch(
      new Request("https://voice-room.internal/ws?mode=standby&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    await room2.fetch(
      new Request("https://voice-room.internal/ws?mode=standby&household=2", {
        headers: { Upgrade: "websocket" }
      })
    )
    const hh1Ws = pairs[0]!.server
    const hh2Ws = pairs[1]!.server

    // 1. 經由 triggerHouseholdMailboxVoice 僅推向 household-2 房間，絕不推給 household-1
    const rooms = new Map([
      ["household-1", room1],
      ["household-2", room2]
    ])
    const envWithRooms = {
      VOICE_CALL_ROOM: {
        idFromName: (name: string) => name as unknown as DurableObjectId,
        get: (id: DurableObjectId) => ({
          fetch: (input: string | Request, init?: RequestInit) =>
            rooms.get(String(id))!.fetch(new Request(input, init))
        })
      } as unknown as DurableObjectNamespace
    } as Env

    const res = await triggerHouseholdMailboxVoice(envWithRooms, 2, {
      messageId: "mb-hh2",
      audioUrl: "https://pub.example/mailbox/hh2.m4a",
      senderLabel: "兒子",
      durationMs: 3100
    })
    expect(res).toEqual({ delivered: 1, messageId: "mb-hh2" })
    expect(hh2Ws.parsedSent().at(-1)).toMatchObject({
      type: "mailbox_voice",
      messageId: "mb-hh2",
      senderLabel: "兒子"
    })
    expect(hh1Ws.parsedSent().some((m) => m.type === "mailbox_voice")).toBe(false)

    // 2. 防禦性跨戶檢查：若第 1 戶房間誤收到 householdId=2 的留言，必須拒收 403 且不推送
    const mismatchRes = await room1.fetch(
      new Request("https://voice-room.internal/internal/mailbox-voice", {
        method: "POST",
        body: JSON.stringify({
          householdId: 2,
          messageId: "mb-wrong-room",
          audioUrl: "https://pub.example/mailbox/wrong.m4a"
        })
      })
    )
    expect(mismatchRes.status).toBe(403)
    expect(hh1Ws.parsedSent().some((m) => m.type === "mailbox_voice")).toBe(false)

    // 3. 若房間存有第 2 戶未讀留言，第 1 戶重連不可補推到第 2 戶留言
    await room2.fetch(
      new Request("https://voice-room.internal/ws?mode=standby&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    expect(pairs[2]!.server.parsedSent().map((m) => m.type)).toEqual(["ready"])
  })

  it("returns null from triggerHouseholdMailboxVoice when binding is missing or room errors", async () => {
    expect(
      await triggerHouseholdMailboxVoice({} as Env, 1, {
        messageId: "m-1",
        audioUrl: "https://pub.example/mailbox/a.m4a"
      })
    ).toBeNull()

    const failingEnv = {
      VOICE_CALL_ROOM: {
        idFromName: (name: string) => name as unknown as DurableObjectId,
        get: () => ({
          fetch: async () => new Response("err", { status: 500 })
        })
      } as unknown as DurableObjectNamespace
    } as Env
    expect(
      await triggerHouseholdMailboxVoice(failingEnv, 1, {
        messageId: "m-2",
        audioUrl: "https://pub.example/mailbox/b.m4a"
      })
    ).toBeNull()
  })

  it("alerts ops on abnormal mid-call gemini_closed (code !== 1000) but stays quiet on clean close 1000", async () => {
    // 1. 通話中途異常斷線（1006，未觸發 error 事件）仍須發送營運告警。
    vi.clearAllMocks()
    const { room: abnormalRoom } = makeRoom()
    await abnormalRoom.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const abnormalGemini = upstreamSockets.at(-1)!
    abnormalGemini.emit("open")
    abnormalGemini.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
    // 等待非同步 setupComplete 解碼與 geminiReady=true 生效，才模擬通話中途斷線。
    await Promise.resolve()
    abnormalGemini.emit("close", { code: 1006 })
    await new Promise((r) => setTimeout(r, 10))
    const abnormalAlerts = vi
      .mocked(lineClient.pushText)
      .mock.calls.filter(([, text]) => text.includes("小花田告警"))
    expect(abnormalAlerts).toHaveLength(1)
    expect(abnormalAlerts[0]?.[1]).toContain("close code=1006")

    // 2. 正常關閉（1000）不應誤發系統異常告警。
    vi.clearAllMocks()
    const { room: cleanRoom } = makeRoom()
    await cleanRoom.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const cleanGemini = upstreamSockets.at(-1)!
    cleanGemini.emit("open")
    cleanGemini.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
    await Promise.resolve()
    cleanGemini.emit("close", { code: 1000 })
    await new Promise((r) => setTimeout(r, 10))
    const cleanAlerts = vi
      .mocked(lineClient.pushText)
      .mock.calls.filter(([, text]) => text.includes("小花田告警"))
    expect(cleanAlerts).toHaveLength(0)
  })

  it("handles POST /internal/decline safely and ignores mismatched callId", async () => {
    const { room } = makeRoom()
    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=standby&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const standbyServer = pairs[0]!.server
    const ringRes = await room.fetch(
      new Request("https://voice-room.internal/internal/ring", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ householdId: 1, reason: "測試響鈴" })
      })
    )
    const { callId } = (await ringRes.json()) as { delivered: number; callId: string }

    // 舊或錯配的 callId 不可清掉正在響的來電。
    const ignoredRes = await room.fetch(
      new Request("https://voice-room.internal/internal/decline", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ householdId: 1, callId: "old-call-id" })
      })
    )
    expect(await ignoredRes.json()).toEqual({ ok: true, ignored: true, callId: "old-call-id" })
    expect(standbyServer.parsedSent().some((m) => m.type === "call_declined")).toBe(false)

    // 相符 callId 應清除 pendingRing 並廣播 call_declined 停止平板響鈴。
    const wrongHhRes = await room.fetch(
      new Request("https://voice-room.internal/internal/decline", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ householdId: 2, callId })
      })
    )
    expect(await wrongHhRes.json()).toEqual({ ok: true, ignored: true, callId })
    expect(standbyServer.parsedSent().some((m) => m.type === "call_declined")).toBe(false)

    const declinedRes = await room.fetch(
      new Request("https://voice-room.internal/internal/decline", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ householdId: 1, callId })
      })
    )
    expect(await declinedRes.json()).toEqual({ ok: true, callId })
    expect(standbyServer.parsedSent().some((m) => m.type === "call_declined")).toBe(true)

    // 已無進行中 pendingRing 時，遲到的 decline 應被忽略且不再重複廣播 call_declined。
    const sentBefore = standbyServer.parsedSent().length
    const lateRes = await room.fetch(
      new Request("https://voice-room.internal/internal/decline", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ householdId: 1, callId })
      })
    )
    expect(await lateRes.json()).toEqual({ ok: true, ignored: true, callId })
    expect(standbyServer.parsedSent().length).toBe(sentBefore)
  })

  it("fans out triggerHouseholdVoiceRing to Android FCM, prunes invalid tokens, and marks only sentTokens pushed", async () => {
    const fake = new FakeD1()
    const validToken = "android_fcm_valid_token_12345678901234567890"
    const failedToken = "android_fcm_failed_token_1234567890123456789"
    const staleToken = "android_fcm_stale_token_12345678901234567890"
    await repo.upsertPushDevice(fake as unknown as D1Database, {
      householdId: 1,
      platform: "android_fcm",
      deviceToken: validToken,
      deviceLabel: "Galaxy A55"
    })
    await repo.upsertPushDevice(fake as unknown as D1Database, {
      householdId: 1,
      platform: "android_fcm",
      deviceToken: failedToken,
      deviceLabel: "暫時失敗手機"
    })
    await repo.upsertPushDevice(fake as unknown as D1Database, {
      householdId: 1,
      platform: "android_fcm",
      deviceToken: staleToken,
      deviceLabel: "舊手機"
    })

    const envWithFcm = {
      DB: fake as unknown as D1Database,
      VOICE_CALL_ROOM: {
        idFromName: vi.fn((n: string) => n as unknown as DurableObjectId),
        get: vi.fn(() => ({
          fetch: vi.fn(
            async () =>
              new Response(JSON.stringify({ delivered: 1, callId: "dual-call-1" }), { status: 200 })
          )
        }))
      } as unknown as DurableObjectNamespace
    } as Env

    vi.mocked(fcmPush.hasFcmConfig).mockReturnValueOnce(true)
    vi.mocked(fcmPush.sendFcmIncomingCallPush).mockResolvedValueOnce({
      sent: 1,
      sentTokens: [validToken],
      invalidTokens: [staleToken],
      failed: 1
    })

    const res = await triggerHouseholdVoiceRing(envWithFcm, 1, { reason: "雙通道測試" })
    expect(res).toEqual({ delivered: 2, wsDelivered: 1, fcmSent: 1, callId: "dual-call-1" })
    expect(fcmPush.sendFcmIncomingCallPush).toHaveBeenCalledWith(
      envWithFcm,
      expect.arrayContaining([validToken, failedToken, staleToken]),
      { callId: "dual-call-1", householdId: 1, reason: "雙通道測試" }
    )

    const remaining = await repo.listPushDevicesByHousehold(
      fake as unknown as D1Database,
      1,
      "android_fcm"
    )
    expect(remaining).toHaveLength(2)
    expect(remaining.map((d) => d.device_token).sort()).toEqual([failedToken, validToken].sort())
    const validRow = remaining.find((d) => d.device_token === validToken)
    const failedRow = remaining.find((d) => d.device_token === failedToken)
    expect(validRow).toBeDefined()
    expect(failedRow).toBeDefined()
    expect(validRow?.last_pushed_at).not.toBeNull()
    expect(failedRow?.last_pushed_at).toBeNull()

    // 無 FCM secrets 時向下相容純平板 WebSocket。
    vi.mocked(fcmPush.hasFcmConfig).mockReturnValueOnce(false)
    vi.mocked(fcmPush.sendFcmIncomingCallPush).mockClear()
    const wsOnlyRes = await triggerHouseholdVoiceRing(envWithFcm, 1, { reason: "純平板" })
    expect(wsOnlyRes).toEqual({ delivered: 1, wsDelivered: 1, fcmSent: 0, callId: "dual-call-1" })
    expect(fcmPush.sendFcmIncomingCallPush).not.toHaveBeenCalled()
  })

  it("alerts ops when silence_timeout fires before Gemini sends setupComplete while client audio keeps idleTimer alive", async () => {
    vi.useFakeTimers()
    try {
      vi.clearAllMocks()
      const { room } = makeRoom({ VOICE_CALL_SILENCE_TIMEOUT_MS: "150000" })
      await room.fetch(
        new Request("https://voice-room.internal/ws?mode=call&household=1", {
          headers: { Upgrade: "websocket" }
        })
      )
      const clientServer = pairs[0]!.server
      const geminiWs = upstreamSockets.at(-1)!
      geminiWs.emit("open")

      // 持續送出音框保活 idleTimer，但不回傳 setupComplete，模擬 Gemini 連線握手卡死。
      for (let t = 0; t < 150; t += 30) {
        clientServer.emit("message", { data: JSON.stringify({ type: "audio", data: "AAAA" }) })
        await vi.advanceTimersByTimeAsync(30_000)
      }
      await Promise.resolve()
      await Promise.resolve()

      const alerts = vi
        .mocked(lineClient.pushText)
        .mock.calls.filter(([, text]) => text.includes("小花田告警"))
      expect(alerts).toHaveLength(1)
      expect(alerts[0]?.[1]).toContain("silence_timeout")
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps primary resumption state authoritative while pending reconnect has not reached setupComplete", async () => {
    vi.clearAllMocks()
    const { room } = makeRoom()
    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const primaryWs = upstreamSockets[0]!
    primaryWs.emit("open")
    primaryWs.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
    primaryWs.emit("message", {
      data: JSON.stringify({ sessionResumptionUpdate: { resumable: true, newHandle: "H1" } })
    })
    await Promise.resolve()
    await Promise.resolve()

    // 觸發計畫性續接並建立 pendingWs（使用 H1）。
    primaryWs.emit("message", { data: JSON.stringify({ goAway: { timeLeft: "5s" } }) })
    await Promise.resolve()
    await Promise.resolve()
    expect(upstreamSockets).toHaveLength(2)
    const pendingWs = upstreamSockets[1]!
    pendingWs.emit("open")

    // 尚未 setupComplete 的 pendingWs 回報 resumable:false 後失敗，不可覆蓋仍存活的 primaryWs。
    pendingWs.emit("message", {
      data: JSON.stringify({ sessionResumptionUpdate: { resumable: false } })
    })
    // 同時 primaryWs 送出更新的 handle H2，握手失敗後應保留 H2 供後續重試使用。
    primaryWs.emit("message", {
      data: JSON.stringify({ sessionResumptionUpdate: { resumable: true, newHandle: "H2" } })
    })
    await Promise.resolve()
    await Promise.resolve()
    pendingWs.emit("close", { code: 1011 })
    await Promise.resolve()
    await Promise.resolve()

    // primaryWs 之後中斷，第二次重連必須仍能啟動且攜帶最新的 H2。
    primaryWs.emit("close", { code: 1011 })
    await Promise.resolve()
    expect(upstreamSockets).toHaveLength(3)
    const retryWs = upstreamSockets[2]!
    retryWs.emit("open")
    const retrySetup: unknown = JSON.parse(retryWs.sent[0] ?? "{}")
    const retryHandle =
      typeof retrySetup === "object" &&
      retrySetup !== null &&
      "setup" in retrySetup &&
      typeof retrySetup.setup === "object" &&
      retrySetup.setup !== null &&
      "sessionResumption" in retrySetup.setup &&
      typeof retrySetup.setup.sessionResumption === "object" &&
      retrySetup.setup.sessionResumption !== null &&
      "handle" in retrySetup.setup.sessionResumption
        ? retrySetup.setup.sessionResumption.handle
        : undefined
    expect(retryHandle).toBe("H2")
  })

  it("caps total Gemini reconnects per call to stop flap loops after setupComplete", async () => {
    vi.clearAllMocks()
    const { room } = makeRoom()
    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const flush = async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve()
    }

    const firstWs = upstreamSockets[0]!
    firstWs.emit("open")
    firstWs.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
    firstWs.emit("message", {
      data: JSON.stringify({ sessionResumptionUpdate: { resumable: true, newHandle: "H1" } })
    })
    await flush()

    // 連續 10 次皆先接受 setupComplete（會重置連續失敗計數）再立即異常斷線。
    for (let i = 0; i < 10; i++) {
      const currentWs = upstreamSockets[i]!
      currentWs.emit("close", { code: 1011 })
      await flush()
      expect(upstreamSockets).toHaveLength(i + 2)
      const nextWs = upstreamSockets[i + 1]!
      nextWs.emit("open")
      nextWs.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
      await flush()
    }

    // 第 11 次斷線時必須觸及單通累計上限（10），不再重連並發送告警結束通話。
    upstreamSockets[10]!.emit("close", { code: 1011 })
    await flush()
    expect(upstreamSockets).toHaveLength(11)
    const alerts = vi
      .mocked(lineClient.pushText)
      .mock.calls.filter(([, text]) => text.includes("小花田告警"))
    expect(alerts).toHaveLength(1)
  })

  it("fails closed with 503 when VOICE_CALL_ENGINE=pipeline and provider keys are missing", async () => {
    const { room } = makeRoom({
      VOICE_CALL_ENGINE: "pipeline",
      GEMINI_API_KEY: "gem-key"
    })
    const res = await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    expect(res.status).toBe(503)
    const body: unknown = await res.json()
    expect(body).toMatchObject({
      error: "Voice pipeline provider keys are not configured"
    })
  })

  it("routes /ws?mode=call through injected pipelineClient when VOICE_CALL_ENGINE=pipeline and updates /internal/status", async () => {
    const pipelineClient = {
      transcribe: vi
        .fn()
        .mockResolvedValue({ transcript: "", latencyMs: 10, provider: "deepgram" }),
      streamReply: vi.fn().mockImplementation(async (_sys, _hist, _user, onDelta) => {
        onDelta("早安呀。")
        return { fullText: "早安呀。", ttftMs: 40, latencyMs: 60, model: "gemini-2.5-flash-lite" }
      }),
      streamTts: vi.fn().mockImplementation(async (_text, callbacks) => {
        callbacks.onPcmChunk(new Uint8Array([1, 2, 3, 4]))
        return { totalBytes: 4, ttfbMs: 50, latencyMs: 60, provider: "azure" }
      })
    }
    const { room } = makeRoom(
      { VOICE_CALL_ENGINE: "pipeline", GEMINI_API_KEY: undefined },
      undefined,
      new Map<string, unknown>(),
      pipelineClient
    )

    const res = await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1&callId=pipe-1", {
        headers: { Upgrade: "websocket" }
      })
    )
    expect(res.status).toBe(101)
    expect(upstreamSockets).toHaveLength(0)

    const statusRes = await room.fetch(new Request("https://voice-room.internal/internal/status"))
    expect(await statusRes.json()).toMatchObject({ inCall: true, activeCallId: "pipe-1" })

    pairs[0]?.server.emit("message", { data: JSON.stringify({ type: "hangup" }) })
    await Promise.resolve()
    await Promise.resolve()
    expect(pairs[0]?.server.parsedSent().some((m) => m.type === "call_ended")).toBe(true)
  })

  it("clears inCall immediately while awaiting old pipeline D1 persistence barrier before reconnect loads history", async () => {
    const writes: Array<{ role: string; content: string }> = []
    let releaseOldBotWrite: (() => void) | undefined
    const addChatTurnSpy = vi
      .spyOn(repo, "addChatTurn")
      .mockImplementation(async (_db, role, content) => {
        if (content === "早安呀。") {
          await new Promise<void>((resolve) => {
            releaseOldBotWrite = resolve
          })
        }
        writes.push({ role, content })
      })
    const getRecentSpy = vi.spyOn(repo, "getRecentChatTurns").mockImplementation(async () =>
      writes.map((w, idx) => ({
        id: idx + 1,
        household_id: 1,
        role: w.role === "bot" ? "bot" : "mom",
        content: w.content,
        created_at: "2026-12-31 00:00:00"
      }))
    )

    try {
      const pipelineClient = {
        transcribe: vi
          .fn()
          .mockResolvedValue({ transcript: "", latencyMs: 10, provider: "deepgram" }),
        streamReply: vi.fn().mockImplementation(async (_sys, _hist, userPrompt, onDelta) => {
          const text = userPrompt.includes("second") ? "第二次早安。" : "早安呀。"
          onDelta(text)
          return { fullText: text, ttftMs: 20, latencyMs: 30, model: "gemini-2.5-flash-lite" }
        }),
        streamTts: vi.fn().mockImplementation(async (_text, callbacks) => {
          callbacks.onPcmChunk(new Uint8Array([1, 2, 3, 4]))
          return { totalBytes: 4, ttfbMs: 20, latencyMs: 30, provider: "azure" }
        })
      }
      const { room } = makeRoom(
        { VOICE_CALL_ENGINE: "pipeline", GEMINI_API_KEY: undefined },
        undefined,
        new Map<string, unknown>(),
        pipelineClient
      )

      const firstRes = await room.fetch(
        new Request("https://voice-room.internal/ws?mode=call&household=1&callId=pipe-b1", {
          headers: { Upgrade: "websocket" }
        })
      )
      expect(firstRes.status).toBe(101)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()

      // 觸發掛斷後，狀態應立刻解除通話中，但重連仍須等待舊 D1 寫入完成。
      pairs[0]?.server.emit("message", { data: JSON.stringify({ type: "hangup" }) })
      await Promise.resolve()
      const statusDuringPersist = await room.fetch(
        new Request("https://voice-room.internal/internal/status")
      )
      expect(await statusDuringPersist.json()).toMatchObject({ inCall: false })

      const secondPromise = room.fetch(
        new Request("https://voice-room.internal/ws?mode=call&household=1&callId=pipe-b2", {
          headers: { Upgrade: "websocket" }
        })
      )
      await Promise.resolve()
      await Promise.resolve()
      const callsBeforeRelease = getRecentSpy.mock.calls.length

      releaseOldBotWrite?.()
      const secondRes = await secondPromise
      expect(secondRes.status).toBe(101)
      expect(getRecentSpy.mock.calls.length).toBeGreaterThan(callsBeforeRelease)
      expect(writes[0]).toEqual({ role: "bot", content: "早安呀。" })
    } finally {
      addChatTurnSpy.mockRestore()
      getRecentSpy.mockRestore()
    }
  })

  it("awaits pending STT transcription and its D1 write on reconnect without blocking on distress push", async () => {
    const writes: Array<{ role: string; content: string }> = []
    let releaseStt: (() => void) | undefined
    let releaseLinePush: (() => void) | undefined
    const addChatTurnSpy = vi
      .spyOn(repo, "addChatTurn")
      .mockImplementation(async (_db, role, content) => {
        writes.push({ role, content })
      })
    const getRecentSpy = vi.spyOn(repo, "getRecentChatTurns").mockImplementation(async () =>
      writes.map((w, idx) => ({
        id: idx + 1,
        household_id: 1,
        role: w.role === "bot" ? "bot" : "mom",
        content: w.content,
        created_at: "2026-12-31 00:00:00"
      }))
    )
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        releaseLinePush = resolve
      })
      return new Response(JSON.stringify({}), { status: 200 })
    })

    try {
      const pcm = new Int16Array(9000).fill(5000)
      const speechB64 = bytesToBase64(new Uint8Array(pcm.buffer))
      const pipelineClient = {
        transcribe: vi.fn().mockImplementation(async () => {
          await new Promise<void>((resolve) => {
            releaseStt = resolve
          })
          return { transcript: "我跌倒了快來", latencyMs: 15, provider: "deepgram" }
        }),
        streamReply: vi.fn().mockImplementation(async (_sys, _hist, _user, onDelta) => {
          onDelta("早安呀。")
          return { fullText: "早安呀。", ttftMs: 20, latencyMs: 30, model: "gemini-2.5-flash-lite" }
        }),
        streamTts: vi.fn().mockImplementation(async (_text, callbacks) => {
          callbacks.onPcmChunk(new Uint8Array([1, 2, 3, 4]))
          return { totalBytes: 4, ttfbMs: 20, latencyMs: 30, provider: "azure" }
        })
      }
      const { room } = makeRoom(
        { VOICE_CALL_ENGINE: "pipeline", GEMINI_API_KEY: undefined },
        undefined,
        new Map<string, unknown>(),
        pipelineClient
      )

      const firstRes = await room.fetch(
        new Request("https://voice-room.internal/ws?mode=call&household=1&callId=pipe-stt1", {
          headers: { Upgrade: "websocket" }
        })
      )
      expect(firstRes.status).toBe(101)
      await Promise.resolve()
      await Promise.resolve()

      // 送出語音後立即掛斷，讓 STT 仍在進行中即觸發重連。
      pairs[0]?.server.emit("message", { data: JSON.stringify({ type: "audio", data: speechB64 }) })
      pairs[0]?.server.emit("message", { data: JSON.stringify({ type: "hangup" }) })
      await Promise.resolve()

      const secondPromise = room.fetch(
        new Request("https://voice-room.internal/ws?mode=call&household=1&callId=pipe-stt2", {
          headers: { Upgrade: "websocket" }
        })
      )
      await Promise.resolve()
      await Promise.resolve()
      const recentCallsWhileSttPending = getRecentSpy.mock.calls.length

      // 釋放 STT（但 LINE 推播仍卡住）後，重連應立即完成並已看到上一通的 mom 逐字稿。
      releaseStt?.()
      const secondRes = await secondPromise
      expect(secondRes.status).toBe(101)
      expect(getRecentSpy.mock.calls.length).toBeGreaterThan(recentCallsWhileSttPending)
      expect(writes.some((w) => w.role === "mom" && w.content === "我跌倒了快來")).toBe(true)
      releaseLinePush?.()
    } finally {
      releaseLinePush?.()
      fetchSpy.mockRestore()
      addChatTurnSpy.mockRestore()
      getRecentSpy.mockRestore()
    }
  })

  it("formats caregiver notification with custom maxDurationMs and silenceTimeoutMs in pipeline mode", async () => {
    vi.useFakeTimers()
    try {
      vi.clearAllMocks()
      const fakePipelineClient = {
        transcribe: vi
          .fn()
          .mockResolvedValue({ transcript: "", latencyMs: 10, provider: "gemini" }),
        streamReply: vi.fn().mockImplementation(async (_sys, _hist, _user, onDelta) => {
          onDelta("晚安。")
          return { fullText: "晚安。", ttftMs: 10, latencyMs: 20, model: "m" }
        }),
        streamTts: vi.fn().mockImplementation(async (_text, callbacks) => {
          callbacks.onPcmChunk(new Uint8Array([1, 2]))
          return { totalBytes: 2, ttfbMs: 10, latencyMs: 20, provider: "azure" }
        })
      }
      const { room } = makeRoom(
        {
          VOICE_CALL_ENGINE: "pipeline",
          GEMINI_API_KEY: "gem-key",
          AZURE_SPEECH_KEY: "az-key",
          AZURE_SPEECH_REGION: "eastasia",
          VOICE_CALL_MAX_DURATION_MS: "180000",
          VOICE_CALL_SILENCE_TIMEOUT_MS: "90000"
        },
        undefined,
        new Map<string, unknown>(),
        fakePipelineClient
      )
      const res = await room.fetch(
        new Request("https://voice-room.internal/ws?mode=call&household=1", {
          headers: { Upgrade: "websocket" }
        })
      )
      expect(res.status).toBe(101)
      const clientWs = pairs[0]!.server

      // 持續送靜音音框保活 idleTimer，90 秒後應觸發自訂 silence_timeout 並於照護者訊息顯示「1 分 30 秒」。
      const silentB64 = btoa("\0".repeat(640))
      for (let t = 0; t < 90; t += 30) {
        clientWs.emit("message", { data: JSON.stringify({ type: "audio", data: silentB64 }) })
        await vi.advanceTimersByTimeAsync(30_000)
      }
      await Promise.resolve()
      await Promise.resolve()

      const summaryPush = vi
        .mocked(lineClient.pushText)
        .mock.calls.find(([, text]) => text.includes("小花田語音通話已結束"))
      expect(summaryPush?.[1]).toContain("連續 1 分 30 秒無人說話自動結束")

      // 驗證自訂 maxDurationMs（3 分鐘）亦正確傳遞至照護者通知。
      vi.clearAllMocks()
      const { room: maxRoom } = makeRoom(
        {
          VOICE_CALL_ENGINE: "pipeline",
          GEMINI_API_KEY: "gem-key",
          AZURE_SPEECH_KEY: "az-key",
          AZURE_SPEECH_REGION: "eastasia",
          VOICE_CALL_MAX_DURATION_MS: "180000",
          VOICE_CALL_SILENCE_TIMEOUT_MS: "300000"
        },
        undefined,
        new Map<string, unknown>(),
        fakePipelineClient
      )
      await maxRoom.fetch(
        new Request("https://voice-room.internal/ws?mode=call&household=1", {
          headers: { Upgrade: "websocket" }
        })
      )
      const maxClientWs = pairs.at(-1)!.server
      for (let t = 0; t < 180; t += 30) {
        maxClientWs.emit("message", { data: JSON.stringify({ type: "audio", data: silentB64 }) })
        await vi.advanceTimersByTimeAsync(30_000)
      }
      await Promise.resolve()
      await Promise.resolve()

      const maxPush = vi
        .mocked(lineClient.pushText)
        .mock.calls.find(([, text]) => text.includes("小花田語音通話已結束"))
      expect(maxPush?.[1]).toContain("已達單次最長 3 分鐘上限")
    } finally {
      vi.useRealTimers()
    }
  })

  it("propagates custom VOICE_CALL_TURN_SILENCE_MS across Live initial/reconnect setup and Pipeline VAD", async () => {
    vi.useFakeTimers()
    try {
      vi.clearAllMocks()
      const { room } = makeRoom({ VOICE_CALL_TURN_SILENCE_MS: "2400" })
      const res = await room.fetch(
        new Request("https://voice-room.internal/ws?mode=call&household=1", {
          headers: { Upgrade: "websocket" }
        })
      )
      expect(res.status).toBe(101)
      const firstWs = upstreamSockets[0]!
      firstWs.emit("open")
      const initialSetup: unknown = JSON.parse(firstWs.sent[0] ?? "{}")
      expect(initialSetup).toMatchObject({
        setup: {
          realtimeInputConfig: {
            automaticActivityDetection: {
              disabled: false,
              endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
              silenceDurationMs: 2_400
            }
          }
        }
      })

      // 模擬收到續接 handle 後收到 GoAway，驗證重連握手亦保留相同 2.4 秒靜音設定。
      firstWs.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
      firstWs.emit("message", {
        data: JSON.stringify({
          sessionResumptionUpdate: { resumable: true, newHandle: "H-SILENCE" },
          goAway: { timeLeft: "30s" }
        })
      })
      await Promise.resolve()
      await Promise.resolve()
      expect(upstreamSockets).toHaveLength(2)
      const resumeWs = upstreamSockets[1]!
      resumeWs.emit("open")
      const resumeSetup: unknown = JSON.parse(resumeWs.sent[0] ?? "{}")
      expect(resumeSetup).toMatchObject({
        setup: {
          sessionResumption: { handle: "H-SILENCE" },
          realtimeInputConfig: {
            automaticActivityDetection: {
              disabled: false,
              endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
              silenceDurationMs: 2_400
            }
          }
        }
      })
      pairs[0]!.server.emit("close")
      await Promise.resolve()

      // 驗證 Pipeline 模式同樣套用 VOICE_CALL_TURN_SILENCE_MS（在 2399ms 時尚未斷句送 STT，滿 2400ms 才送出，排除退回 2000ms 預設的假陽性）。
      vi.clearAllMocks()
      const transcribeSpy = vi
        .fn()
        .mockResolvedValue({ transcript: "吃飽了", latencyMs: 10, provider: "gemini" })
      const fakePipelineClient = {
        transcribe: transcribeSpy,
        streamReply: vi.fn().mockImplementation(async (_sys, _hist, _user, onDelta) => {
          onDelta("太好了。")
          return { fullText: "太好了。", ttftMs: 10, latencyMs: 20, model: "m" }
        }),
        streamTts: vi.fn().mockImplementation(async (_text, callbacks) => {
          callbacks.onPcmChunk(new Uint8Array([1, 2]))
          return { totalBytes: 2, ttfbMs: 10, latencyMs: 20, provider: "azure" }
        })
      }
      const { room: pipeRoom } = makeRoom(
        {
          VOICE_CALL_ENGINE: "pipeline",
          GEMINI_API_KEY: "gem-key",
          AZURE_SPEECH_KEY: "az-key",
          AZURE_SPEECH_REGION: "eastasia",
          VOICE_CALL_TURN_SILENCE_MS: "2400"
        },
        undefined,
        new Map<string, unknown>(),
        fakePipelineClient
      )
      await pipeRoom.fetch(
        new Request("https://voice-room.internal/ws?mode=call&household=1", {
          headers: { Upgrade: "websocket" }
        })
      )
      const pipeClientWs = pairs.at(-1)!.server

      // 送入超過 0.5 秒（>= 16,000 bytes）的高音量 PCM16 語音框後停止說話
      const loudFrame = new Uint8Array(20_000)
      for (let i = 0; i < loudFrame.length; i += 2) {
        loudFrame[i] = 0x00
        loudFrame[i + 1] = 0x20
      }
      let binary = ""
      for (const b of loudFrame) binary += String.fromCharCode(b)
      pipeClientWs.emit("message", {
        data: JSON.stringify({ type: "audio", data: btoa(binary) })
      })

      await vi.advanceTimersByTimeAsync(2_399)
      expect(transcribeSpy).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)
      expect(transcribeSpy).toHaveBeenCalledTimes(1)
      pipeClientWs.emit("close")
    } finally {
      vi.useRealTimers()
    }
  })

  it("extracts personal memories after Live and Pipeline calls, injects them on the next call, and isolates speaker profiles", async () => {
    await fake
      .prepare("UPDATE households SET family_facts = ? WHERE id = 1")
      .bind("主要長輩喜歡看歌仔戲")
      .run()
    await repo.addChatTurn(asD1(fake), "mom", "主要長輩早上的LINE訊息", 1)

    // 非法 speaker 參數必須 fail-closed 回 400
    const { room } = makeRoom({ SON_LINE_USER_ID: "CAREGIVER_1" })
    const badRes = await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1&speaker=bad:key", {
        headers: { Upgrade: "websocket" }
      })
    )
    expect(badRes.status).toBe(400)

    // 第 1 通（Live 模式，預設 elder）：聊到陽台九層塔煎蛋，掛斷後背景萃取記憶，且不阻塞照護者通知
    vi.mocked(geminiClient.callGemini).mockResolvedValueOnce(
      JSON.stringify({
        memories: [
          {
            topic: "陽台九層塔煎蛋",
            summary: "陽台九層塔長得很茂盛，想摘下來煎蛋",
            followUpHook: "上次聽您說陽台九層塔長得好茂盛，這兩天有摘來煎蛋嗎"
          }
        ]
      })
    )

    const call1Res = await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    expect(call1Res.status).toBe(101)
    const liveWs1 = upstreamSockets[0]!
    liveWs1.emit("open")
    liveWs1.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
    liveWs1.emit("message", {
      data: JSON.stringify({
        serverContent: {
          inputTranscription: { text: "我陽台種的九層塔最近長得好茂盛，明天想摘一些來煎蛋。" },
          outputTranscription: { text: "九層塔煎蛋最香了！" },
          turnComplete: true
        }
      })
    })
    await Promise.resolve()
    pairs[0]!.server.emit("close")
    await new Promise((r) => setTimeout(r, 20))

    expect((await repo.getPersonalMemories(asD1(fake), 1, "elder")).map((m) => m.topic)).toEqual([
      "陽台九層塔煎蛋"
    ])
    expect(lineClient.pushText).toHaveBeenCalled()

    // 同戶另一位成員（speaker=tester-1，Pipeline 模式）：不應收到主要長輩的歌仔戲／九層塔／LINE 對話，且自身記憶獨立儲存
    vi.mocked(geminiClient.callGemini).mockResolvedValueOnce(
      JSON.stringify({
        memories: [
          {
            topic: "週末爬象山",
            summary: "喜歡週末早上爬象山再喝冰豆漿"
          }
        ]
      })
    )
    const capturedSystemPrompts: string[] = []
    const fakePipelineClient = {
      transcribe: vi.fn().mockResolvedValue({
        transcript: "我週末早上很喜歡去爬象山，下山再買一杯冰豆漿。",
        latencyMs: 10,
        provider: "gemini"
      }),
      streamReply: vi.fn().mockImplementation(async (sys: string, _hist, _user, onDelta) => {
        capturedSystemPrompts.push(sys)
        onDelta("爬完象山喝冰豆漿超讚。")
        return { fullText: "爬完象山喝冰豆漿超讚。", ttftMs: 10, latencyMs: 20, model: "m" }
      }),
      streamTts: vi.fn().mockImplementation(async (_text, callbacks) => {
        callbacks.onPcmChunk(new Uint8Array([1, 2]))
        return { totalBytes: 2, ttfbMs: 10, latencyMs: 20, provider: "azure" }
      })
    }
    const { room: pipeRoom } = makeRoom(
      {
        VOICE_CALL_ENGINE: "pipeline",
        GEMINI_API_KEY: "gem-key",
        AZURE_SPEECH_KEY: "az-key",
        AZURE_SPEECH_REGION: "eastasia",
        VOICE_CALL_TURN_SILENCE_MS: "500"
      },
      undefined,
      new Map<string, unknown>(),
      fakePipelineClient
    )
    await pipeRoom.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1&speaker=tester-1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const pipeServerWs = pairs.at(-1)!.server
    const loudFrame = new Uint8Array(20_000)
    for (let i = 0; i < loudFrame.length; i += 2) {
      loudFrame[i] = 0x00
      loudFrame[i + 1] = 0x20
    }
    pipeServerWs.emit("message", {
      data: JSON.stringify({ type: "audio", data: bytesToBase64(loudFrame) })
    })
    await new Promise((r) => setTimeout(r, 620))
    pipeServerWs.emit("close")
    await new Promise((r) => setTimeout(r, 30))

    expect(capturedSystemPrompts[0]).not.toContain("歌仔戲")
    expect(capturedSystemPrompts[0]).not.toContain("陽台九層塔煎蛋")
    expect(capturedSystemPrompts[0]).not.toContain("主要長輩早上的LINE訊息")
    expect((await repo.getPersonalMemories(asD1(fake), 1, "tester-1")).map((m) => m.topic)).toEqual(
      ["週末爬象山"]
    )
    // tester-1 的對話不得寫入主要長輩共用的 chat_turns
    expect(fake.chatTurns.some((t) => t.content.includes("爬象山"))).toBe(false)

    // 第 2 通（Live 模式，預設 elder 重撥）：系統提示詞自動帶入「陽台九層塔煎蛋」，且絕不混入 tester-1 的「週末爬象山」
    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const liveWs2 = upstreamSockets.at(-1)!
    liveWs2.emit("open")
    const setup2Text = liveWs2.sent[0] ?? ""
    expect(setup2Text).toContain("陽台九層塔煎蛋")
    expect(setup2Text).not.toContain("週末爬象山")
    pairs.at(-1)!.server.emit("close")
    await new Promise((r) => setTimeout(r, 20))
  })

  it("detaches post-call memory extraction so replacing an active call never blocks beyond the 2-second startup barrier", async () => {
    vi.useFakeTimers()
    let releaseSlowGemini: (() => void) | undefined
    try {
      const { room } = makeRoom()
      await room.fetch(
        new Request("https://voice-room.internal/ws?mode=call&household=1", {
          headers: { Upgrade: "websocket" }
        })
      )
      const ws1 = upstreamSockets[0]!
      ws1.emit("open")
      ws1.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
      ws1.emit("message", {
        data: JSON.stringify({
          serverContent: {
            inputTranscription: { text: "今天下午在陽台幫薄荷跟九層塔澆水，葉子長得特別漂亮。" },
            outputTranscription: { text: "陽台綠油油的一定很療癒。" },
            turnComplete: true
          }
        })
      })
      await Promise.resolve()

      // 模擬上一通掛斷後的 Gemini 記憶萃取卡住不回應（例如慢速網路 15 秒）
      vi.mocked(geminiClient.callGemini).mockImplementationOnce(
        () =>
          new Promise<string | null>((resolve) => {
            releaseSlowGemini = () => resolve(null)
          })
      )

      let replacementResolved = false
      const replacementPromise = room
        .fetch(
          new Request("https://voice-room.internal/ws?mode=call&household=1", {
            headers: { Upgrade: "websocket" }
          })
        )
        .then((res) => {
          replacementResolved = true
          return res
        })

      // 推進滿 2 秒 startup barrier 後，新通話升級必須立刻完成，不可被上一通 15 秒 Gemini 請求卡住。
      await vi.advanceTimersByTimeAsync(2_000)
      const replacementRes = await replacementPromise
      expect(replacementResolved).toBe(true)
      expect(replacementRes.status).toBe(101)
      pairs.at(-1)!.server.emit("close")
    } finally {
      releaseSlowGemini?.()
      vi.useRealTimers()
    }
  })

  it("omits feedback quick replies when call-ended summary falls back to a household group", async () => {
    await repo.setLineGroupId(asD1(fake), "C0123456789abcdef0123456789abcdef", 1)
    const { room } = makeRoom({ SON_LINE_USER_ID: undefined })

    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=call&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    const tabletWs = pairs[0]!.server
    const geminiWs = upstreamSockets[0]!
    geminiWs.emit("message", { data: JSON.stringify({ setupComplete: {} }) })
    await Promise.resolve()

    tabletWs.emit("message", { data: JSON.stringify({ type: "hangup" }) })
    await new Promise((r) => setTimeout(r, 10))

    expect(lineClient.pushText).toHaveBeenCalledWith(
      "C0123456789abcdef0123456789abcdef",
      expect.stringContaining("小花田語音通話已結束"),
      "line-tok"
    )
  })
})
