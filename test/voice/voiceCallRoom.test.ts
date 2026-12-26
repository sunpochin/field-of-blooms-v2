// 檔案用途：測試 VoiceCallRoom Durable Object 的待機響鈴、Gemini Live 雙向橋接、Barge-in、紅旗告警與 3 分鐘熔斷。
// 所在層：test/voice；以 FakeD1 與記憶體 MockWebSocket 驗證完整生命週期與隔離規則。
// 主要關聯：src/voice/voiceCallRoom.ts、src/voice/liveProtocol.ts 與 src/privacy/sensitiveFilter.ts。

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { FakeD1 } from "../testUtils/fakeD1"
import type { Env } from "../../src/config/env"

vi.mock("../../src/line/client", () => ({
  pushText: vi.fn().mockResolvedValue(true)
}))

const lineClient = await import("../../src/line/client")
const { VoiceCallRoom } = await import("../../src/voice/voiceCallRoom")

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

  emit(type: string, ev: { data?: unknown } = {}): void {
    for (const cb of this.listeners.get(type) ?? []) cb(ev)
  }

  parsedSent(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>)
  }
}

const createMockDoState = (sharedStore = new Map<string, unknown>()) => {
  const accepted = new Map<WebSocket, string[]>()
  return {
    storage: {
      async get<T>(key: string): Promise<T | undefined> {
        return sharedStore.get(key) as T | undefined
      },
      async put(key: string, value: unknown): Promise<void> {
        sharedStore.set(key, value)
      },
      async delete(key: string): Promise<boolean> {
        return sharedStore.delete(key)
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
  } as unknown as DurableObjectState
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
    sharedStore = new Map<string, unknown>()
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

    // 1. Gemini 收到 setup（含 Leda 與系統提示詞）
    const setupMsg = geminiWs.parsedSent()[0] as {
      setup: {
        model: string
        generationConfig: {
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: string } } }
        }
      }
    }
    expect(setupMsg.setup.model).toContain("gemini-2.5-flash-native-audio-latest")
    expect(
      setupMsg.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName
    ).toBe("Leda")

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

    // 5. 平板掛斷
    tabletWs.emit("message", { data: JSON.stringify({ type: "hangup" }) })
    await new Promise((r) => setTimeout(r, 10))
    expect(tabletWs.readyState).toBe(3)
    expect(geminiWs.readyState).toBe(3)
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
    expect(lineClient.pushText).toHaveBeenCalledTimes(1)

    const hangupPromise = (async () => {
      tabletWs.emit("message", { data: JSON.stringify({ type: "hangup" }) })
    })()
    resolvePush(true)
    await hangupPromise
    await new Promise((r) => setTimeout(r, 10))

    expect(lineClient.pushText).toHaveBeenCalledTimes(1)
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

    // 超過 90 秒 TTL 後新連線不應收到過期來電
    clock += 30_000
    await room.fetch(
      new Request("https://voice-room.internal/ws?mode=standby&household=1", {
        headers: { Upgrade: "websocket" }
      })
    )
    expect(pairs[3]!.server.parsedSent().map((m) => m.type)).toEqual(["ready"])
  })
})
