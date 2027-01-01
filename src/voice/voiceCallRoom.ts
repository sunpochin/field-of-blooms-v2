// 檔案用途：Cloudflare Durable Object 語音通話房間，負責客廳平板待機 Hibernation WebSocket、心跳追蹤、遠端響鈴廣播、家人語音留言通知、通話回報與 Gemini Live 雙向音訊橋接。
// 所在層：src/voice；由 src/routes/voiceCall.ts 透過 VOICE_CALL_ROOM binding 調度，並於 src/index.ts 匯出類別。
// 主要關聯：src/voice/liveProtocol.ts、src/domain/familyMailbox.ts、src/gemini/prompt.ts、src/domain/chat.ts、src/domain/participationSummary.ts、src/ops/alert.ts 與 src/privacy/sensitiveFilter.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { loadHouseholdPersonaOptions } from "../domain/chat"
import { getCaregiverLineTargetIds, getCaregiverLineTargets } from "../domain/memberDelivery"
import { formatDurationZh } from "../domain/participationSummary"
import { extractAndSavePersonalMemories } from "../domain/personalMemory"
import { todayDateStr } from "../domain/time"
import { VOICE_CALL_FEEDBACK_QUICK_REPLIES } from "../domain/voiceCallFeedback"
import {
  buildVoiceCallSystemPrompt,
  type ChatTurn,
  type PromptPersonaOptions
} from "../gemini/prompt"
import { pushText as linePush } from "../line/client"
import type { LineQuickReplyItem } from "../line/types"
import { sendOpsAlert } from "../ops/alert"
import { safeLog } from "../privacy/logGuard"
import { detectElderDistressSignal } from "../privacy/sensitiveFilter"
import { hasFcmConfig, sendFcmIncomingCallPush } from "./fcmPush"
import {
  buildGeminiLiveAudioChunk,
  buildGeminiLiveClientGreeting,
  buildGeminiLiveSetupMessage,
  buildGeminiLiveUrl,
  decodeWsPayloadText,
  DEFAULT_GEMINI_LIVE_MODEL,
  DEFAULT_VOICE_CALL_IDLE_TIMEOUT_MS,
  DEFAULT_VOICE_CALL_MAX_DURATION_MS,
  DEFAULT_VOICE_CALL_SILENCE_TIMEOUT_MS,
  parseGeminiLiveServerMessage,
  resolveVoiceCallTurnSilenceMs
} from "./liveProtocol"
import {
  hasRequiredPipelineConfig,
  resolvePipelineConfig,
  resolveVoiceCallEngine
} from "./pipelineProtocol"
import { createPipelineProviderClient, type PipelineProviderClient } from "./pipelineProviders"
import { PipelineCallSession, type PipelineCallEndedSummary } from "./pipelineSession"

const DEFAULT_TTS_VOICE = "Leda"
// 限制單次連續握手最多重試 3 次，且單通累計上限 10 次，避免上游接受 setupComplete 後反覆閃斷造成無限重連迴圈。
const MAX_GEMINI_RECONNECT_ATTEMPTS = 3
const MAX_GEMINI_TOTAL_RECONNECTS = 10
const GEMINI_RECONNECT_HANDSHAKE_TIMEOUT_MS = 10_000
// 上游意外斷線與計畫性續接握手期間暫存麥克風音訊的上限（約 10 秒 100ms 音框），對齊 10 秒握手逾時避免舊句被靜默丟棄。
const MAX_RECONNECT_AUDIO_BUFFER_CHUNKS = 100
const MAX_RECONNECT_AUDIO_BUFFER_CHARS = 512_000
// 保留 90 秒讓長輩從其他房間慢慢走到客廳平板接聽，避免急著起身跌倒或來不及接起。
const PENDING_RING_TTL_MS = 90_000
const PENDING_RING_STORAGE_KEY = "pendingRing"
const LAST_HEARTBEAT_STORAGE_KEY = "lastHeartbeatAt"
// 家人語音留言保留 7 天未讀提示，避免平板斷線重連或長輩隔天看螢幕時錯過留言；實際 R2 音檔保留 90 天。
const PENDING_MAILBOX_VOICE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const PENDING_MAILBOX_VOICE_STORAGE_KEY = "pendingMailboxVoice"
const DEFAULT_MAILBOX_SENDER_LABEL = "家人"
// 僅放行親屬／角色稱謂放上常亮客廳平板，避免把 LINE ID、Email、電話或真實姓名暴露在公共空間螢幕。
const KINSHIP_LABEL_PATTERN =
  /^(?:[大小二三四五老表堂外內]?(?:兒子|女兒|孫子|孫女|孫輩|媳婦|女婿|哥哥|姐姐|姊姊|弟弟|妹妹|阿姨|叔叔|伯伯|姑姑|舅舅|爸爸|媽媽|阿公|阿嬤|老公|老婆|先生|太太|姪子|姪女|外甥|外甥女)|家人|親友|照護者|照顧者|看護)$/
const DEFAULT_CALL_GREETING =
  "請以小花田的身分用一句溫暖親切的台語或國語習慣問候開場，跟她打聲招呼並問一個具體輕鬆的小問題。"

export interface VoiceCallRoomStatus {
  standbyCount: number
  online: boolean
  inCall: boolean
  activeCallId: string | null
  lastHeartbeatAt: number | null
}

export interface MailboxVoicePayload {
  messageId: string
  audioUrl: string
  senderLabel?: string
  durationMs?: number
  sentAt?: number
}

export interface VoiceCallRoomDeps {
  createUpstreamSocket?: (url: string) => WebSocket
  createWebSocketPair?: () => { client: WebSocket; server: WebSocket }
  createWebSocketResponse?: (client: WebSocket) => Response
  now?: () => number
  pipelineClient?: PipelineProviderClient
}

interface PendingRing {
  callId: string
  householdId?: number
  reason: string
  greetingPrompt: string
  ringingAt: number
}

interface PendingMailboxVoice {
  householdId?: number
  messageId: string
  audioUrl: string
  senderLabel: string
  durationMs: number
  sentAt: number
}

interface ActiveCallSession {
  callId: string
  householdId: number
  subjectKey: string
  clientWs: WebSocket
  geminiWs: WebSocket
  pendingGeminiWs: WebSocket | null
  systemInstruction: string
  geminiReady: boolean
  geminiResumptionHandle: string | null
  geminiResumable: boolean
  reconnectingGemini: boolean
  reconnectAttempts: number
  totalReconnectAttempts: number
  reconnectAudioBuffer: string[]
  reconnectAudioBufferChars: number
  primarySocketClosed: boolean
  lastPrimaryCloseCode: number | null
  sawGoAway: boolean
  startedAt: number
  lastUserAudioAt: number | null
  ttfaSamplesMs: number[]
  waitingForFirstAudio: boolean
  userTranscriptBuf: string
  botTranscriptBuf: string
  callTurns: ChatTurn[]
  turnCount: number
  maxDurationMs: number
  silenceTimeoutMs: number
  turnSilenceMs: number
  maxTimer: ReturnType<typeof setTimeout>
  idleTimer: ReturnType<typeof setTimeout>
  silenceTimer: ReturnType<typeof setTimeout>
  reconnectTimeoutTimer: ReturnType<typeof setTimeout> | null
  cleanedUp: boolean
  distressAlerted: boolean
  distressAlertPromise: Promise<void> | null
  opsAlerted: boolean
}

const MAX_CALL_MEMORY_TURNS = 60

