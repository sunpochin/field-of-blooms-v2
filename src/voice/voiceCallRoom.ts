// 檔案用途：Cloudflare Durable Object 語音通話房間，負責客廳平板待機 Hibernation WebSocket、遠端響鈴廣播與 Gemini Live 雙向音訊橋接。
// 所在層：src/voice；由 src/routes/voiceCall.ts 透過 VOICE_CALL_ROOM binding 調度，並於 src/index.ts 匯出類別。
// 主要關聯：src/voice/liveProtocol.ts、src/gemini/prompt.ts、src/domain/chat.ts 與 src/privacy/sensitiveFilter.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { loadHouseholdPersonaOptions } from "../domain/chat"
import { getCaregiverLineTargetIds } from "../domain/memberDelivery"
import { buildVoiceCallSystemPrompt, type ChatTurn } from "../gemini/prompt"
import { pushText as linePush } from "../line/client"
import { safeLog } from "../privacy/logGuard"
import { detectElderDistressSignal } from "../privacy/sensitiveFilter"
import {
  buildGeminiLiveAudioChunk,
  buildGeminiLiveClientGreeting,
  buildGeminiLiveSetupMessage,
  buildGeminiLiveUrl,
  decodeWsPayloadText,
  DEFAULT_GEMINI_LIVE_MODEL,
  DEFAULT_VOICE_CALL_IDLE_TIMEOUT_MS,
  DEFAULT_VOICE_CALL_MAX_DURATION_MS,
  parseGeminiLiveServerMessage
} from "./liveProtocol"

const DEFAULT_TTS_VOICE = "Leda"
// 保留 90 秒讓長輩從其他房間慢慢走到客廳平板接聽，避免急著起身跌倒或來不及接起。
const PENDING_RING_TTL_MS = 90_000
const PENDING_RING_STORAGE_KEY = "pendingRing"
const DEFAULT_CALL_GREETING =
  "請以小花田的身分用一句溫暖親切的台語或國語習慣問候開場，跟她打聲招呼並問一個具體輕鬆的小問題。"

export interface VoiceCallRoomDeps {
  createUpstreamSocket?: (url: string) => WebSocket
  createWebSocketPair?: () => { client: WebSocket; server: WebSocket }
  createWebSocketResponse?: (client: WebSocket) => Response
  now?: () => number
}

interface PendingRing {
  callId: string
  reason: string
  greetingPrompt: string
  ringingAt: number
}

interface ActiveCallSession {
  callId: string
  householdId: number
  clientWs: WebSocket
  geminiWs: WebSocket
  geminiReady: boolean
  startedAt: number
  lastUserAudioAt: number | null
  ttfaSamplesMs: number[]
  waitingForFirstAudio: boolean
  userTranscriptBuf: string
  botTranscriptBuf: string
  turnCount: number
  maxTimer: ReturnType<typeof setTimeout>
  idleTimer: ReturnType<typeof setTimeout>
  cleanedUp: boolean
  distressAlerted: boolean
  distressAlertPromise: Promise<void> | null
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" }
  })

const parsePositiveInt = (raw: string | null | undefined, fallback: number): number => {
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isInteger(n) && n >= 1 ? n : fallback
}

const safeSendJson = (ws: WebSocket, payload: unknown): boolean => {
  try {
    if (ws.readyState !== 1) return false
    ws.send(JSON.stringify(payload))
    return true
  } catch {
    return false
  }
}

const normalizeCloseCode = (code: number): number =>
  code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015 ? code : 1000

const safeCloseWs = (ws: WebSocket, code = 1000, reason = "normal"): void => {
  try {
    if (ws.readyState === 0 || ws.readyState === 1) ws.close(normalizeCloseCode(code), reason)
  } catch {
    // 忽略已斷線或重複關閉的 socket 例外，確保清理冪等。
  }
}

const medianMs = (samples: number[]): number => {
  if (samples.length === 0) return 0
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)] ?? 0
}

// 刻意實作 @cloudflare/workers-types 全域 DurableObject 介面（不直接 import "cloudflare:workers"），
// 讓同一份類別可在 Vitest Node 環境直接進行完整生命周期單元測試。
export class VoiceCallRoom implements DurableObject {
  private readonly createUpstreamSocket: (url: string) => WebSocket
  private readonly createWebSocketPair: () => { client: WebSocket; server: WebSocket }
  private readonly createWebSocketResponse: (client: WebSocket) => Response
  private readonly now: () => number

