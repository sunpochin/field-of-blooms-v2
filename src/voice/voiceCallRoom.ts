// 檔案用途：Cloudflare Durable Object 語音通話房間，負責客廳平板待機 Hibernation WebSocket、心跳追蹤、遠端響鈴廣播、通話回報與 Gemini Live 雙向音訊橋接。
// 所在層：src/voice；由 src/routes/voiceCall.ts 透過 VOICE_CALL_ROOM binding 調度，並於 src/index.ts 匯出類別。
// 主要關聯：src/voice/liveProtocol.ts、src/gemini/prompt.ts、src/domain/chat.ts、src/domain/participationSummary.ts、src/ops/alert.ts 與 src/privacy/sensitiveFilter.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { loadHouseholdPersonaOptions } from "../domain/chat"
import { getCaregiverLineTargetIds } from "../domain/memberDelivery"
import { formatDurationZh } from "../domain/participationSummary"
import { todayDateStr } from "../domain/time"
import { buildVoiceCallSystemPrompt, type ChatTurn } from "../gemini/prompt"
import { pushText as linePush } from "../line/client"
import { sendOpsAlert } from "../ops/alert"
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
const LAST_HEARTBEAT_STORAGE_KEY = "lastHeartbeatAt"
const DEFAULT_CALL_GREETING =
  "請以小花田的身分用一句溫暖親切的台語或國語習慣問候開場，跟她打聲招呼並問一個具體輕鬆的小問題。"

export interface VoiceCallRoomStatus {
  standbyCount: number
  online: boolean
  inCall: boolean
  activeCallId: string | null
  lastHeartbeatAt: number | null
}

export interface VoiceCallRoomDeps {
  createUpstreamSocket?: (url: string) => WebSocket
  createWebSocketPair?: () => { client: WebSocket; server: WebSocket }
  createWebSocketResponse?: (client: WebSocket) => Response
  now?: () => number
}

interface PendingRing {
  callId: string
  householdId?: number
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
  opsAlerted: boolean
}

const formatCallEndReason = (reason: string): string => {
  if (reason === "client_hangup" || reason === "client_closed") return "已掛斷"
  if (reason === "max_duration_reached") return "已達單次最長 3 分鐘上限"
  if (reason === "idle_timeout") return "無語音互動自動結束"
  if (reason === "gemini_closed" || reason === "gemini_error") return "系統連線中斷"
  if (reason === "replaced_by_new_call") return "重新發起新通話"
  if (reason === "client_error") return "平板連線中斷"
  return "通話結束"
}

const formatCallEndedCaregiverMessage = (
  durationSec: number,
  turnCount: number,
  reason: string
): string =>
  [
    "📞 小花田語音通話已結束",
    `通話時長：${formatDurationZh(durationSec)}`,
    `對話輪數：${turnCount} 輪`,
    `結束方式：${formatCallEndReason(reason)}`
  ].join("\n")

const isGeminiFailureReason = (reason: string): boolean =>
  reason === "gemini_error" ||
  reason === "gemini_closed" ||
  reason === "gemini_setup_failed" ||
  reason === "max_duration_reached" ||
  reason === "idle_timeout"

const safeCloseCodeFromEvent = (event: unknown): number | null => {
  if (!event || typeof event !== "object") return null
  const code = Reflect.get(event, "code")
  return typeof code === "number" && Number.isFinite(code) ? code : null
}