const appendBoundedCallTurn = (turns: ChatTurn[], role: "mom" | "bot", content: string): void => {
  turns.push({ role, content })
  if (turns.length > MAX_CALL_MEMORY_TURNS) {
    turns.splice(0, turns.length - MAX_CALL_MEMORY_TURNS)
  }
}

const resolveUrlSubjectKey = (url: URL): string | null => {
  const rawSpeaker = url.searchParams.get("speaker")
  const rawProfile = url.searchParams.get("profile")
  const hasSpeaker = rawSpeaker !== null && rawSpeaker.trim() !== ""
  const hasProfile = rawProfile !== null && rawProfile.trim() !== ""
  if (hasSpeaker && hasProfile) {
    const normSpeaker = repo.normalizeMemorySubjectKey(rawSpeaker)
    const normProfile = repo.normalizeMemorySubjectKey(rawProfile)
    if (!normSpeaker || !normProfile || normSpeaker !== normProfile) return null
    return normSpeaker
  }
  return repo.resolveMemorySubjectKey(hasSpeaker ? rawSpeaker : rawProfile)
}

// 整分時補上「鐘」字讓照護者 LINE 通知讀起來更自然（例如「20 分鐘」而非「20 分」）。
const formatDurationLabelZh = (durationMs: number): string => {
  const sec = Math.max(1, Math.round(durationMs / 1000))
  const label = formatDurationZh(sec)
  return label.endsWith("分") ? `${label}鐘` : label
}

const formatCallEndReason = (
  reason: string,
  maxDurationMs = DEFAULT_VOICE_CALL_MAX_DURATION_MS,
  silenceTimeoutMs = DEFAULT_VOICE_CALL_SILENCE_TIMEOUT_MS
): string => {
  if (reason === "client_hangup" || reason === "client_closed") return "已掛斷"
  if (reason === "max_duration_reached")
    return `已達單次最長 ${formatDurationLabelZh(maxDurationMs)}上限`
  if (reason === "silence_timeout")
    return `連續 ${formatDurationLabelZh(silenceTimeoutMs)}無人說話自動結束`
  if (reason === "idle_timeout") return "無語音互動自動結束"
  if (reason === "gemini_closed" || reason === "gemini_error") return "系統連線中斷"
  if (reason === "replaced_by_new_call") return "重新發起新通話"
  if (reason === "client_error") return "平板連線中斷"
  return "通話結束"
}

const isLineGroupOrRoomId = (targetId: string): boolean => /^[CR][0-9a-f]{32}$/i.test(targetId)

const formatCallEndedCaregiverMessage = (
  durationSec: number,
  turnCount: number,
  reason: string,
  maxDurationMs = DEFAULT_VOICE_CALL_MAX_DURATION_MS,
  silenceTimeoutMs = DEFAULT_VOICE_CALL_SILENCE_TIMEOUT_MS
): string =>
  [
    "📞 小花田語音通話已結束",
    `通話時長：${formatDurationZh(durationSec)}`,
    `對話輪數：${turnCount} 輪`,
    `結束方式：${formatCallEndReason(reason, maxDurationMs, silenceTimeoutMs)}`
  ].join("\n")

const isGeminiFailureReason = (reason: string): boolean =>
  reason === "gemini_error" ||
  reason === "gemini_closed" ||
  reason === "gemini_setup_failed" ||
  reason === "max_duration_reached" ||
  reason === "silence_timeout" ||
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

// 僅允許 http/https 音檔網址，避免異常資料把 javascript:/data: URL 推到客廳平板播放。
const isSafeHttpUrl = (raw: unknown): raw is string => {
  if (typeof raw !== "string") return false
  const trimmed = raw.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === "https:" || parsed.protocol === "http:"
  } catch {
    return false
  }
}

export const sanitizeMailboxSenderLabel = (raw?: string): string => {
  if (!raw) return DEFAULT_MAILBOX_SENDER_LABEL
  const cleaned = raw.replace(/\s+/g, "").trim()
  return KINSHIP_LABEL_PATTERN.test(cleaned) ? cleaned : DEFAULT_MAILBOX_SENDER_LABEL
}