  private pendingRing: PendingRing | null = null
  private pendingRingVersion = 0
  private activeSession: ActiveCallSession | null = null
  // 單調遞增世代編號：確保連點或併發 /ws?mode=call 在 await D1 期間能立刻作廢舊連線，絕不同時開兩條 Gemini WS。
  private activeCallGeneration = 0

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    deps: VoiceCallRoomDeps = {}
  ) {
    this.createUpstreamSocket = deps.createUpstreamSocket ?? ((url) => new WebSocket(url))
    this.createWebSocketPair =
      deps.createWebSocketPair ??
      (() => {
        const pair = new WebSocketPair()
        return { client: pair[0], server: pair[1] }
      })
    this.createWebSocketResponse =
      deps.createWebSocketResponse ??
      ((client) => new Response(null, { status: 101, webSocket: client }))
    this.now = deps.now ?? (() => Date.now())

    // 讓待機心跳 ping/pong 在 Cloudflare 邊緣直接自動回覆，不喚醒休眠中的 Durable Object。
    if (typeof WebSocketRequestResponsePair !== "undefined") {
      this.ctx.setWebSocketAutoResponse?.(
        new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}')
      )
    }
  }

  private broadcastStandby(payload: unknown): number {
    let delivered = 0
    for (const ws of this.ctx.getWebSockets("standby")) {
      if (safeSendJson(ws, payload)) delivered++
    }
    return delivered
  }

  // 待機期間 DO 會進入 Hibernation 而清空記憶體欄位，因此來電響鈴必須落盤到 ctx.storage。
  private async savePendingRing(ring: PendingRing | null): Promise<void> {
    this.pendingRingVersion++
    this.pendingRing = ring
    if (ring) {
      await this.ctx.storage.put(PENDING_RING_STORAGE_KEY, ring)
    } else {
      await this.ctx.storage.delete(PENDING_RING_STORAGE_KEY)
    }
  }

  private async loadFreshPendingRing(): Promise<PendingRing | null> {
    if (this.pendingRing) {
      if (this.now() - this.pendingRing.ringingAt > PENDING_RING_TTL_MS) {
        await this.savePendingRing(null)
        return null
      }
      return this.pendingRing
    }
    const versionBeforeRead = this.pendingRingVersion
    const ring = (await this.ctx.storage.get<PendingRing>(PENDING_RING_STORAGE_KEY)) ?? null
    // 若 await storage.get 期間有新的響鈴寫入或清除，不可用舊讀取結果覆寫最新狀態。
    if (versionBeforeRead !== this.pendingRingVersion) {
      return this.pendingRing
    }
    if (!ring) return null
    if (this.now() - ring.ringingAt > PENDING_RING_TTL_MS) {
      await this.savePendingRing(null)
      return null
    }
    this.pendingRing = ring
    return ring
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (request.method === "POST" && url.pathname === "/internal/ring") {
      let body: { householdId?: number; reason?: string; greetingPrompt?: string } = {}
      try {
        body = (await request.json()) as typeof body
      } catch {
        // 允許無 body 的預設響鈴呼叫
      }
      const callId = crypto.randomUUID()
      const reason = body.reason?.trim() || "家人請小花田打電話來陪您聊天"
      const greetingPrompt = body.greetingPrompt?.trim() || DEFAULT_CALL_GREETING
      await this.savePendingRing({ callId, reason, greetingPrompt, ringingAt: this.now() })

      const delivered = this.broadcastStandby({
        type: "incoming_call",
        callId,
        reason,
        ringTimeoutMs: PENDING_RING_TTL_MS
      })
      safeLog({ type: "voice_call_ring_requested", status: delivered })
      return jsonResponse({ delivered, callId })
    }

    if (request.method === "GET" && url.pathname === "/internal/status") {
      return jsonResponse({
        standbyCount: this.ctx.getWebSockets("standby").length,
        inCall: Boolean(this.activeSession),
        activeCallId: this.activeSession?.callId ?? null
      })
    }

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected Upgrade: websocket", { status: 426 })
      }
      const mode = url.searchParams.get("mode") === "call" ? "call" : "standby"
      const householdId = parsePositiveInt(
        url.searchParams.get("household"),
        repo.DEFAULT_HOUSEHOLD_ID
      )

      if (mode === "standby") {
        const { client, server } = this.createWebSocketPair()
        // 只有純待機長連線走 Hibernation API（0 記憶體駐留計費）；實際通話因連出 Gemini WS 本就釘住記憶體，改用一般 accept()。
        this.ctx.acceptWebSocket(server, ["standby"])
        server.serializeAttachment?.({ householdId, mode: "standby" })
        safeSendJson(server, { type: "ready", mode: "standby" })
        const freshRing = await this.loadFreshPendingRing()
        if (freshRing) {
          // 重連補推時同步傳遞剩餘響鈴時間，避免平板端逾時與伺服器 TTL 脫節。
          const remainingMs = Math.max(
            5_000,
            PENDING_RING_TTL_MS - Math.max(0, this.now() - freshRing.ringingAt)
          )
          safeSendJson(server, {
            type: "incoming_call",
            callId: freshRing.callId,
            reason: freshRing.reason,
            ringTimeoutMs: remainingMs
          })
        }
        return this.createWebSocketResponse(client)
      }

      if (!this.env.GEMINI_API_KEY) {
        return jsonResponse({ error: "GEMINI_API_KEY is not configured" }, 503)
      }

      // 在任何 await 之前同步搶佔新世代編號，讓同時進來的重複連點請求在查完 D1 後自動退出。
      const generation = ++this.activeCallGeneration
      if (this.activeSession) {
        await this.endCall(this.activeSession, "replaced_by_new_call")
      }

      const freshRing = await this.loadFreshPendingRing()
      const requestedCallId = url.searchParams.get("callId")?.trim()
      const callId = requestedCallId || freshRing?.callId || crypto.randomUUID()
      const greetingPrompt =
        freshRing && (!requestedCallId || freshRing.callId === requestedCallId)
          ? freshRing.greetingPrompt
          : DEFAULT_CALL_GREETING

      const { client, server } = this.createWebSocketPair()
      server.accept?.()

      if (generation !== this.activeCallGeneration) {
        safeCloseWs(server, 1000, "superseded_by_new_call")
        return this.createWebSocketResponse(client)
      }

      await this.savePendingRing(null)
      if (generation !== this.activeCallGeneration) {
        safeCloseWs(server, 1000, "superseded_by_new_call")
        return this.createWebSocketResponse(client)
      }
      this.broadcastStandby({ type: "call_answered", callId })
      await this.startLiveCallBridge(server, householdId, callId, greetingPrompt, generation)
      return this.createWebSocketResponse(client)
    }

    return new Response("Not found", { status: 404 })
  }

  // Hibernation 訊息處理（僅供 standby 待機連線使用）
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const text = await decodeWsPayloadText(message)
    if (!text) return
    let parsed: { type?: string; callId?: string }
    try {
      parsed = JSON.parse(text) as { type?: string; callId?: string }
    } catch {
      return
    }
    if (parsed.type === "ping") {
      safeSendJson(ws, { type: "pong" })
    } else if (parsed.type === "decline_call") {
      const freshRing = await this.loadFreshPendingRing()
      if (parsed.callId && freshRing && parsed.callId !== freshRing.callId) {
        return
      }
      const callId = parsed.callId ?? freshRing?.callId ?? ""
      await this.savePendingRing(null)
      this.broadcastStandby({ type: "call_declined", callId })
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    safeCloseWs(ws, code, reason)
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    safeCloseWs(ws, 1011, "standby_error")
  }

  private async startLiveCallBridge(
    clientWs: WebSocket,
    householdId: number,
    callId: string,
    greetingPrompt: string,
    generation: number
  ): Promise<void> {
    let clientClosedEarly = false
    const earlyCloseHandler = () => {
      clientClosedEarly = true
    }
    clientWs.addEventListener("close", earlyCloseHandler)

    let systemInstruction: string
    let geminiWs: WebSocket
    try {
      const [personaOptions, familyFacts, recentRows] = await Promise.all([
        loadHouseholdPersonaOptions(this.env, this.env.DB, householdId),
        repo.getHouseholdFamilyFacts(this.env.DB, householdId),
        repo.getRecentChatTurns(this.env.DB, householdId)
      ])
      if (clientClosedEarly || generation !== this.activeCallGeneration) {
        safeCloseWs(clientWs, 1000, "superseded_by_new_call")
        return
      }
      const history: ChatTurn[] = recentRows.map((r) => ({ role: r.role, content: r.content }))
      systemInstruction = buildVoiceCallSystemPrompt(familyFacts, history, personaOptions)
      geminiWs = this.createUpstreamSocket(buildGeminiLiveUrl(this.env.GEMINI_API_KEY!))
    } catch {
      safeLog({ type: "voice_call_bridge_init_failed" })
      safeSendJson(clientWs, { type: "call_ended", reason: "init_failed" })
      safeCloseWs(clientWs, 1011, "init_failed")
      return
    }

    const maxDurationMs = parsePositiveInt(
      this.env.VOICE_CALL_MAX_DURATION_MS,
      DEFAULT_VOICE_CALL_MAX_DURATION_MS
    )

    const session: ActiveCallSession = {
      callId,
      householdId,
      clientWs,
      geminiWs,
      geminiReady: false,
      startedAt: this.now(),
      lastUserAudioAt: null,
      ttfaSamplesMs: [],
      waitingForFirstAudio: false,
      userTranscriptBuf: "",
      botTranscriptBuf: "",
      turnCount: 0,
      cleanedUp: false,
      distressAlerted: false,
      distressAlertPromise: null,
      maxTimer: setTimeout(() => {
        void this.endCall(session, "max_duration_reached")
      }, maxDurationMs),
      idleTimer: setTimeout(() => {
        void this.endCall(session, "idle_timeout")
      }, DEFAULT_VOICE_CALL_IDLE_TIMEOUT_MS)
    }
    this.activeSession = session

    const resetIdleTimer = () => {
      if (session.cleanedUp) return
      clearTimeout(session.idleTimer)
      session.idleTimer = setTimeout(() => {
        void this.endCall(session, "idle_timeout")
      }, DEFAULT_VOICE_CALL_IDLE_TIMEOUT_MS)
    }

    const sendSetup = () => {
      const setupPayload = buildGeminiLiveSetupMessage({
        model: this.env.GEMINI_LIVE_MODEL?.trim() || DEFAULT_GEMINI_LIVE_MODEL,
        voiceName: this.env.GEMINI_TTS_VOICE?.trim() || DEFAULT_TTS_VOICE,
        systemInstruction
      })
      safeSendJson(geminiWs, setupPayload)
    }

    if (geminiWs.readyState === 1) {
      sendSetup()
    } else {
      geminiWs.addEventListener("open", sendSetup)
    }

    geminiWs.addEventListener("message", (event) => {
      void this.handleGeminiMessage(session, event.data, maxDurationMs, greetingPrompt)
    })
    geminiWs.addEventListener("close", () => {
      void this.endCall(session, "gemini_closed")
    })
    geminiWs.addEventListener("error", () => {
      void this.endCall(session, "gemini_error")
    })

    clientWs.addEventListener("message", (event) => {
      resetIdleTimer()
      void this.handleClientMessage(session, event.data)
    })
    clientWs.addEventListener("close", () => {
      void this.endCall(session, "client_closed")
    })
    clientWs.addEventListener("error", () => {
      void this.endCall(session, "client_error")
    })
  }

  private async handleGeminiMessage(
    session: ActiveCallSession,
    rawData: unknown,
    maxDurationMs: number,
    greetingPrompt: string
  ): Promise<void> {
    if (session.cleanedUp) return
    const text = await decodeWsPayloadText(rawData)
    if (!text) return
    const parsed = parseGeminiLiveServerMessage(text)
    if (parsed.kind === "invalid") return

    if (parsed.setupComplete && !session.geminiReady) {
      session.geminiReady = true
      safeSendJson(session.clientWs, {
        type: "call_connected",
        callId: session.callId,
        maxDurationSec: Math.round(maxDurationMs / 1000)
      })
      // 讓小花田在接聽後主動先開口招呼，避免長輩對著無聲畫面不知何時說話。
      safeSendJson(session.geminiWs, buildGeminiLiveClientGreeting(greetingPrompt))
    }

    if (parsed.inputTranscript) {
      session.userTranscriptBuf += parsed.inputTranscript
      // 非同步背景掃描紅旗詞，避免等待 LINE HTTP 推播時卡住音訊串流。
      void this.checkAndAlertDistress(session)
    }
    if (parsed.outputTranscript) {
      session.botTranscriptBuf += parsed.outputTranscript
    }

    if (parsed.interrupted) {
      session.waitingForFirstAudio = false
      safeSendJson(session.clientWs, { type: "interrupted" })
    }

    for (const chunk of parsed.audioChunks) {
      if (session.waitingForFirstAudio && session.lastUserAudioAt !== null) {
        const ttfaMs = Math.max(0, this.now() - session.lastUserAudioAt)
        session.ttfaSamplesMs.push(ttfaMs)
        session.waitingForFirstAudio = false
        safeSendJson(session.clientWs, { type: "telemetry", ttfaMs })
      }
      safeSendJson(session.clientWs, { type: "audio", data: chunk })
    }

    if (parsed.turnComplete) {
      session.turnCount++
      safeSendJson(session.clientWs, { type: "turn_complete" })
      await this.flushTranscriptsToDb(session)
    }
  }

  private async handleClientMessage(session: ActiveCallSession, rawData: unknown): Promise<void> {
    if (session.cleanedUp) return
    const text = await decodeWsPayloadText(rawData)
    if (!text) return
    let parsed: { type?: string; data?: string }
    try {
      parsed = JSON.parse(text) as { type?: string; data?: string }
    } catch {
      return
    }

    if (parsed.type === "ping") {
      safeSendJson(session.clientWs, { type: "pong" })
      return
    }
    if (parsed.type === "hangup") {
      await this.endCall(session, "client_hangup")
      return
    }
    if (parsed.type === "audio" && typeof parsed.data === "string" && parsed.data.length > 0) {
      if (!session.geminiReady || session.geminiWs.readyState !== 1) return
      session.lastUserAudioAt = this.now()
      session.waitingForFirstAudio = true
      safeSendJson(session.geminiWs, buildGeminiLiveAudioChunk(parsed.data))
    }
  }

  private async checkAndAlertDistress(session: ActiveCallSession): Promise<void> {
    if (session.distressAlerted || session.distressAlertPromise) return
    const userText = session.userTranscriptBuf.trim()
    if (!userText) return
    const signal = detectElderDistressSignal(userText)
    if (!signal) return

    // 先同步建立並掛上鎖定 Promise，防止串流分段轉錄或 endCall 同時觸發多次緊急推播。
    const task = (async () => {
      safeLog({ type: "voice_call_distress_detected", detail: signal })
      try {
        const targets = await getCaregiverLineTargetIds(this.env.DB, this.env, session.householdId)
        const results = await Promise.all(
          targets.map((id) =>
            linePush(
              id,
              `⚠️ 小花田在即時語音通話中聽到長輩提到「${signal}」，請立刻打電話或請人關心長輩狀況！`,
              this.env.LINE_CHANNEL_ACCESS_TOKEN
            )
          )
        )
        if (results.some(Boolean)) session.distressAlerted = true
      } catch {
        safeLog({ type: "voice_call_distress_alert_failed" })
      } finally {
        session.distressAlertPromise = null
      }
    })()

    session.distressAlertPromise = task
    await task
  }

  private async flushTranscriptsToDb(session: ActiveCallSession): Promise<void> {
    const userText = session.userTranscriptBuf.trim()
    const botText = session.botTranscriptBuf.trim()
    session.userTranscriptBuf = ""
    session.botTranscriptBuf = ""

    if (!userText && !botText) return
    try {
      if (userText) await repo.addChatTurn(this.env.DB, "mom", userText, session.householdId)
      if (botText) await repo.addChatTurn(this.env.DB, "bot", botText, session.householdId)
    } catch {
      safeLog({ type: "voice_call_turn_persist_failed" })
    }
  }

  private async endCall(session: ActiveCallSession, reason: string): Promise<void> {
    if (session.cleanedUp) return
    session.cleanedUp = true
    clearTimeout(session.maxTimer)
    clearTimeout(session.idleTimer)
    if (this.activeSession === session) this.activeSession = null

    // 先關閉出站 Gemini WebSocket 與通知平板，避免慢速外部 LINE/D1 I/O 拖住連線或延長計費。
    safeSendJson(session.clientWs, { type: "call_ended", reason })
    safeCloseWs(session.clientWs, 1000, reason)
    safeCloseWs(session.geminiWs, 1000, reason)

    if (session.distressAlertPromise) {
      await session.distressAlertPromise
    }
    await this.checkAndAlertDistress(session)
    await this.flushTranscriptsToDb(session)

    const durationSec = Math.max(0, Math.round((this.now() - session.startedAt) / 1000))
    const p50TtfaMs = medianMs(session.ttfaSamplesMs)
    // 僅記錄延遲與統計數字，絕不把長輩語音轉錄原文印入日誌。
    safeLog({
      type: "voice_call_ended",
      status: durationSec,
      detail: `reason=${reason},turns=${session.turnCount},p50TtfaMs=${p50TtfaMs}`
    })
  }
}

// 供排程或 LINE admin 指令喚醒指定家庭的待機平板響鈴；未綁定 VOICE_CALL_ROOM 時安全回 null。
export const triggerHouseholdVoiceRing = async (
  env: Env,
  householdId: number,
  payload: { reason: string; greetingPrompt?: string }
): Promise<{ delivered: number; callId: string } | null> => {
  if (!env.VOICE_CALL_ROOM) return null
  const id = env.VOICE_CALL_ROOM.idFromName(`household-${householdId}`)
  const stub = env.VOICE_CALL_ROOM.get(id)
  const response = await stub.fetch("https://voice-room.internal/internal/ring", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ householdId, ...payload })
  })
  if (!response.ok) return null
  return (await response.json()) as { delivered: number; callId: string }
}
