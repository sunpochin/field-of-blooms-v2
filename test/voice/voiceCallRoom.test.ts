// 檔案用途：測試 VoiceCallRoom Durable Object 的待機響鈴、家人語音留言通知與跨戶隔離、Gemini Live 雙向橋接、Barge-in、紅旗告警與 3 分鐘熔斷。
// 所在層：test/voice；以 FakeD1 與記憶體 MockWebSocket 驗證完整生命週期與隔離規則。
// 主要關聯：src/voice/voiceCallRoom.ts、src/voice/liveProtocol.ts 與 src/privacy/sensitiveFilter.ts。

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { FakeD1 } from "../testUtils/fakeD1"
import type { Env } from "../../src/config/env"

vi.mock("../../src/line/client", () => ({
  pushText: vi.fn().mockResolvedValue(true)
}))
vi.mock("../../src/voice/fcmPush", () => ({
  hasFcmConfig: vi.fn().mockReturnValue(false),
  sendFcmIncomingCallPush: vi
    .fn()
    .mockResolvedValue({ sent: 0, sentTokens: [], invalidTokens: [], failed: 0 })
}))

const lineClient = await import("../../src/line/client")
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

    // 5. 平板掛斷後應自動私訊照護者通話摘要（不含對話原文），並寫入參與統計
    clock = 66_000
    tabletWs.emit("message", { data: JSON.stringify({ type: "hangup" }) })
    await new Promise((r) => setTimeout(r, 10))
    expect(tabletWs.readyState).toBe(3)
    expect(geminiWs.readyState).toBe(3)
    expect(lineClient.pushText).toHaveBeenCalledWith(
      "SON_1",
      expect.stringContaining("小花田語音通話已結束"),
      "line-tok"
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
})