const getAttachedHouseholdId = (ws: WebSocket): number | null => {
  const raw: unknown = ws.deserializeAttachment?.()
  if (!isRecord(raw)) return null
  const value = raw.householdId
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : null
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
  private readonly pipelineClientOverride?: PipelineProviderClient

  private pendingRing: PendingRing | null = null
  private pendingRingVersion = 0
  private lastHeartbeatAt: number | null = null
  private lastHeartbeatVersion = 0
  private pendingMailboxVoice: PendingMailboxVoice | null = null
  private pendingMailboxVersion = 0
  private activeSession: ActiveCallSession | null = null
  private activePipelineSession: PipelineCallSession | null = null
  // 僅追蹤上一通管線的 D1 落盤 barrier（排除緊急推播），讓 /internal/status 立刻解除通話中仍能維持重連歷史順序。
  private lastPipelinePersistBarrier: Promise<void> | null = null
  // 追蹤上一通背景個人記憶抽取，讓短時間內立刻重撥的下一通可盡量讀到最新記憶，同時設有短逾時避免阻塞開通。
  private lastMemoryExtractBarrier: Promise<void> | null = null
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
    this.pipelineClientOverride = deps.pipelineClient

    // 讓待機心跳 ping/pong 在 Cloudflare 邊緣直接自動回覆，不喚醒休眠中的 Durable Object。
    if (typeof WebSocketRequestResponsePair !== "undefined") {
      this.ctx.setWebSocketAutoResponse?.(
        new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}')
      )
    }
  }

  private broadcastStandby(payload: unknown, householdId?: number): number {
    let delivered = 0
    for (const ws of this.ctx.getWebSockets("standby")) {
      if (householdId !== undefined) {
        const attached = getAttachedHouseholdId(ws)
        if (attached !== null && attached !== householdId) continue
      }
      if (safeSendJson(ws, payload)) delivered++
    }
    return delivered
  }

  private async savePendingMailboxVoice(voice: PendingMailboxVoice | null): Promise<void> {
    this.pendingMailboxVersion++
    this.pendingMailboxVoice = voice
    if (voice) {
      await this.ctx.storage.put(PENDING_MAILBOX_VOICE_STORAGE_KEY, voice)
    } else {
      await this.ctx.storage.delete(PENDING_MAILBOX_VOICE_STORAGE_KEY)
    }
  }

  private async loadFreshPendingMailboxVoice(): Promise<PendingMailboxVoice | null> {
    if (this.pendingMailboxVoice) {
      if (this.now() - this.pendingMailboxVoice.sentAt > PENDING_MAILBOX_VOICE_TTL_MS) {
        await this.savePendingMailboxVoice(null)
        return null
      }
      return this.pendingMailboxVoice
    }
    const versionBeforeRead = this.pendingMailboxVersion
    const voice =
      (await this.ctx.storage.get<PendingMailboxVoice>(PENDING_MAILBOX_VOICE_STORAGE_KEY)) ?? null
    // 若 await storage.get 期間有新的留言寫入或收起操作，不可用舊讀取覆蓋最新狀態。
    if (versionBeforeRead !== this.pendingMailboxVersion) {
      return this.pendingMailboxVoice
    }
    if (!voice) return null
    if (this.now() - voice.sentAt > PENDING_MAILBOX_VOICE_TTL_MS) {
      await this.savePendingMailboxVoice(null)
      return null
    }
    this.pendingMailboxVoice = voice
    return voice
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
    errorLogType: string,
    quickReply?: LineQuickReplyItem[]
  ): Promise<void> {
    try {
      const { targetIds, isGroupFallback } = await getCaregiverLineTargets(
        this.env.DB,
        this.env,
        householdId
      )
      if (targetIds.length === 0) return
      // 僅在 1 對 1 照護者私訊附加 Quick Reply；退回家庭群組或未接／告警通知一律維持純 3 參數呼叫。
      const results = await Promise.all(
        targetIds.map((id) =>
          quickReply && !isGroupFallback && !isLineGroupOrRoomId(id)
            ? linePush(id, text, this.env.LINE_CHANNEL_ACCESS_TOKEN, quickReply)
            : linePush(id, text, this.env.LINE_CHANNEL_ACCESS_TOKEN)
        )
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

      const standbyCount = this.ctx.getWebSockets("standby").filter((ws) => {
        const attached = getAttachedHouseholdId(ws)
        return attached === null || attached === householdId
      }).length
      const delivered = this.broadcastStandby(
        {
          type: "incoming_call",
          callId,
          reason,
          ringTimeoutMs: PENDING_RING_TTL_MS
        },
        householdId
      )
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

    if (request.method === "POST" && url.pathname === "/internal/decline") {
      let rawBody: unknown = null
      try {
        rawBody = await request.json()
      } catch {
        // 允許無 body 或最小參數，避免手機端拒接通知因格式問題回 500。
      }
      const rawHousehold = isRecord(rawBody) ? Reflect.get(rawBody, "householdId") : undefined
      const householdId = parsePositiveInt(
        typeof rawHousehold === "number" || typeof rawHousehold === "string"
          ? String(rawHousehold)
          : null,
        repo.DEFAULT_HOUSEHOLD_ID
      )
      const rawCallId = isRecord(rawBody) ? Reflect.get(rawBody, "callId") : undefined
      const requestedCallId = typeof rawCallId === "string" ? rawCallId.trim() : ""

      const freshRing = await this.loadFreshPendingRing()
      const currentRing = this.pendingRing
      // 防止遲到或逾時清理 await 期間的 TOCTOU 競態誤關新一通來電；同時核對 householdId 避免跨戶誤停鈴。
      if (
        !freshRing ||
        !currentRing ||
        currentRing.callId !== freshRing.callId ||
        (requestedCallId && currentRing.callId !== requestedCallId) ||
        (currentRing.householdId !== undefined && currentRing.householdId !== householdId)
      ) {
        return jsonResponse({ ok: true, ignored: true, callId: requestedCallId })
      }
      const callId = currentRing.callId
      await this.savePendingRing(null)
      this.broadcastStandby({ type: "call_declined", callId }, householdId)
      return jsonResponse({ ok: true, callId })
    }

    if (request.method === "POST" && url.pathname === "/internal/mailbox-voice") {
      let rawBody: unknown
      try {
        rawBody = await request.json()
      } catch {
        return jsonResponse({ error: "invalid_json" }, 400)
      }
      if (!isRecord(rawBody) || !isSafeHttpUrl(rawBody.audioUrl)) {
        return jsonResponse({ error: "invalid_audio_url" }, 400)
      }

      let targetHouseholdId: number | undefined
      if (rawBody.householdId !== undefined) {
        if (
          typeof rawBody.householdId !== "number" ||
          !Number.isInteger(rawBody.householdId) ||
          rawBody.householdId < 1
        ) {
          return jsonResponse({ error: "invalid_household_id" }, 400)
        }
        targetHouseholdId = rawBody.householdId
        // 防禦性跨戶隔離：若房間內已存在其他 householdId 的待機平板，立即拒絕寫入與廣播。
        const hasMismatch = this.ctx.getWebSockets("standby").some((ws) => {
          const attached = getAttachedHouseholdId(ws)
          return attached !== null && attached !== targetHouseholdId
        })
        if (hasMismatch) {
          safeLog({ type: "voice_call_mailbox_household_mismatch", status: 403 })
          return jsonResponse({ error: "household_mismatch" }, 403)
        }
      }

      const rawMessageId = typeof rawBody.messageId === "string" ? rawBody.messageId.trim() : ""
      const messageId = rawMessageId || crypto.randomUUID()
      const audioUrl = rawBody.audioUrl.trim()
      const senderLabel = sanitizeMailboxSenderLabel(
        typeof rawBody.senderLabel === "string" ? rawBody.senderLabel : undefined
      )
      const durationMs =
        typeof rawBody.durationMs === "number" &&
        Number.isFinite(rawBody.durationMs) &&
        rawBody.durationMs > 0
          ? Math.round(rawBody.durationMs)
          : 0
      const sentAt =
        typeof rawBody.sentAt === "number" && Number.isFinite(rawBody.sentAt) && rawBody.sentAt > 0
          ? Math.round(rawBody.sentAt)
          : this.now()

      await this.savePendingMailboxVoice({
        householdId: targetHouseholdId,
        messageId,
        audioUrl,
        senderLabel,
        durationMs,
        sentAt
      })

      const delivered = this.broadcastStandby(
        {
          type: "mailbox_voice",
          messageId,
          audioUrl,
          senderLabel,
          durationMs,
          sentAt
        },
        targetHouseholdId
      )
      // 僅記錄推播成功台數，不記 R2 音檔 URL 或任何個資標籤。
      safeLog({ type: "voice_call_mailbox_voice_received", status: delivered })
      return jsonResponse({ delivered, messageId })
    }

    if (request.method === "GET" && url.pathname === "/internal/status") {
      const standbyCount = this.ctx.getWebSockets("standby").length
      const inCall = Boolean(this.activeSession || this.activePipelineSession)
      const lastHeartbeatAt = await this.loadLastHeartbeatAt()
      const status: VoiceCallRoomStatus = {
        standbyCount,
        online: standbyCount > 0 || inCall,
        inCall,
        activeCallId: this.activeSession?.callId ?? this.activePipelineSession?.callId ?? null,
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
      const subjectKey = resolveUrlSubjectKey(url)
      if (!subjectKey) {
        return new Response("Invalid speaker profile key", { status: 400 })
      }

      if (mode === "standby") {
        const { client, server } = this.createWebSocketPair()
        // 只有純待機長連線走 Hibernation API（0 記憶體駐留計費）；實際通話因連出 Gemini WS 本就釘住記憶體，改用一般 accept()。
        this.ctx.acceptWebSocket(server, ["standby"])
        server.serializeAttachment?.({ householdId, mode: "standby" })
        await this.recordHeartbeat()
        safeSendJson(server, { type: "ready", mode: "standby" })
        const [freshRing, freshMailbox] = await Promise.all([
          this.loadFreshPendingRing(),
          this.loadFreshPendingMailboxVoice()
        ])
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
        if (
          freshMailbox &&
          (freshMailbox.householdId === undefined || freshMailbox.householdId === householdId)
        ) {
          safeSendJson(server, {
            type: "mailbox_voice",
            messageId: freshMailbox.messageId,
            audioUrl: freshMailbox.audioUrl,
            senderLabel: freshMailbox.senderLabel,
            durationMs: freshMailbox.durationMs,
            sentAt: freshMailbox.sentAt
          })
        }
        return this.createWebSocketResponse(client)
      }

      // 預設維持 "live"；僅在 VOICE_CALL_ENGINE="pipeline" 時改走低延遲串流 STT → LLM → TTS。
      const engine = resolveVoiceCallEngine(this.env.VOICE_CALL_ENGINE)
      const pipelineConfig = engine === "pipeline" ? resolvePipelineConfig(this.env) : null
      if (engine === "pipeline" && pipelineConfig && !this.pipelineClientOverride) {
        const check = hasRequiredPipelineConfig(this.env, pipelineConfig)
        if (!check.ok) {
          safeLog({
            type: "voice_call_missing_pipeline_config",
            detail: `household=${householdId},missing=${check.missing.join("|")}`
          })
          await sendOpsAlert(
            `語音通話管線無法啟動：缺少 ${check.missing.join(", ")}`,
            this.env,
            householdId
          )
          return jsonResponse(
            { error: "Voice pipeline provider keys are not configured", missing: check.missing },
            503
          )
        }
      } else if (engine === "live" && !this.env.GEMINI_API_KEY) {
        safeLog({ type: "voice_call_missing_gemini_key", detail: String(householdId) })
        await sendOpsAlert("語音通話無法啟動：未設定 GEMINI_API_KEY", this.env, householdId)
        return jsonResponse({ error: "GEMINI_API_KEY is not configured" }, 503)
      }

      // 在任何 await 之前同步搶佔新世代編號，讓同時進來的重複連點請求在查完 D1 後自動退出。
      const generation = ++this.activeCallGeneration
      if (this.activeSession) {
        await this.endCall(this.activeSession, "replaced_by_new_call")
      }
      if (this.activePipelineSession) {
        await this.activePipelineSession.end("replaced_by_new_call")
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
      if (engine === "pipeline" && pipelineConfig) {
        await this.startPipelineCallBridge(
          server,
          householdId,
          subjectKey,
          callId,
          greetingPrompt,
          generation,
          pipelineConfig
        )
      } else {
        await this.startLiveCallBridge(
          server,
          householdId,
          subjectKey,
          callId,
          greetingPrompt,
          generation
        )
      }
      return this.createWebSocketResponse(client)
    }

    return new Response("Not found", { status: 404 })
  }

  // Hibernation 訊息處理（僅供 standby 待機連線使用）
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const text = await decodeWsPayloadText(message)
    if (!text) return
    let parsedRaw: unknown
    try {
      parsedRaw = JSON.parse(text)
    } catch {
      return
    }
    if (!isRecord(parsedRaw)) return
    const type = typeof parsedRaw.type === "string" ? parsedRaw.type : ""
    const callIdField = typeof parsedRaw.callId === "string" ? parsedRaw.callId : undefined
    const messageIdField = typeof parsedRaw.messageId === "string" ? parsedRaw.messageId : undefined
    if (type === "ping") {
      await this.recordHeartbeat()
      safeSendJson(ws, { type: "pong" })
    } else if (type === "heartbeat") {
      const ts = await this.recordHeartbeat()
      safeSendJson(ws, { type: "heartbeat_ack", ts })
    } else if (type === "decline_call") {
      await this.recordHeartbeat()
      const freshRing = await this.loadFreshPendingRing()
      if (callIdField && freshRing && callIdField !== freshRing.callId) {
        return
      }
      const callId = callIdField ?? freshRing?.callId ?? ""
      await this.savePendingRing(null)
      this.broadcastStandby({ type: "call_declined", callId })
    } else if (type === "mailbox_voice_dismiss") {
      await this.recordHeartbeat()
      const freshMailbox = await this.loadFreshPendingMailboxVoice()
      const senderHouseholdId = getAttachedHouseholdId(ws)
      if (
        freshMailbox?.householdId !== undefined &&
        senderHouseholdId !== null &&
        freshMailbox.householdId !== senderHouseholdId
      ) {
        return
      }
      // 延遲送達的舊留言收起訊號不可清掉後來新抵達的未讀留言。
      if (messageIdField && freshMailbox && messageIdField !== freshMailbox.messageId) {
        return
      }
      const messageId = messageIdField ?? freshMailbox?.messageId ?? ""
      await this.savePendingMailboxVoice(null)
      this.broadcastStandby(
        { type: "mailbox_voice_dismissed", messageId },
        senderHouseholdId ?? freshMailbox?.householdId
      )
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    safeCloseWs(ws, code, reason)
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    safeCloseWs(ws, 1011, "standby_error")
  }

  private async waitRecentMemoryBarrier(): Promise<void> {
    const barrier = this.lastMemoryExtractBarrier
    if (!barrier) return
    let timer: ReturnType<typeof setTimeout> | null = null
    await Promise.race([
      barrier,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 2_000)
      })
    ])
    if (timer !== null) clearTimeout(timer)
  }

  // 非預設對象（subjectKey !== "elder"）只載入該對象專屬個人記憶與家庭避開主題，
  // 不帶入主要長輩的 family_facts、chat_turns 與看護稱呼，確保同戶不同通話者零跨人記憶混雜。
  private async loadVoicePromptContext(
    householdId: number,
    subjectKey: string
  ): Promise<{ history: ChatTurn[]; systemInstruction: string }> {
    if (subjectKey !== repo.DEFAULT_MEMORY_SUBJECT_KEY) {
      const [householdOptions, personalMemories] = await Promise.all([
        loadHouseholdPersonaOptions(this.env, this.env.DB, householdId),
        repo.getPersonalMemories(this.env.DB, householdId, subjectKey)
      ])
      const isolatedPersona: PromptPersonaOptions = {
        hasCaregiver: false,
        avoidTopics: householdOptions.avoidTopics
      }
      return {
        history: [],
        systemInstruction: buildVoiceCallSystemPrompt(null, [], isolatedPersona, personalMemories)
      }
    }

    const [personaOptions, familyFacts, recentRows, personalMemories] = await Promise.all([
      loadHouseholdPersonaOptions(this.env, this.env.DB, householdId),
      repo.getHouseholdFamilyFacts(this.env.DB, householdId),
      repo.getRecentChatTurns(this.env.DB, householdId),
      repo.getPersonalMemories(this.env.DB, householdId, subjectKey)
    ])
    const history: ChatTurn[] = recentRows.map((r) => ({ role: r.role, content: r.content }))
    return {
      history,
      systemInstruction: buildVoiceCallSystemPrompt(
        familyFacts,
        history,
        personaOptions,
        personalMemories
      )
    }
  }

  // 刻意不於 endCall / finalizePipelineCall 中 await 整段 Gemini 請求（最長 15s），
  // 否則切裝置或重撥覆寫舊通話時會卡住新 WebSocket 升級；改由 waitUntil 保活並交由新通話開頭的 2 秒 barrier 限時等待。
  private schedulePostCallMemoryExtraction(
    householdId: number,
    subjectKey: string,
    callTurns: readonly ChatTurn[]
  ): void {
    if (callTurns.length === 0) return
    const snapshot = [...callTurns]
    const task = extractAndSavePersonalMemories({
      env: this.env,
      db: this.env.DB,
      householdId,
      subjectKey,
      turns: snapshot
    }).then(() => undefined)
    const tracked = task.finally(() => {
      if (this.lastMemoryExtractBarrier === tracked) {
        this.lastMemoryExtractBarrier = null
      }
    })
    this.lastMemoryExtractBarrier = tracked
    this.ctx.waitUntil?.(tracked)
  }

  private async startLiveCallBridge(
    clientWs: WebSocket,
    householdId: number,
    subjectKey: string,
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
      await this.waitRecentMemoryBarrier()
      if (clientClosedEarly || generation !== this.activeCallGeneration) {
        safeCloseWs(clientWs, 1000, "superseded_by_new_call")
        return
      }
      const promptCtx = await this.loadVoicePromptContext(householdId, subjectKey)
      if (clientClosedEarly || generation !== this.activeCallGeneration) {
        safeCloseWs(clientWs, 1000, "superseded_by_new_call")
        return
      }
      systemInstruction = promptCtx.systemInstruction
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
    const silenceTimeoutMs = parsePositiveInt(
      this.env.VOICE_CALL_SILENCE_TIMEOUT_MS,
      DEFAULT_VOICE_CALL_SILENCE_TIMEOUT_MS
    )
    const turnSilenceMs = resolveVoiceCallTurnSilenceMs(this.env.VOICE_CALL_TURN_SILENCE_MS)

    const session: ActiveCallSession = {
      callId,
      householdId,
      subjectKey,
      clientWs,
      geminiWs,
      pendingGeminiWs: null,
      systemInstruction,
      geminiReady: false,
      geminiResumptionHandle: null,
      geminiResumable: false,
      reconnectingGemini: false,
      reconnectAttempts: 0,
      totalReconnectAttempts: 0,
      reconnectAudioBuffer: [],
      reconnectAudioBufferChars: 0,
      primarySocketClosed: false,
      lastPrimaryCloseCode: null,
      sawGoAway: false,
      startedAt: this.now(),
      lastUserAudioAt: null,
      ttfaSamplesMs: [],
      waitingForFirstAudio: false,
      userTranscriptBuf: "",
      botTranscriptBuf: "",
      callTurns: [],
      turnCount: 0,
      cleanedUp: false,
      distressAlerted: false,
      distressAlertPromise: null,
      opsAlerted: false,
      maxDurationMs,
      silenceTimeoutMs,
      turnSilenceMs,
      maxTimer: setTimeout(() => {
        void this.endCall(session, "max_duration_reached")
      }, maxDurationMs),
      idleTimer: setTimeout(() => {
        void this.endCall(session, "idle_timeout")
      }, DEFAULT_VOICE_CALL_IDLE_TIMEOUT_MS),
      silenceTimer: setTimeout(() => {
        void this.endCall(session, "silence_timeout")
      }, silenceTimeoutMs),
      reconnectTimeoutTimer: null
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
        systemInstruction,
        turnSilenceMs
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

    this.attachPrimaryGeminiListeners(session, geminiWs, maxDurationMs, greetingPrompt)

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

  private resetSilenceTimer(session: ActiveCallSession): void {
    if (session.cleanedUp) return
    clearTimeout(session.silenceTimer)
    session.silenceTimer = setTimeout(() => {
      void this.endCall(session, "silence_timeout")
    }, session.silenceTimeoutMs)
  }

  private attachPrimaryGeminiListeners(
    session: ActiveCallSession,
    ws: WebSocket,
    maxDurationMs: number,
    greetingPrompt: string
  ): void {
    ws.addEventListener("message", (event) => {
      // 只處理目前主連線的訊息，避免 make-before-break 切換後被舊連線關閉或殘餘訊號干擾。
      if (session.cleanedUp || ws !== session.geminiWs) return
      void this.handleGeminiMessage(session, ws, event.data, maxDurationMs, greetingPrompt)
    })
    ws.addEventListener("close", (event) => {
      if (session.cleanedUp || ws !== session.geminiWs) return
      this.handlePrimaryGeminiClose(
        session,
        safeCloseCodeFromEvent(event),
        false,
        maxDurationMs,
        greetingPrompt
      )
    })
    ws.addEventListener("error", () => {
      if (session.cleanedUp || ws !== session.geminiWs) return
      this.handlePrimaryGeminiClose(session, null, true, maxDurationMs, greetingPrompt)
    })
  }

  private handlePrimaryGeminiClose(
    session: ActiveCallSession,
    closeCode: number | null,
    isError: boolean,
    maxDurationMs: number,
    greetingPrompt: string
  ): void {
    if (session.cleanedUp) return
    if (closeCode !== null) session.lastPrimaryCloseCode = closeCode

    // 1008 多為金鑰或設定錯誤，直接結束並告警，避免無效重連。
    if (closeCode === 1008) {
      void this.endCall(session, "gemini_closed", 1008)
      return
    }

    const canResume =
      session.geminiReady &&
      session.geminiResumptionHandle !== null &&
      (session.sawGoAway || isError || closeCode !== 1000)

    if (canResume) {
      session.primarySocketClosed = true
      if (session.reconnectingGemini) return
      if (this.attemptGeminiReconnect(session, maxDurationMs, greetingPrompt, "primary_closed")) {
        return
      }
    }

    if (session.primarySocketClosed && !isError && session.reconnectingGemini) return
    // 若先前已收到 goAway 卻以 1000 正常關閉（且重連耗盡或不可續接），不可傳入 1000 以免 endCall 靜默吞掉 ops alert。
    const effectiveCloseCode =
      !isError && closeCode === 1000 && session.sawGoAway ? null : closeCode
    void this.endCall(session, isError ? "gemini_error" : "gemini_closed", effectiveCloseCode)
  }

  private attemptGeminiReconnect(
    session: ActiveCallSession,
    maxDurationMs: number,
    greetingPrompt: string,
    trigger: string
  ): boolean {
    // 計畫性重連（go_away / go_away_deferred）時原連線仍活著；若當下不可續接卻拿舊 handle 切換，
    // 會截斷回覆並遺失對話脈絡，必須延後到重新恢復 resumable 才重連。
    const isPlannedReconnect = trigger === "go_away" || trigger === "go_away_deferred"
    if (
      session.cleanedUp ||
      session.reconnectingGemini ||
      !session.geminiResumptionHandle ||
      (isPlannedReconnect && !session.geminiResumable) ||
      !this.env.GEMINI_API_KEY
    ) {
      return false
    }
    if (
      session.reconnectAttempts >= MAX_GEMINI_RECONNECT_ATTEMPTS ||
      session.totalReconnectAttempts >= MAX_GEMINI_TOTAL_RECONNECTS
    ) {
      return false
    }

    session.reconnectAttempts++
    session.totalReconnectAttempts++
    session.reconnectingGemini = true
    const handle = session.geminiResumptionHandle
    // 尚未收到 setupComplete 晉升為主連線前，先將新連線的續接狀態暫存於區域變數，避免握手失敗時覆蓋仍存活的舊連線狀態。
    let hasPendingResumptionUpdate = false
    let pendingResumable = false
    let pendingResumptionHandle: string | null = null

    let nextWs: WebSocket
    try {
      nextWs = this.createUpstreamSocket(buildGeminiLiveUrl(this.env.GEMINI_API_KEY))
    } catch {
      session.reconnectingGemini = false
      safeLog({ type: "voice_call_gemini_reconnect_failed", detail: "socket_create_error" })
      return false
    }

    session.pendingGeminiWs = nextWs
    // 僅記錄重連次數與原因，絕不把 resumption handle 寫進 log 或送往平板端。
    safeLog({
      type: "voice_call_gemini_reconnect_start",
      status: session.reconnectAttempts,
      detail: trigger
    })

    const clearReconnectTimer = () => {
      if (session.reconnectTimeoutTimer !== null) {
        clearTimeout(session.reconnectTimeoutTimer)
        session.reconnectTimeoutTimer = null
      }
    }

    const flushReconnectAudioBuffer = (targetWs: WebSocket, logType: string) => {
      if (session.reconnectAudioBuffer.length === 0 || targetWs.readyState !== 1) return
      const pendingChunks = session.reconnectAudioBuffer
      session.reconnectAudioBuffer = []
      session.reconnectAudioBufferChars = 0
      let flushed = 0
      for (const chunk of pendingChunks) {
        if (safeSendJson(targetWs, buildGeminiLiveAudioChunk(chunk))) flushed++
      }
      if (flushed > 0) {
        session.waitingForFirstAudio = true
        safeLog({ type: logType, status: flushed })
      }
    }

    const failReconnect = (failReason: string, closeCode: number | null = null) => {
      if (session.cleanedUp || session.pendingGeminiWs !== nextWs) return
      clearReconnectTimer()
      session.pendingGeminiWs = null
      session.reconnectingGemini = false
      safeCloseWs(nextWs, 1000, "reconnect_failed")
      safeLog({
        type: "voice_call_gemini_reconnect_failed",
        status: closeCode ?? undefined,
        detail: failReason
      })
      if (session.primarySocketClosed) {
        if (
          closeCode !== 1008 &&
          session.geminiResumptionHandle &&
          this.attemptGeminiReconnect(session, maxDurationMs, greetingPrompt, "retry_after_fail")
        ) {
          return
        }
        // 原連線若因 goAway 正常關閉（1000），不可蓋掉續接失敗的事實；改保留非 1000 錯誤碼或傳 null 以觸發告警。
        const terminalCode =
          closeCode !== null && closeCode !== 1000
            ? closeCode
            : session.lastPrimaryCloseCode !== null && session.lastPrimaryCloseCode !== 1000
              ? session.lastPrimaryCloseCode
              : null
        void this.endCall(session, "gemini_closed", terminalCode)
        return
      }
      // 計畫性重連失敗且原連線仍活著時，把暫存音訊退回原連線送出，避免握手期間說話遺失。
      flushReconnectAudioBuffer(session.geminiWs, "voice_call_gemini_buffer_restored")
    }

    session.reconnectTimeoutTimer = setTimeout(() => {
      failReconnect("handshake_timeout")
    }, GEMINI_RECONNECT_HANDSHAKE_TIMEOUT_MS)

    const sendResumeSetup = () => {
      if (session.cleanedUp || session.pendingGeminiWs !== nextWs) return
      const payload = buildGeminiLiveSetupMessage({
        model: this.env.GEMINI_LIVE_MODEL?.trim() || DEFAULT_GEMINI_LIVE_MODEL,
        voiceName: this.env.GEMINI_TTS_VOICE?.trim() || DEFAULT_TTS_VOICE,
        systemInstruction: session.systemInstruction,
        resumptionHandle: handle,
        turnSilenceMs: session.turnSilenceMs
      })
      if (!safeSendJson(nextWs, payload)) {
        failReconnect("setup_send_failed")
      }
    }

    if (nextWs.readyState === 1) {
      sendResumeSetup()
    } else {
      nextWs.addEventListener("open", sendResumeSetup)
    }

    nextWs.addEventListener("message", (event) => {
      if (session.cleanedUp || session.pendingGeminiWs !== nextWs) return
      void (async () => {
        const text = await decodeWsPayloadText(event.data)
        if (session.cleanedUp || session.pendingGeminiWs !== nextWs || !text) return
        const parsed = parseGeminiLiveServerMessage(text)
        if (parsed.kind === "invalid") return

        if (parsed.sessionResumptionUpdate) {
          hasPendingResumptionUpdate = true
          pendingResumable = parsed.sessionResumptionUpdate.resumable
          if (
            parsed.sessionResumptionUpdate.resumable &&
            parsed.sessionResumptionUpdate.newHandle
          ) {
            pendingResumptionHandle = parsed.sessionResumptionUpdate.newHandle
          }
        }

        if (!parsed.setupComplete) return

        // 新連線握手完成後才切換主連線並關閉舊連線（make-before-break），避免通話突然中斷。
        clearReconnectTimer()
        const oldWs = session.geminiWs
        const attemptNum = session.reconnectAttempts
        session.geminiWs = nextWs
        session.pendingGeminiWs = null
        session.reconnectingGemini = false
        session.primarySocketClosed = false
        session.lastPrimaryCloseCode = null
        session.reconnectAttempts = 0
        session.sawGoAway = false
        if (hasPendingResumptionUpdate) {
          session.geminiResumable = pendingResumable
          if (pendingResumable && pendingResumptionHandle) {
            session.geminiResumptionHandle = pendingResumptionHandle
          }
        }
        this.attachPrimaryGeminiListeners(session, nextWs, maxDurationMs, greetingPrompt)
        safeCloseWs(oldWs, 1000, "session_resumed")
        safeLog({ type: "voice_call_gemini_resumed", status: attemptNum })

        // 新連線就緒後依 FIFO 補送重連期間暫存的麥克風音訊，避免長輩講到一半的句子遺失。
        flushReconnectAudioBuffer(nextWs, "voice_call_gemini_buffer_flushed")

        if (
          parsed.audioChunks.length > 0 ||
          parsed.inputTranscript ||
          parsed.outputTranscript ||
          parsed.interrupted ||
          parsed.turnComplete ||
          parsed.hasGoAway
        ) {
          await this.handleGeminiMessage(session, nextWs, event.data, maxDurationMs, greetingPrompt)
        }
      })()
    })

    nextWs.addEventListener("close", (event) => {
      failReconnect("socket_closed", safeCloseCodeFromEvent(event))
    })
    nextWs.addEventListener("error", () => {
      failReconnect("socket_error")
    })

    return true
  }

  private async handleGeminiMessage(
    session: ActiveCallSession,
    sourceWs: WebSocket,
    rawData: unknown,
    maxDurationMs: number,
    greetingPrompt: string
  ): Promise<void> {
    if (session.cleanedUp || sourceWs !== session.geminiWs) return
    const text = await decodeWsPayloadText(rawData)
    if (session.cleanedUp || sourceWs !== session.geminiWs || !text) return
    const parsed = parseGeminiLiveServerMessage(text)
    if (parsed.kind === "invalid") return

    if (parsed.sessionResumptionUpdate) {
      session.geminiResumable = parsed.sessionResumptionUpdate.resumable
      if (parsed.sessionResumptionUpdate.resumable && parsed.sessionResumptionUpdate.newHandle) {
        session.geminiResumptionHandle = parsed.sessionResumptionUpdate.newHandle
      }
      // 若先收到 GoAway 時尚未有可用 handle 或當下不可續接，等恢復 resumable 且有 handle 後才啟動無縫續接。
      if (
        session.sawGoAway &&
        session.geminiResumable &&
        session.geminiResumptionHandle &&
        !session.reconnectingGemini
      ) {
        this.attemptGeminiReconnect(session, maxDurationMs, greetingPrompt, "go_away_deferred")
      }
    }

    if (parsed.hasGoAway) {
      session.sawGoAway = true
      safeLog({ type: "voice_call_gemini_go_away", detail: parsed.goAwayTimeLeft ?? "unknown" })
      if (
        session.geminiResumable &&
        session.geminiResumptionHandle &&
        !session.reconnectingGemini
      ) {
        this.attemptGeminiReconnect(session, maxDurationMs, greetingPrompt, "go_away")
      }
    }

    if (parsed.setupComplete && !session.geminiReady) {
      session.geminiReady = true
      // 連線就緒後再重置靜音計時，避免握手與載入提示詞耗掉長輩開口時間。
      this.resetSilenceTimer(session)
      safeSendJson(session.clientWs, {
        type: "call_connected",
        callId: session.callId,
        maxDurationSec: Math.round(maxDurationMs / 1000)
      })
      // 讓小花田在接聽後主動先開口招呼，避免長輩對著無聲畫面不知何時說話。
      safeSendJson(session.geminiWs, buildGeminiLiveClientGreeting(greetingPrompt))
    }

    const hasUserSpeech = Boolean(
      parsed.inputTranscript && parsed.inputTranscript.trim().length > 0
    )
    const hasModelActivity = parsed.audioChunks.length > 0 || parsed.turnComplete
    // 僅在真實對話活動（語音轉錄、插話打斷、AI 說話或回合結束）時重置靜音計時，
    // 避免網頁／App 持續送出安靜背景音訊封包導致沒人講話卻永遠不掛斷。
    if (hasUserSpeech || parsed.interrupted || hasModelActivity) {
      this.resetSilenceTimer(session)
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
      if (!session.geminiReady) return
      // 計畫性 goAway 續接與意外斷線重連期間都須暫存麥克風音訊，避免續接舊 handle 後遺失握手期間的語音。
      if (
        session.reconnectingGemini ||
        session.primarySocketClosed ||
        session.geminiWs.readyState !== 1
      ) {
        if (session.reconnectingGemini && parsed.data.length <= MAX_RECONNECT_AUDIO_BUFFER_CHARS) {
          session.reconnectAudioBuffer.push(parsed.data)
          session.reconnectAudioBufferChars += parsed.data.length
          while (
            session.reconnectAudioBuffer.length > MAX_RECONNECT_AUDIO_BUFFER_CHUNKS ||
            session.reconnectAudioBufferChars > MAX_RECONNECT_AUDIO_BUFFER_CHARS
          ) {
            const dropped = session.reconnectAudioBuffer.shift()
            if (dropped) session.reconnectAudioBufferChars -= dropped.length
          }
          session.lastUserAudioAt = this.now()
        }
        return
      }
      session.lastUserAudioAt = this.now()
      session.waitingForFirstAudio = true
      safeSendJson(session.geminiWs, buildGeminiLiveAudioChunk(parsed.data))
    }
  }

  private async startPipelineCallBridge(
    clientWs: WebSocket,
    householdId: number,
    subjectKey: string,
    callId: string,
    greetingPrompt: string,
    generation: number,
    pipelineConfig: ReturnType<typeof resolvePipelineConfig>
  ): Promise<void> {
    let clientClosedEarly = false
    clientWs.addEventListener("close", () => {
      clientClosedEarly = true
    })

    let systemInstruction: string
    let history: ChatTurn[]
    try {
      // 若前一通正在背景完成 D1 落盤或記憶抽取，先在有限期限內等待其寫完，避免重連漏看上一句回覆或最新記憶。
      const barrier = this.lastPipelinePersistBarrier
      if (barrier) {
        let timer: ReturnType<typeof setTimeout> | null = null
        await Promise.race([
          barrier,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 3_000)
          })
        ])
        if (timer !== null) clearTimeout(timer)
        if (clientClosedEarly || generation !== this.activeCallGeneration) {
          safeCloseWs(clientWs, 1000, "superseded_by_new_call")
          return
        }
      }
      await this.waitRecentMemoryBarrier()
      if (clientClosedEarly || generation !== this.activeCallGeneration) {
        safeCloseWs(clientWs, 1000, "superseded_by_new_call")
        return
      }
      const promptCtx = await this.loadVoicePromptContext(householdId, subjectKey)
      if (clientClosedEarly || generation !== this.activeCallGeneration) {
        safeCloseWs(clientWs, 1000, "superseded_by_new_call")
        return
      }
      history = promptCtx.history
      systemInstruction = promptCtx.systemInstruction
    } catch {
      safeLog({ type: "voice_call_pipeline_init_failed" })
      safeSendJson(clientWs, { type: "call_ended", reason: "init_failed" })
      safeCloseWs(clientWs, 1011, "init_failed")
      await sendOpsAlert(
        "語音通話管線初始化失敗（讀取家庭資料失敗），請檢查資料庫狀態",
        this.env,
        householdId
      )
      return
    }

    const maxDurationMs = parsePositiveInt(
      this.env.VOICE_CALL_MAX_DURATION_MS,
      DEFAULT_VOICE_CALL_MAX_DURATION_MS
    )
    const silenceTimeoutMs = parsePositiveInt(
      this.env.VOICE_CALL_SILENCE_TIMEOUT_MS,
      DEFAULT_VOICE_CALL_SILENCE_TIMEOUT_MS
    )
    const turnSilenceMs = resolveVoiceCallTurnSilenceMs(this.env.VOICE_CALL_TURN_SILENCE_MS)
    const providers =
      this.pipelineClientOverride ?? createPipelineProviderClient(this.env, pipelineConfig)

    let session: PipelineCallSession | undefined
    const alertedStages = new Set<"stt" | "llm" | "tts">()
    const callTurns: ChatTurn[] = []
    let pipelineDistressDetected = false
    session = new PipelineCallSession({
      callId,
      householdId,
      clientWs,
      systemInstruction,
      initialHistory: history,
      greetingPrompt,
      config: pipelineConfig,
      providers,
      maxDurationMs,
      idleTimeoutMs: DEFAULT_VOICE_CALL_IDLE_TIMEOUT_MS,
      silenceTimeoutMs,
      silenceMs: turnSilenceMs,
      now: this.now,
      persistTurn: async (role, content) => {
        appendBoundedCallTurn(callTurns, role, content)
        // 非預設通話對象不寫入家庭共用的 chat_turns，避免其他成員的通話紀錄污染主要長輩的 LINE／電話短期脈絡。
        if (subjectKey === repo.DEFAULT_MEMORY_SUBJECT_KEY) {
          await repo.addChatTurn(this.env.DB, role, content, householdId)
        }
      },
      onDistressSignal: (signal) => {
        pipelineDistressDetected = true
        return this.pushDistressAlert(householdId, signal)
      },
      onCleanupStart: () => {
        const persistWait = session ? session.waitForPersistence() : Promise.resolve()
        const prev = this.lastPipelinePersistBarrier
        const combined = prev
          ? Promise.allSettled([prev, persistWait]).then(() => undefined)
          : persistWait
        const tracked = combined.finally(() => {
          if (this.lastPipelinePersistBarrier === tracked) {
            this.lastPipelinePersistBarrier = null
          }
        })
        this.lastPipelinePersistBarrier = tracked
        if (this.activePipelineSession === session) this.activePipelineSession = null
      },
      onFailure: (stage) => {
        if (alertedStages.has(stage)) return
        alertedStages.add(stage)
        void sendOpsAlert(
          `語音通話管線 ${stage.toUpperCase()} 失敗（callId=${callId}），請檢查供應商金鑰或額度`,
          this.env,
          householdId
        )
      },
      onCallEnded: async (summary) => {
        if (this.activePipelineSession === session) this.activePipelineSession = null
        await this.finalizePipelineCall(summary, maxDurationMs, silenceTimeoutMs, {
          subjectKey,
          callTurns,
          distressAlerted: pipelineDistressDetected
        })
      }
    })
    this.activePipelineSession = session
    session.start()
  }

  private async pushDistressAlert(householdId: number, signal: string): Promise<boolean> {
    const targets = await getCaregiverLineTargetIds(this.env.DB, this.env, householdId)
    const results = await Promise.all(
      targets.map((id) =>
        linePush(
          id,
          `⚠️ 小花田在即時語音通話中聽到長輩提到「${signal}」，請立刻打電話或請人關心長輩狀況！`,
          this.env.LINE_CHANNEL_ACCESS_TOKEN
        )
      )
    )
    return results.some(Boolean)
  }

  private async finalizePipelineCall(
    summary: PipelineCallEndedSummary,
    maxDurationMs = DEFAULT_VOICE_CALL_MAX_DURATION_MS,
    silenceTimeoutMs = DEFAULT_VOICE_CALL_SILENCE_TIMEOUT_MS,
    memoryCtx?: {
      subjectKey: string
      callTurns: readonly ChatTurn[]
      distressAlerted: boolean
    }
  ): Promise<void> {
    try {
      await repo.recordVoiceCallStats(
        this.env.DB,
        summary.householdId,
        todayDateStr(new Date(summary.startedAt)),
        {
          answeredCalls: 1,
          durationSec: summary.durationSec,
          turns: summary.turnCount
        }
      )
    } catch {
      safeLog({ type: "voice_call_stat_persist_failed", detail: String(summary.householdId) })
    }

    if (
      summary.reason === "replaced_by_new_call" &&
      summary.durationSec === 0 &&
      summary.turnCount === 0
    ) {
      return
    }

    await this.notifyCaregivers(
      summary.householdId,
      formatCallEndedCaregiverMessage(
        summary.durationSec,
        summary.turnCount,
        summary.reason,
        maxDurationMs,
        silenceTimeoutMs
      ),
      "voice_call_summary_push_failed",
      VOICE_CALL_FEEDBACK_QUICK_REPLIES
    )

    if (memoryCtx && !memoryCtx.distressAlerted && memoryCtx.callTurns.length > 0) {
      this.schedulePostCallMemoryExtraction(
        summary.householdId,
        memoryCtx.subjectKey,
        memoryCtx.callTurns
      )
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
        if (await this.pushDistressAlert(session.householdId, signal)) {
          session.distressAlerted = true
        }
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
    if (userText) appendBoundedCallTurn(session.callTurns, "mom", userText)
    if (botText) appendBoundedCallTurn(session.callTurns, "bot", botText)
    // 非預設通話對象的逐字稿只留供該對象個人記憶萃取，不寫入家庭共用的 chat_turns。
    if (session.subjectKey !== repo.DEFAULT_MEMORY_SUBJECT_KEY) return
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
    session.reconnectAudioBuffer = []
    session.reconnectAudioBufferChars = 0
    clearTimeout(session.maxTimer)
    clearTimeout(session.idleTimer)
    clearTimeout(session.silenceTimer)
    if (session.reconnectTimeoutTimer !== null) {
      clearTimeout(session.reconnectTimeoutTimer)
      session.reconnectTimeoutTimer = null
    }
    if (this.activeSession === session) this.activeSession = null

    // 先關閉出站 Gemini WebSocket（含續接中的備援連線）與通知平板，避免慢速外部 I/O 拖住連線或延長計費。
    safeSendJson(session.clientWs, { type: "call_ended", reason })
    safeCloseWs(session.clientWs, 1000, reason)
    if (session.pendingGeminiWs) {
      safeCloseWs(session.pendingGeminiWs, 1000, reason)
      session.pendingGeminiWs = null
    }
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

    // 連線失敗、設定未完成或通話中途 Gemini 非正常關閉（closeCode !== 1000）皆須立即告警，避免無聲斷線；
    // 未完成連線設定者不計入已完成通話統計以免污染週摘要。
    if (
      reason === "gemini_error" ||
      (!session.geminiReady && isGeminiFailureReason(reason)) ||
      (reason === "gemini_closed" && closeCode !== 1000)
    ) {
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
      formatCallEndedCaregiverMessage(
        durationSec,
        session.turnCount,
        reason,
        session.maxDurationMs,
        session.silenceTimeoutMs
      ),
      "voice_call_summary_push_failed",
      VOICE_CALL_FEEDBACK_QUICK_REPLIES
    )

    if (!session.distressAlerted && session.callTurns.length > 0) {
      this.schedulePostCallMemoryExtraction(
        session.householdId,
        session.subjectKey,
        session.callTurns
      )
    }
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

const FCM_DISPATCH_TIMEOUT_MS = 8_000

const withTimeout = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), timeoutMs)
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export interface TriggerVoiceRingResult {
  delivered: number
  wsDelivered: number
  fcmSent: number
  callId: string
}