const parseVoiceCallRoomStatus = (raw: unknown): VoiceCallRoomStatus | null => {
  if (!raw || typeof raw !== "object") return null
  const standbyCount = Reflect.get(raw, "standbyCount")
  const inCall = Reflect.get(raw, "inCall")
  const online = Reflect.get(raw, "online")
  const activeCallId = Reflect.get(raw, "activeCallId")
  const lastHeartbeatAt = Reflect.get(raw, "lastHeartbeatAt")
  if (typeof standbyCount !== "number" || !Number.isFinite(standbyCount)) return null
  if (typeof inCall !== "boolean") return null
  return {
    standbyCount,
    online: typeof online === "boolean" ? online : standbyCount > 0 || inCall,
    inCall,
    activeCallId: typeof activeCallId === "string" ? activeCallId : null,
    lastHeartbeatAt:
      typeof lastHeartbeatAt === "number" && Number.isFinite(lastHeartbeatAt)
        ? lastHeartbeatAt
        : null
  }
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
  private lastHeartbeatAt: number | null = null
  private lastHeartbeatVersion = 0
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

  // 待機期間 DO 會進入 Hibernation 而清空記憶體欄位，因此來電響鈴與 90 秒未接聽 alarm 必須落盤到 ctx.storage。
  private async savePendingRing(ring: PendingRing | null): Promise<void> {
    this.pendingRingVersion++
    this.pendingRing = ring
    if (ring) {
      await this.ctx.storage.put(PENDING_RING_STORAGE_KEY, ring)
      await this.ctx.storage.setAlarm?.(ring.ringingAt + PENDING_RING_TTL_MS)
    } else {
      await this.ctx.storage.delete(PENDING_RING_STORAGE_KEY)
      await this.ctx.storage.deleteAlarm?.()
    }
  }

  private async recordHeartbeat(): Promise<number> {
    const ts = this.now()
    this.lastHeartbeatVersion++
    this.lastHeartbeatAt = ts
    await this.ctx.storage.put(LAST_HEARTBEAT_STORAGE_KEY, ts)
    return ts
  }

  private async loadLastHeartbeatAt(): Promise<number | null> {
    if (this.lastHeartbeatAt !== null) return this.lastHeartbeatAt
    const versionBeforeRead = this.lastHeartbeatVersion
    const saved = (await this.ctx.storage.get<number>(LAST_HEARTBEAT_STORAGE_KEY)) ?? null
    // 讀取 storage 期間若有新心跳到達，不可用舊值覆蓋最新時間戳。
    if (versionBeforeRead !== this.lastHeartbeatVersion) {
      return this.lastHeartbeatAt
    }
    this.lastHeartbeatAt = typeof saved === "number" && Number.isFinite(saved) ? saved : null
    return this.lastHeartbeatAt
  }

  private async loadPendingRingRaw(): Promise<PendingRing | null> {
    if (this.pendingRing) return this.pendingRing
    const versionBeforeRead = this.pendingRingVersion
    const ring = (await this.ctx.storage.get<PendingRing>(PENDING_RING_STORAGE_KEY)) ?? null
    // 若 await storage.get 期間有新的響鈴寫入或清除，不可用舊讀取結果覆寫最新狀態。
    if (versionBeforeRead !== this.pendingRingVersion) {
      return this.pendingRing
    }
    if (!ring) return null
    this.pendingRing = ring
    return ring
  }

  private async handleExpiredPendingRing(ring: PendingRing): Promise<void> {
    // 同步核對並清空記憶體 callId，確保 alarm() 與重連補推併發時只會送出一次未接聽通知。
    if (!this.pendingRing || this.pendingRing.callId !== ring.callId) return
    await this.savePendingRing(null)

    const householdId = ring.householdId ?? repo.DEFAULT_HOUSEHOLD_ID
    try {
      await repo.recordVoiceCallStats(
        this.env.DB,
        householdId,
        todayDateStr(new Date(ring.ringingAt)),
        { missedCalls: 1 }
      )
    } catch {
      safeLog({ type: "voice_call_stat_persist_failed", detail: String(householdId) })
    }

    safeLog({ type: "voice_call_ring_missed", detail: String(householdId) })
    await this.notifyCaregivers(
      householdId,
      "📵 小花田剛才響鈴 90 秒未接聽\n若方便，稍後可再傳「打電話」或親自關心長輩。",
      "voice_call_missed_push_failed"
    )
  }

  private async loadFreshPendingRing(): Promise<PendingRing | null> {
    const ring = await this.loadPendingRingRaw()
    if (!ring) return null
    if (this.now() - ring.ringingAt >= PENDING_RING_TTL_MS) {
      await this.handleExpiredPendingRing(ring)
      return null
    }
    return ring
  }

  private async notifyCaregivers(
    householdId: number,
    text: string,
    errorLogType: string
  ): Promise<void> {
    try {
      const targets = await getCaregiverLineTargetIds(this.env.DB, this.env, householdId)
      if (targets.length === 0) return
      const results = await Promise.all(
        targets.map((id) => linePush(id, text, this.env.LINE_CHANNEL_ACCESS_TOKEN))
      )
      if (results.every((ok) => !ok)) {
        safeLog({ type: errorLogType, detail: String(householdId) })
      }
    } catch {
      safeLog({ type: errorLogType, detail: String(householdId) })
    }
  }

  private async alertGeminiFailureOnce(
    session: ActiveCallSession,
    reason: string,
    closeCode: number | null = null
  ): Promise<void> {
    if (session.opsAlerted) return
    session.opsAlerted = true
    const stage = session.geminiReady ? "通話中途異常中斷" : "連線／設定失敗"
    const codeNote = closeCode !== null ? `（close code=${closeCode}）` : ""
    safeLog({
      type: "voice_call_gemini_failure",
      status: closeCode ?? undefined,
      detail: `reason=${reason},ready=${session.geminiReady}`
    })
    await sendOpsAlert(
      `Gemini Live ${stage}：${reason}${codeNote}，請檢查 API 金鑰、模型設定或網路狀態`,
      this.env,
      session.householdId
    )
  }

  // Durable Object 定時喚醒：響鈴滿 90 秒仍未被接聽或婉拒時，記錄未接統計並私訊照護者。
  async alarm(): Promise<void> {
    const ring = await this.loadPendingRingRaw()
    if (!ring) return
    const elapsedMs = this.now() - ring.ringingAt
    if (elapsedMs < PENDING_RING_TTL_MS) {
      // 若平台提早喚醒 alarm，補排回正確到期時間，避免提前誤發未接通知。
      await this.ctx.storage.setAlarm?.(ring.ringingAt + PENDING_RING_TTL_MS)
      return
    }
    await this.handleExpiredPendingRing(ring)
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
      const householdId = parsePositiveInt(
        body.householdId !== undefined ? String(body.householdId) : null,
        repo.DEFAULT_HOUSEHOLD_ID
      )
      const callId = crypto.randomUUID()
      const reason = body.reason?.trim() || "家人請小花田打電話來陪您聊天"
      const greetingPrompt = body.greetingPrompt?.trim() || DEFAULT_CALL_GREETING
      await this.savePendingRing({
        callId,
        householdId,
        reason,
        greetingPrompt,
        ringingAt: this.now()
      })

      const standbyCount = this.ctx.getWebSockets("standby").length
      const delivered = this.broadcastStandby({
        type: "incoming_call",
        callId,
        reason,
        ringTimeoutMs: PENDING_RING_TTL_MS
      })
      safeLog({ type: "voice_call_ring_requested", status: delivered })
      // 若房間確實有待機 socket 卻一則都送不出去，代表連線寫入異常，必須立即告警而非無聲吞掉。
      if (standbyCount > 0 && delivered === 0) {
        await sendOpsAlert(
          "客廳平板響鈴送達失敗（偵測到待機連線但訊息無法送出）",
          this.env,
          householdId
        )
      }
      return jsonResponse({ delivered, callId })
    }

    if (request.method === "GET" && url.pathname === "/internal/status") {
      const standbyCount = this.ctx.getWebSockets("standby").length
      const inCall = Boolean(this.activeSession)
      const lastHeartbeatAt = await this.loadLastHeartbeatAt()
      const status: VoiceCallRoomStatus = {
        standbyCount,
        online: standbyCount > 0 || inCall,
        inCall,
        activeCallId: this.activeSession?.callId ?? null,
        lastHeartbeatAt
      }
      return jsonResponse(status)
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
        await this.recordHeartbeat()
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
        safeLog({ type: "voice_call_missing_gemini_key", detail: String(householdId) })
        await sendOpsAlert("語音通話無法啟動：未設定 GEMINI_API_KEY", this.env, householdId)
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
      await this.recordHeartbeat()
      safeSendJson(ws, { type: "pong" })
    } else if (parsed.type === "heartbeat") {
      const ts = await this.recordHeartbeat()
      safeSendJson(ws, { type: "heartbeat_ack", ts })
    } else if (parsed.type === "decline_call") {
      await this.recordHeartbeat()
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
      await sendOpsAlert(
        "語音通話初始化失敗（無法建立 Gemini Live 連線），請檢查 API 金鑰與資料庫狀態",
        this.env,
        householdId
      )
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
      opsAlerted: false,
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
      if (!safeSendJson(geminiWs, setupPayload)) {
        void this.endCall(session, "gemini_setup_failed")
      }
    }

    if (geminiWs.readyState === 1) {
      sendSetup()
    } else {
      geminiWs.addEventListener("open", sendSetup)
    }

    geminiWs.addEventListener("message", (event) => {
      void this.handleGeminiMessage(session, event.data, maxDurationMs, greetingPrompt)
    })
    geminiWs.addEventListener("close", (event) => {
      void this.endCall(session, "gemini_closed", safeCloseCodeFromEvent(event))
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

  private async endCall(
    session: ActiveCallSession,
    reason: string,
    closeCode: number | null = null
  ): Promise<void> {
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

    // 連線失敗或設定未完成就中止時立刻發送營運告警，不計入已完成通話統計以免污染週摘要。
    if (reason === "gemini_error" || (!session.geminiReady && isGeminiFailureReason(reason))) {
      await this.alertGeminiFailureOnce(session, reason, closeCode)
    }
    if (!session.geminiReady) return

    try {
      await repo.recordVoiceCallStats(
        this.env.DB,
        session.householdId,
        todayDateStr(new Date(session.startedAt)),
        {
          answeredCalls: 1,
          durationSec,
          turns: session.turnCount
        }
      )
    } catch {
      safeLog({ type: "voice_call_stat_persist_failed", detail: String(session.householdId) })
    }

    // 避免瞬間連點覆寫的空通話重複洗版照護者私訊。
    if (reason === "replaced_by_new_call" && durationSec === 0 && session.turnCount === 0) return

    await this.notifyCaregivers(
      session.householdId,
      formatCallEndedCaregiverMessage(durationSec, session.turnCount, reason),
      "voice_call_summary_push_failed"
    )
  }
}

// 供管理員「狀態」指令查詢客廳平板待機連線數與最後心跳時間；未綁定 VOICE_CALL_ROOM 時安全回 null。
export const getHouseholdVoiceStatus = async (
  env: Env,
  householdId: number
): Promise<VoiceCallRoomStatus | null> => {
  if (!env.VOICE_CALL_ROOM) return null
  const id = env.VOICE_CALL_ROOM.idFromName(`household-${householdId}`)
  const stub = env.VOICE_CALL_ROOM.get(id)
  const response = await stub.fetch("https://voice-room.internal/internal/status")
  if (!response.ok) return null
  return parseVoiceCallRoomStatus(await response.json())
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