// 供排程或 LINE admin 指令喚醒指定家庭的待機平板與已註冊 Android 手機響鈴；未綁定 VOICE_CALL_ROOM 時安全回 null。
export const triggerHouseholdVoiceRing = async (
  env: Env,
  householdId: number,
  payload: { reason: string; greetingPrompt?: string }
): Promise<TriggerVoiceRingResult | null> => {
  if (!env.VOICE_CALL_ROOM) return null
  const id = env.VOICE_CALL_ROOM.idFromName(`household-${householdId}`)
  const stub = env.VOICE_CALL_ROOM.get(id)
  const response = await stub.fetch("https://voice-room.internal/internal/ring", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ householdId, ...payload })
  })
  if (!response.ok) return null

  const data: unknown = await response.json()
  if (!isRecord(data) || typeof data.delivered !== "number" || typeof data.callId !== "string") {
    return null
  }
  const wsDelivered = data.delivered
  const callId = data.callId
  let fcmSent = 0

  // 以有界超時包住 FCM 與 D1 收尾：推播失敗或卡頓只記安全 log，絕不拖垮已送出的客廳平板響鈴、webhook 或 Queue。
  if (env.DB && hasFcmConfig(env)) {
    try {
      await withTimeout(
        (async () => {
          const devices = await repo.listPushDevicesByHousehold(env.DB, householdId, "android_fcm")
          const tokens = devices.map((d) => d.device_token)
          if (tokens.length === 0) return
          const fcmResult = await sendFcmIncomingCallPush(env, tokens, {
            callId,
            householdId,
            reason: payload.reason
          })
          fcmSent = fcmResult.sent

          // 失效清理與成功標記彼此隔離：單筆 D1 刪除失敗不可中斷成功裝置的時間戳更新。
          if (fcmResult.invalidTokens.length > 0) {
            await Promise.allSettled(
              fcmResult.invalidTokens.map((invalidToken) =>
                repo.deletePushDevice(env.DB, householdId, invalidToken)
              )
            )
          }
          if (fcmResult.sentTokens.length > 0) {
            await repo.markPushDevicePushed(env.DB, householdId, fcmResult.sentTokens)
          }
        })(),
        FCM_DISPATCH_TIMEOUT_MS
      )
    } catch {
      safeLog({ type: "fcm_ring_dispatch_failed", detail: String(householdId) })
    }
  }

  return {
    delivered: wsDelivered + fcmSent,
    wsDelivered,
    fcmSent,
    callId
  }
}

// 供家人語音信箱通知指定家庭的客廳平板播放 R2 語音；未綁定 VOICE_CALL_ROOM 或格式異常時安全回 null。
export const triggerHouseholdMailboxVoice = async (
  env: Env,
  householdId: number,
  payload: MailboxVoicePayload
): Promise<{ delivered: number; messageId: string } | null> => {
  if (!env.VOICE_CALL_ROOM || !Number.isInteger(householdId) || householdId < 1) return null
  const id = env.VOICE_CALL_ROOM.idFromName(`household-${householdId}`)
  const stub = env.VOICE_CALL_ROOM.get(id)
  const response = await stub.fetch("https://voice-room.internal/internal/mailbox-voice", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      householdId,
      messageId: payload.messageId,
      audioUrl: payload.audioUrl,
      senderLabel: sanitizeMailboxSenderLabel(payload.senderLabel),
      durationMs: payload.durationMs,
      sentAt: payload.sentAt
    })
  })
  if (!response.ok) return null
  const data: unknown = await response.json()
  if (!isRecord(data) || typeof data.delivered !== "number" || typeof data.messageId !== "string") {
    return null
  }
  return { delivered: data.delivered, messageId: data.messageId }
}
