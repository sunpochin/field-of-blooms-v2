// 檔案用途：管理單通低延遲非 Live 串流語音通話的回合狀態機、VAD 分段、應答提示音、全文字安全閘門、紅旗去重與無原文遙測。
// 所在層：src/voice；由 VoiceCallRoom Durable Object 在 VOICE_CALL_ENGINE="pipeline" 時調度，維持與 /call PWA 完全相同的 WebSocket 協定。
// 主要關聯：src/voice/pipelineProtocol.ts、src/voice/pipelineProviders.ts、src/voice/tts.ts 與 src/privacy/sensitiveFilter.ts。

import type { ChatTurn } from "../gemini/prompt"
import { safeLog } from "../privacy/logGuard"
import {
  containsBlockedWord,
  DEFAULT_MAX_REPLY_LENGTH,
  detectElderDistressSignal
} from "../privacy/sensitiveFilter"
import { DEFAULT_VOICE_CALL_SILENCE_TIMEOUT_MS } from "./liveProtocol"
import {
  computePcm16Rms,
  concatBytes,
  DEFAULT_PIPELINE_MAX_UTTERANCE_MS,
  DEFAULT_PIPELINE_MIN_UTTERANCE_BYTES,
  DEFAULT_PIPELINE_SPEECH_RMS_THRESHOLD,
  DEFAULT_PIPELINE_UTTERANCE_SILENCE_MS,
  generateAckTonePcm24k,
  percentileMs,
  PIPELINE_INPUT_SAMPLE_RATE,
  splitTextIntoClauses,
  type PipelineConfig
} from "./pipelineProtocol"
import type { PipelineProviderClient } from "./pipelineProviders"
import { base64ToBytes, bytesToBase64, stripForSpeech, wavFromPcm } from "./tts"

const SAFE_PIPELINE_FALLBACK_REPLY =
  "我在這邊陪您慢慢說，不急喔，剛才沒聽清楚的地方我們再聊一次就好。"
const MAX_HISTORY_TURNS = 12
const BYTES_PER_MS_16K_PCM16 = (PIPELINE_INPUT_SAMPLE_RATE * 2) / 1000
const MAX_UTTERANCE_BYTES = Math.round(DEFAULT_PIPELINE_MAX_UTTERANCE_MS * BYTES_PER_MS_16K_PCM16)
// 需連續兩個語音音框高於門檻才判定插話，防止單次雜訊或咳嗽誤切斷回覆播放。
const BARGE_IN_CONSECUTIVE_FRAMES = 2

interface OrderedTurnSlot {
  readonly id: number
  sttPending?: boolean
  momText?: string
  momDone: boolean
  momFlushed: boolean
  botText?: string
  botBlocked?: boolean
  botDone: boolean
}

export interface PipelineCallEndedSummary {
  callId: string
  householdId: number
  reason: string
  startedAt: number
  durationSec: number
  turnCount: number
  p50TtfaMs: number
  p95TtfaMs: number
  p50SttMs: number
  p50LlmTtftMs: number
  p50TtsTtfbMs: number
}

export interface PipelineClientSocket {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: "message", listener: (ev: { data?: unknown }) => void): void
  addEventListener(type: "close" | "error", listener: () => void): void
}

export interface PipelineCallSessionOptions {
  callId: string
  householdId: number
  clientWs: PipelineClientSocket
  systemInstruction: string
  initialHistory: ChatTurn[]
  greetingPrompt: string
  config: PipelineConfig
  providers: PipelineProviderClient
  maxDurationMs: number
  idleTimeoutMs: number
  silenceTimeoutMs?: number
  silenceMs?: number
  minUtteranceBytes?: number
  speechRmsThreshold?: number
  now?: () => number
  persistTurn: (role: "mom" | "bot", content: string) => Promise<void>
  onDistressSignal: (signal: string) => Promise<boolean>
  onCleanupStart?: () => void
  onFailure?: (stage: "stt" | "llm" | "tts") => void
  onCallEnded: (summary: PipelineCallEndedSummary) => Promise<void>
}

const safeSendJson = (ws: PipelineClientSocket, payload: unknown): boolean => {
  try {
    if (ws.readyState !== 1) return false
    ws.send(JSON.stringify(payload))
    return true
  } catch {
    return false
  }
}

const safeCloseWs = (ws: PipelineClientSocket, code = 1000, reason = "normal"): void => {
  try {
    if (ws.readyState === 0 || ws.readyState === 1) ws.close(code, reason)
  } catch {
    // 忽略重複關閉或已斷線的 socket 例外。
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export class PipelineCallSession {
  readonly callId: string
  readonly householdId: number

  private readonly now: () => number
  private readonly silenceMs: number
  private readonly silenceTimeoutMs: number
  private readonly minUtteranceBytes: number
  private readonly speechRmsThreshold: number
  private readonly ackToneB64: string
  private readonly startedAt: number
  private readonly history: ChatTurn[]

  private readonly ttfaSamplesMs: number[] = []
  private readonly sttSamplesMs: number[] = []
  private readonly llmTtftSamplesMs: number[] = []
  private readonly ttsTtfbSamplesMs: number[] = []

  private utteranceChunks: Uint8Array[] = []
  private utteranceBytes = 0
  // 獨立累計真正超過音量門檻的語音位元組數，排除 2s 斷句靜音尾音避免單次雜訊誤觸 STT。
  private utteranceSpeechBytes = 0
  private lastSpeechFrameAt: number | null = null
  private consecutiveSpeechFrames = 0
  private silenceTimer: ReturnType<typeof setTimeout> | null = null
  private maxTimer: ReturnType<typeof setTimeout>
  private idleTimer: ReturnType<typeof setTimeout>
  // 與單句斷句用 silenceTimer（預設 2s）區隔：連續無人說話（僅背景靜音音框保活 idleTimer）達上限即自動掛斷。
  private callSilenceTimer: ReturnType<typeof setTimeout>

  private latestUtteranceGen = 0
  private activeSttPromises = new Set<Promise<void>>()
  // 僅追蹤到 STT 完成並將逐字稿排入 D1 落盤佇列為止（排除 LINE 緊急推播），供重連 barrier 維持歷史順序。
  private activeTranscriptionPromises = new Set<Promise<void>>()
  private activeTurnId = 0
  private activeTurnAbort: AbortController | null = null
  private isSpeaking = false
  // 只要曾送出 TTS／保底音訊且尚未送過 interrupted，就在使用者持續插話時補送一次冪等的 interrupted，
  // 避免網路傳輸延遲造成伺服器端時間估計先過期而漏停平板播放。
  private hasUnflushedClientAudio = false
  private turnCount = 0
  private cleanedUp = false

  private distressAlerted = false
  private distressAlertPromise: Promise<void> | null = null
  private pendingPersistPromises = new Set<Promise<void>>()
  private activePersistChain: Promise<void> | null = null
  // 按捕獲順序排列的對話插槽，避免先發慢返的 STT 轉錄晚於後發回覆寫入歷史與 D1。
  private orderedSlots: OrderedTurnSlot[] = []

  constructor(private readonly opts: PipelineCallSessionOptions) {
    this.callId = opts.callId
    this.householdId = opts.householdId
    this.now = opts.now ?? (() => Date.now())
    this.silenceMs = opts.silenceMs ?? DEFAULT_PIPELINE_UTTERANCE_SILENCE_MS
    this.silenceTimeoutMs = opts.silenceTimeoutMs ?? DEFAULT_VOICE_CALL_SILENCE_TIMEOUT_MS
    this.minUtteranceBytes = opts.minUtteranceBytes ?? DEFAULT_PIPELINE_MIN_UTTERANCE_BYTES
    this.speechRmsThreshold = opts.speechRmsThreshold ?? DEFAULT_PIPELINE_SPEECH_RMS_THRESHOLD
    this.ackToneB64 = bytesToBase64(generateAckTonePcm24k())
    this.startedAt = this.now()
    this.history = opts.initialHistory.slice(-MAX_HISTORY_TURNS)

    this.maxTimer = setTimeout(() => {
      void this.end("max_duration_reached")
    }, opts.maxDurationMs)
    this.idleTimer = setTimeout(() => {
      void this.end("idle_timeout")
    }, opts.idleTimeoutMs)
    this.callSilenceTimer = setTimeout(() => {
      void this.end("silence_timeout")
    }, this.silenceTimeoutMs)
  }

  start(): void {
    if (this.cleanedUp) return
    safeSendJson(this.opts.clientWs, {
      type: "call_connected",
      callId: this.callId,
      maxDurationSec: Math.round(this.opts.maxDurationMs / 1000)
    })

    this.opts.clientWs.addEventListener("message", (event) => {
      this.resetIdleTimer()
      this.handleClientMessage(event.data)
    })
    this.opts.clientWs.addEventListener("close", () => {
      void this.end("client_closed")
    })
    this.opts.clientWs.addEventListener("error", () => {
      void this.end("client_error")
    })

    // 接聽後主動開場招呼（略過 STT），避免長輩面對無聲畫面不知何時開口。
    const greetingSlot = this.createSlot(0, true)
    void this.runAssistantTurn(this.opts.greetingPrompt, {
      turnStartAt: null,
      sttMs: null,
      historyForLlm: this.getOrderedHistory(greetingSlot.id),
      slot: greetingSlot
    })
  }

  private resetIdleTimer(): void {
    if (this.cleanedUp) return
    clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      void this.end("idle_timeout")
    }, this.opts.idleTimeoutMs)
  }

  private resetCallSilenceTimer(): void {
    if (this.cleanedUp) return
    clearTimeout(this.callSilenceTimer)
    this.callSilenceTimer = setTimeout(() => {
      void this.end("silence_timeout")
    }, this.silenceTimeoutMs)
  }

  private clearSilenceTimer(): void {
    if (this.silenceTimer !== null) {
      clearTimeout(this.silenceTimer)
      this.silenceTimer = null
    }
  }

  private interruptActiveTurn(): void {
    if (!this.activeTurnAbort && !this.isSpeaking && !this.hasUnflushedClientAudio) return
    this.activeTurnId++
    this.activeTurnAbort?.abort()
    this.activeTurnAbort = null
    this.isSpeaking = false
    this.hasUnflushedClientAudio = false
    safeSendJson(this.opts.clientWs, { type: "interrupted" })
  }

  private handleClientMessage(rawData: unknown): void {
    if (this.cleanedUp || typeof rawData !== "string") return
    let parsed: unknown
    try {
      parsed = JSON.parse(rawData)
    } catch {
      return
    }
    if (!isRecord(parsed)) return
    const type = Reflect.get(parsed, "type")

    if (type === "ping") {
      safeSendJson(this.opts.clientWs, { type: "pong" })
      return
    }
    if (type === "hangup") {
      void this.end("client_hangup")
      return
    }
    if (type !== "audio") return
    const data = Reflect.get(parsed, "data")
    if (typeof data !== "string" || data.length === 0) return

    let pcm: Uint8Array
    try {
      pcm = base64ToBytes(data)
    } catch {
      return
    }
    this.handleIncomingAudio(pcm)
  }

  private handleIncomingAudio(pcm: Uint8Array): void {
    if (pcm.length === 0 || this.cleanedUp) return
    const rms = computePcm16Rms(pcm)
    const isSpeechFrame = rms >= this.speechRmsThreshold

    if (isSpeechFrame) {
      // 記錄最後一個語音音框時間點，讓 TTFA 誠實包含長輩等靜音斷句（VAD endpointing）的體感延遲。
      this.lastSpeechFrameAt = this.now()
      this.consecutiveSpeechFrames++
      if (
        (this.isSpeaking || this.hasUnflushedClientAudio) &&
        this.consecutiveSpeechFrames >= BARGE_IN_CONSECUTIVE_FRAMES
      ) {
        this.interruptActiveTurn()
      }
      this.utteranceChunks.push(pcm)
      this.utteranceBytes += pcm.length
      this.utteranceSpeechBytes += pcm.length
      this.clearSilenceTimer()
      if (this.utteranceBytes >= MAX_UTTERANCE_BYTES) {
        this.finalizeUtterance()
        return
      }
      this.silenceTimer = setTimeout(() => {
        this.finalizeUtterance()
      }, this.silenceMs)
      return
    }

    this.consecutiveSpeechFrames = 0
    // 已經開口說話後的短暫靜音仍先收集尾音，讓斷句更自然不被吃字。
    if (this.utteranceBytes > 0) {
      this.utteranceChunks.push(pcm)
      this.utteranceBytes += pcm.length
      if (this.utteranceBytes >= MAX_UTTERANCE_BYTES) {
        this.finalizeUtterance()
      }
    }
  }

  private finalizeUtterance(): void {
    this.clearSilenceTimer()
    this.consecutiveSpeechFrames = 0
    if (this.cleanedUp || this.utteranceBytes === 0) return

    const pcm = concatBytes(this.utteranceChunks)
    const speechBytes = this.utteranceSpeechBytes
    this.utteranceChunks = []
    this.utteranceBytes = 0
    this.utteranceSpeechBytes = 0
    if (speechBytes < this.minUtteranceBytes) {
      this.lastSpeechFrameAt = null
      return
    }

    const turnStartAt = this.lastSpeechFrameAt ?? this.now()
    this.lastSpeechFrameAt = null
    // 立即播放柔和應答提示音填補空白，但嚴格排除在 TTFA 遙測之外避免美化延遲數據。
    if (this.opts.config.ackToneEnabled) {
      safeSendJson(this.opts.clientWs, { type: "audio", data: this.ackToneB64 })
    }
    this.startUserUtterance(pcm, turnStartAt, false)
  }

  private startUserUtterance(
    pcm16k: Uint8Array,
    turnStartAt: number,
    postCloseOnly: boolean
  ): void {
    // STT 與回覆播放解耦：新話語或掛斷不會中止已接受語音的轉錄，確保緊急紅旗詞不漏偵測。
    const utteranceGen = ++this.latestUtteranceGen
    const slot = this.createSlot(utteranceGen, false)
    slot.sttPending = true
    if (postCloseOnly) slot.botDone = true

    let resolveTranscription: (() => void) | undefined
    const transcriptionGate = new Promise<void>((resolve) => {
      resolveTranscription = resolve
    })
    const releaseTranscription = () => {
      if (!resolveTranscription) return
      const done = resolveTranscription
      resolveTranscription = undefined
      this.activeTranscriptionPromises.delete(transcriptionGate)
      done()
    }
    this.activeTranscriptionPromises.add(transcriptionGate)

    let tracked: Promise<void> | null = null
    const sttTask = this.runUserUtterance(
      pcm16k,
      turnStartAt,
      utteranceGen,
      slot,
      postCloseOnly,
      releaseTranscription
    ).then((next) => {
      // 在進入 LLM/TTS 前先移出 STT 追蹤集合，避免 end() 誤等已被中止的助理回合。
      if (tracked) this.activeSttPromises.delete(tracked)
      if (!next) return
      if (this.cleanedUp || postCloseOnly) {
        next.slot.botDone = true
        this.flushOrderedSlots()
        return
      }
      void this.runAssistantTurn(next.transcript, {
        turnStartAt: next.turnStartAt,
        sttMs: next.sttMs,
        historyForLlm: next.historyForLlm,
        slot: next.slot
      })
    })
    tracked = sttTask.finally(() => {
      releaseTranscription()
      if (tracked) this.activeSttPromises.delete(tracked)
    })
    this.activeSttPromises.add(tracked)
  }

  private async runUserUtterance(
    pcm16k: Uint8Array,
    turnStartAt: number,
    utteranceGen: number,
    slot: OrderedTurnSlot,
    postCloseOnly: boolean,
    releaseTranscription: () => void
  ): Promise<{
    transcript: string
    turnStartAt: number
    sttMs: number
    historyForLlm: ChatTurn[]
    slot: OrderedTurnSlot
  } | null> {
    const sttAbort = new AbortController()

    let transcript = ""
    let sttMs = 0
    try {
      const wav = wavFromPcm(pcm16k, PIPELINE_INPUT_SAMPLE_RATE)
      const stt = await this.opts.providers.transcribe(wav, sttAbort.signal)
      transcript = stt.transcript.trim()
      sttMs = stt.latencyMs
      this.sttSamplesMs.push(sttMs)
    } catch {
      slot.sttPending = false
      slot.momDone = true
      if (this.cleanedUp || postCloseOnly) {
        safeLog({
          type: "voice_pipeline_stt_failed",
          detail: `provider=${this.opts.config.sttProvider},postClose=true`
        })
        slot.botDone = true
        this.flushOrderedSlots()
        return null
      }
      safeLog({
        type: "voice_pipeline_stt_failed",
        detail: `provider=${this.opts.config.sttProvider}`
      })
      this.opts.onFailure?.("stt")
      if (utteranceGen === this.latestUtteranceGen) {
        this.flushOrderedSlots()
        this.interruptActiveTurn()
        const fallbackTurnId = ++this.activeTurnId
        const delivered = await this.speakSafeFallback(fallbackTurnId)
        if (!this.cleanedUp && fallbackTurnId === this.activeTurnId) {
          safeSendJson(this.opts.clientWs, { type: "turn_error", stage: "stt" })
          if (delivered) {
            // 與 llmFailed／ttsFailed 契約對齊：失敗輪即使播出 fallback 音訊，仍不送 turn_complete 或遞增 turnCount。
            slot.botText = SAFE_PIPELINE_FALLBACK_REPLY
          }
        }
        slot.botDone = true
        this.flushOrderedSlots()
      } else {
        slot.botDone = true
        this.flushOrderedSlots()
      }
      return null
    } finally {
      slot.sttPending = false
      // 防止未預期提早返回導致該插槽永久卡住隊頭。
      if (!slot.momDone && (this.cleanedUp || postCloseOnly) && !transcript) {
        slot.momDone = true
        slot.botDone = true
        this.flushOrderedSlots()
      }
    }

    if (!transcript) {
      slot.momDone = true
      slot.botDone = true
      this.flushOrderedSlots()
      return null
    }

    // 掛斷後收尾模式僅做紅旗詞告警與有序落盤，絕不啟動 LLM/TTS 或對已關閉 socket 傳訊。
    if (this.cleanedUp || postCloseOnly) {
      slot.momText = transcript
      slot.momDone = true
      slot.botDone = true
      this.flushOrderedSlots()
      // 逐字稿已同步排入 pendingPersistPromises 後立即釋放轉錄閘門，避免重連等待後續 LINE 推播。
      releaseTranscription()
      await this.checkAndAlertDistress(transcript)
      return null
    }

    // 僅在辨識出真實非空白話語時重置通話靜音計時器，避免持續的空白背景音框永遠阻止自動掛斷。
    this.resetCallSilenceTimer()

    // 紅旗詞告警必須立刻非同步執行，絕不受限於較早但尚未完成的 STT 排隊順序。
    void this.checkAndAlertDistress(transcript)

    // 先快照不含本句的有序歷史供 LLM 使用，避免本句既出現在 history 又作為 userPrompt 重複送出。
    const historyForLlm = this.getOrderedHistory(slot.id)
    slot.momText = transcript
    slot.momDone = true

    // 若轉錄期間已有更新的語音到達，保留本句順序與紅旗告警但不再啟動過期的舊回覆。
    if (utteranceGen !== this.latestUtteranceGen) {
      slot.botDone = true
      this.flushOrderedSlots()
      releaseTranscription()
      return null
    }

    this.flushOrderedSlots()
    releaseTranscription()
    this.interruptActiveTurn()
    return { transcript, turnStartAt, sttMs, historyForLlm, slot }
  }

  private async runAssistantTurn(
    userPrompt: string,
    meta: {
      turnStartAt: number | null
      sttMs: number | null
      historyForLlm: ChatTurn[]
      slot: OrderedTurnSlot
      existingTurnId?: number
      existingAbort?: AbortController
    }
  ): Promise<void> {
    if (this.cleanedUp) {
      meta.slot.botDone = true
      this.flushOrderedSlots()
      return
    }
    const turnId = meta.existingTurnId ?? ++this.activeTurnId
    const abort = meta.existingAbort ?? new AbortController()
    this.activeTurnAbort = abort
    this.isSpeaking = true
    this.resetCallSilenceTimer()

    const isStale = () => this.cleanedUp || turnId !== this.activeTurnId || abort.signal.aborted

    let clauseBuffer = ""
    let fullReplyText = ""
    let deliveredReplyText = ""
    let blocked = false
    let llmFailed = false
    let ttsFailed = false
    let attemptedTts = false
    let emittedAnyAudio = false
    let recordedTtfa = false
    let ttsTtfbMs: number | null = null
    let llmTtftMs: number | null = null

    const clauseQueue: string[] = []
    let llmDone = false
    let notifyQueue: (() => void) | null = null

    // 抽成獨立函式避開 TypeScript 在跨 closure 的 finally 區塊將 notifyQueue 錯誤縮窄為 never。
    const wakeQueue = () => {
      const fn = notifyQueue
      notifyQueue = null
      fn?.()
    }

    const enqueueClauses = (clauses: string[]) => {
      if (clauses.length === 0) return
      clauseQueue.push(...clauses)
      wakeQueue()
    }

    const pullNextClause = async (): Promise<string | null> => {
      while (clauseQueue.length === 0 && !llmDone && !isStale()) {
        await new Promise<void>((resolve) => {
          notifyQueue = resolve
        })
      }
      if (isStale()) return null
      return clauseQueue.shift() ?? null
    }

    const markBlocked = () => {
      if (blocked) return
      blocked = true
      // 一旦判定違禁詞或超長，立刻清除已暫存的子句前綴，防止掛斷收尾時誤落盤未完成的不安全回覆。
      meta.slot.botBlocked = true
      meta.slot.botText = undefined
      clauseQueue.length = 0
      wakeQueue()
      abort.abort()
      safeLog({ type: "voice_pipeline_reply_blocked" })
    }

    const ttsLoop = (async () => {
      while (!isStale() && !blocked) {
        const rawClause = await pullNextClause()
        if (rawClause === null || isStale() || blocked) break
        const speechClause = stripForSpeech(rawClause)
        if (!speechClause) continue

        // 同時檢查原始累積全文與去除 emoji/符號後的語音文字，阻擋「失😀智」這類混淆繞過。
        if (
          containsBlockedWord(fullReplyText) ||
          containsBlockedWord(speechClause) ||
          containsBlockedWord(stripForSpeech(fullReplyText)) ||
          fullReplyText.trim().length > DEFAULT_MAX_REPLY_LENGTH
        ) {
          markBlocked()
          break
        }

        try {
          attemptedTts = true
          const ttsRes = await this.opts.providers.streamTts(
            speechClause,
            {
              onFirstChunk: (firstChunkMs) => {
                if (isStale() || blocked) return
                if (ttsTtfbMs === null) {
                  ttsTtfbMs = firstChunkMs
                  this.ttsTtfbSamplesMs.push(firstChunkMs)
                }
                if (!recordedTtfa && meta.turnStartAt !== null) {
                  recordedTtfa = true
                  const ttfaMs = Math.max(0, this.now() - meta.turnStartAt)
                  this.ttfaSamplesMs.push(ttfaMs)
                  safeSendJson(this.opts.clientWs, {
                    type: "telemetry",
                    ttfaMs,
                    sttMs: meta.sttMs ?? undefined,
                    llmTtftMs: llmTtftMs ?? undefined,
                    ttsTtfbMs: ttsTtfbMs ?? undefined
                  })
                }
              },
              onPcmChunk: (pcm24k) => {
                if (isStale() || blocked) return
                emittedAnyAudio = true
                this.hasUnflushedClientAudio = true
                safeSendJson(this.opts.clientWs, { type: "audio", data: bytesToBase64(pcm24k) })
              }
            },
            abort.signal
          )
          if (ttsRes.ttfbMs !== null && ttsTtfbMs === null) {
            ttsTtfbMs = ttsRes.ttfbMs
          }
          if (!isStale() && !blocked) {
            // 逐句拒絕 0 位元組 TTS 結果，避免其他子句有聲時掩蓋漏唸而誤報 turn_complete。
            if (ttsRes.totalBytes <= 0) {
              ttsFailed = true
              abort.abort()
              safeLog({
                type: "voice_pipeline_tts_failed",
                detail: `provider=${this.opts.config.ttsProvider},reason=empty_audio`
              })
              this.opts.onFailure?.("tts")
              break
            }
            deliveredReplyText += rawClause
            // 即時同步已完整送出的安全子句至 slot，讓 LLM 續流期間掛斷也不會遺失已唸出的內容。
            if (!meta.slot.botBlocked) {
              meta.slot.botText = deliveredReplyText.trim()
            }
          }
        } catch {
          if (isStale() || blocked) break
          ttsFailed = true
          // TTS 失敗立即中止上游 LLM 串流，避免繼續產生與計費不會被播出的回覆。
          abort.abort()
          safeLog({
            type: "voice_pipeline_tts_failed",
            detail: `provider=${this.opts.config.ttsProvider}`
          })
          this.opts.onFailure?.("tts")
          break
        }
      }
    })()

    const llmStartedAt = this.now()
    try {
      const llmRes = await this.opts.providers.streamReply(
        this.opts.systemInstruction,
        meta.historyForLlm,
        userPrompt,
        (delta) => {
          if (isStale() || blocked) return
          // 在首個 delta 抵達時立即記錄 LLM TTFT，讓首音 telemetry 能同時附上真實的 LLM 首字延遲。
          if (llmTtftMs === null) {
            llmTtftMs = Math.max(0, this.now() - llmStartedAt)
          }
          fullReplyText += delta
          // 每個 delta 都對累積全文做安全檢查（含 stripForSpeech 後），搶在下一子句進入 TTS 前攔截跨子句與混淆禁詞。
          if (
            containsBlockedWord(fullReplyText) ||
            containsBlockedWord(stripForSpeech(fullReplyText)) ||
            fullReplyText.trim().length > DEFAULT_MAX_REPLY_LENGTH
          ) {
            markBlocked()
            return
          }
          clauseBuffer += delta
          const split = splitTextIntoClauses(clauseBuffer, false)
          clauseBuffer = split.rest
          enqueueClauses(split.clauses)
        },
        abort.signal
      )
      if (llmRes.ttftMs !== null) llmTtftMs = llmRes.ttftMs
      if (llmTtftMs !== null) this.llmTtftSamplesMs.push(llmTtftMs)
      // 串流正常結束但無任何文字（空回覆或純空白）也視為 LLM 失敗，避免靜默送出 turn_complete。
      if (!blocked && !ttsFailed && !isStale() && fullReplyText.trim().length === 0) {
        llmFailed = true
        safeLog({
          type: "voice_pipeline_llm_failed",
          detail: `model=${this.opts.config.llmModel},reason=empty_completion`
        })
        this.opts.onFailure?.("llm")
      }
    } catch {
      if (!blocked && !ttsFailed && !isStale()) {
        llmFailed = true
        safeLog({
          type: "voice_pipeline_llm_failed",
          detail: `model=${this.opts.config.llmModel}`
        })
        this.opts.onFailure?.("llm")
      }
    } finally {
      llmDone = true
      if (!blocked && !ttsFailed && !llmFailed && !isStale() && clauseBuffer.trim().length > 0) {
        enqueueClauses(splitTextIntoClauses(clauseBuffer, true).clauses)
        clauseBuffer = ""
      }
      wakeQueue()
    }

    await ttsLoop

    // 若全文僅含表情／符號而無可播音文字，或 TTS 成功回傳 0 位元組，均須視同失敗避免無聲完成回合。
    if (!blocked && !ttsFailed && !llmFailed && !isStale() && !emittedAnyAudio) {
      if (attemptedTts) {
        ttsFailed = true
        safeLog({
          type: "voice_pipeline_tts_failed",
          detail: `provider=${this.opts.config.ttsProvider},reason=empty_audio`
        })
        this.opts.onFailure?.("tts")
      } else {
        llmFailed = true
        safeLog({
          type: "voice_pipeline_llm_failed",
          detail: `model=${this.opts.config.llmModel},reason=no_speakable_text`
        })
        this.opts.onFailure?.("llm")
      }
    }

    // 若非被使用者插話打斷，而是觸發安全攔截或 LLM 失敗（含已出聲後中斷），改唸安全保底句。
    let fallbackDelivered = false
    const needsFallback = blocked || llmFailed
    if (needsFallback && !this.cleanedUp && turnId === this.activeTurnId) {
      if (blocked && emittedAnyAudio) {
        this.hasUnflushedClientAudio = false
        safeSendJson(this.opts.clientWs, { type: "interrupted" })
      }
      fallbackDelivered = await this.speakSafeFallback(turnId)
    }

    if (this.cleanedUp || turnId !== this.activeTurnId) {
      // 使用者插話或掛斷時若已完整送出安全 TTS 子句，保留實際唸出的內容供後續對話與 D1 記錄，避免脈絡斷裂。
      if (!blocked) {
        const partialDelivered = deliveredReplyText.trim()
        if (partialDelivered) meta.slot.botText = partialDelivered
      }
      meta.slot.botDone = true
      this.flushOrderedSlots()
      return
    }

    this.isSpeaking = false
    if (this.activeTurnAbort === abort || needsFallback) this.activeTurnAbort = null

    let finalBotText = ""
    if (blocked) {
      finalBotText = fallbackDelivered ? SAFE_PIPELINE_FALLBACK_REPLY : ""
    } else if (llmFailed) {
      const parts = [emittedAnyAudio ? deliveredReplyText.trim() : ""]
      if (fallbackDelivered) parts.push(SAFE_PIPELINE_FALLBACK_REPLY)
      finalBotText = parts.filter(Boolean).join(" ")
    } else if (ttsFailed) {
      // TTS 中途失敗時僅記錄實際已送出的子句，避免未來輪次誤以為未播出的句子已講完。
      finalBotText = deliveredReplyText.trim()
    } else if (emittedAnyAudio) {
      finalBotText = deliveredReplyText.trim() || fullReplyText.trim()
    }

    if (ttsFailed) {
      // 無論是否已播出一部分音訊，TTS 失敗都回報 turn_error，不偽報 turn_complete。
      safeSendJson(this.opts.clientWs, { type: "turn_error", stage: "tts" })
      if (finalBotText) meta.slot.botText = finalBotText
      meta.slot.botDone = true
      this.flushOrderedSlots()
      return
    }
    if (llmFailed) {
      // 無論是否已播出一部分音訊或保底句，LLM 失敗都回報 turn_error，不將截斷／失敗回覆視為完整成功。
      safeSendJson(this.opts.clientWs, { type: "turn_error", stage: "llm" })
      if (finalBotText) meta.slot.botText = finalBotText
      meta.slot.botDone = true
      this.flushOrderedSlots()
      return
    }
    if (blocked && !fallbackDelivered) {
      // 安全保底句也無法播出時視同 TTS 失敗，觸發告警且不偽報 turn_complete。
      this.opts.onFailure?.("tts")
      safeSendJson(this.opts.clientWs, { type: "turn_error", stage: "tts" })
      meta.slot.botDone = true
      this.flushOrderedSlots()
      return
    }

    this.turnCount++
    safeSendJson(this.opts.clientWs, { type: "turn_complete" })

    if (finalBotText) meta.slot.botText = finalBotText
    meta.slot.botDone = true
    this.flushOrderedSlots()
  }

  private async speakSafeFallback(turnId: number): Promise<boolean> {
    if (this.cleanedUp || turnId !== this.activeTurnId) return false
    const fallbackAbort = new AbortController()
    this.activeTurnAbort = fallbackAbort
    try {
      const fallbackRes = await this.opts.providers.streamTts(
        SAFE_PIPELINE_FALLBACK_REPLY,
        {
          onPcmChunk: (pcm24k) => {
            if (this.cleanedUp || turnId !== this.activeTurnId || fallbackAbort.signal.aborted) {
              return
            }
            this.hasUnflushedClientAudio = true
            safeSendJson(this.opts.clientWs, { type: "audio", data: bytesToBase64(pcm24k) })
          }
        },
        fallbackAbort.signal
      )
      return fallbackRes.totalBytes > 0
    } catch {
      safeLog({ type: "voice_pipeline_fallback_tts_failed" })
      return false
    } finally {
      if (this.activeTurnAbort === fallbackAbort) this.activeTurnAbort = null
    }
  }

  private createSlot(id: number, momDone: boolean): OrderedTurnSlot {
    const slot: OrderedTurnSlot = {
      id,
      momDone,
      momFlushed: momDone,
      botDone: false
    }
    this.orderedSlots.push(slot)
    return slot
  }

  private getOrderedHistory(excludeSlotId?: number): ChatTurn[] {
    // 合併已落盤歷史與尚未輪到隊頭但已完成的插槽文字，確保後續回合能看到完整時序且不重複當下句子。
    const combined: ChatTurn[] = [...this.history]
    for (const slot of this.orderedSlots) {
      if (slot.id === excludeSlotId) continue
      if (slot.momDone && !slot.momFlushed && slot.momText) {
        combined.push({ role: "mom", content: slot.momText })
      }
      if (slot.botText) {
        combined.push({ role: "bot", content: slot.botText })
      }
    }
    return combined.slice(-MAX_HISTORY_TURNS)
  }

  private flushOrderedSlots(): void {
    while (this.orderedSlots.length > 0) {
      const head = this.orderedSlots[0]
      if (!head || !head.momDone) break
      if (!head.momFlushed) {
        head.momFlushed = true
        if (head.momText) this.recordTurnAsync("mom", head.momText)
      }
      if (!head.botDone) break
      if (head.botText) this.recordTurnAsync("bot", head.botText)
      this.orderedSlots.shift()
    }
  }

  private recordTurnAsync(role: "mom" | "bot", content: string): void {
    this.pushHistory(role, content)
    // 僅在前一筆 D1 寫入尚未結束時才串接，兼顧寫入順序保證與首筆寫入的同步啟動。
    const runPersist = () =>
      this.opts.persistTurn(role, content).catch(() => {
        safeLog({ type: "voice_call_turn_persist_failed" })
      })
    const persistTask = this.activePersistChain
      ? this.activePersistChain.then(runPersist)
      : runPersist()
    const tracked = persistTask.finally(() => {
      this.pendingPersistPromises.delete(tracked)
      if (this.activePersistChain === tracked) this.activePersistChain = null
    })
    this.activePersistChain = tracked
    this.pendingPersistPromises.add(tracked)
  }

  private pushHistory(role: "mom" | "bot", content: string): void {
    this.history.push({ role, content })
    while (this.history.length > MAX_HISTORY_TURNS) this.history.shift()
  }

  private async checkAndAlertDistress(transcript: string): Promise<void> {
    if (this.distressAlerted || this.distressAlertPromise) return
    const signal = detectElderDistressSignal(transcript)
    if (!signal) return

    // 先同步掛上鎖定 Promise，避免多輪或 end() 併發重複發送緊急推播。
    const task = (async () => {
      safeLog({ type: "voice_call_distress_detected", detail: signal })
      try {
        const sent = await this.opts.onDistressSignal(signal)
        if (sent) this.distressAlerted = true
      } catch {
        safeLog({ type: "voice_call_distress_alert_failed" })
      } finally {
        this.distressAlertPromise = null
      }
    })()

    this.distressAlertPromise = task
    await task
  }

  async waitForPersistence(): Promise<void> {
    // 涵蓋尚未完成的 STT 轉錄與其排入的 D1 寫入（排除 LINE 緊急推播），確保重連讀到上一通最後一句且順序正確。
    while (this.activeTranscriptionPromises.size > 0 || this.pendingPersistPromises.size > 0) {
      if (this.activeTranscriptionPromises.size > 0) {
        await Promise.allSettled([...this.activeTranscriptionPromises])
      }
      if (this.pendingPersistPromises.size > 0) {
        await Promise.allSettled([...this.pendingPersistPromises])
      }
    }
  }

  async end(reason: string): Promise<void> {
    if (this.cleanedUp) return
    this.cleanedUp = true
    // 在任何 await 前先凍結通話結束時間，避免緊急推播或 D1 寫入等待時間灌水進通話時長。
    const endedAt = this.now()
    clearTimeout(this.maxTimer)
    clearTimeout(this.idleTimer)
    clearTimeout(this.callSilenceTimer)
    this.clearSilenceTimer()
    this.activeTurnId++
    this.activeTurnAbort?.abort()
    this.activeTurnAbort = null
    this.isSpeaking = false
    this.hasUnflushedClientAudio = false

    // 掛斷當下若尚有已達最短門檻的未斷句語音，仍送交 STT 僅做紅旗詞告警與落盤，避免長輩求救詞被丟棄。
    const trailingSpeechBytes = this.utteranceSpeechBytes
    const trailingChunks = this.utteranceChunks
    const trailingTurnStartAt = this.lastSpeechFrameAt ?? endedAt
    this.utteranceChunks = []
    this.utteranceBytes = 0
    this.utteranceSpeechBytes = 0
    this.lastSpeechFrameAt = null
    this.consecutiveSpeechFrames = 0
    if (trailingSpeechBytes >= this.minUtteranceBytes && trailingChunks.length > 0) {
      this.startUserUtterance(concatBytes(trailingChunks), trailingTurnStartAt, true)
    }

    // 掛斷時保留仍在轉錄中的 STT 插槽等其完成告警與落盤；其餘已就緒的插槽立即按順序結算。
    for (const slot of this.orderedSlots) {
      if (!slot.sttPending) slot.momDone = true
      slot.botDone = true
    }
    this.flushOrderedSlots()

    safeSendJson(this.opts.clientWs, { type: "call_ended", reason })
    safeCloseWs(this.opts.clientWs, 1000, reason)
    // 同步通知房間清除 activePipelineSession，讓 /internal/status 在等告警／落盤期間就不再誤報「通話中」。
    this.opts.onCleanupStart?.()

    // 等待進行中 STT（受 provider 逾時保護）完成紅旗詞掃描，再確保其觸發的告警與落盤都完成。
    if (this.activeSttPromises.size > 0) {
      await Promise.allSettled([...this.activeSttPromises])
    }
    while (this.distressAlertPromise) {
      await this.distressAlertPromise
    }
    while (this.pendingPersistPromises.size > 0) {
      await Promise.allSettled([...this.pendingPersistPromises])
    }

    const durationSec = Math.max(0, Math.round((endedAt - this.startedAt) / 1000))
    const p50TtfaMs = percentileMs(this.ttfaSamplesMs, 50)
    const p95TtfaMs = percentileMs(this.ttfaSamplesMs, 95)
    const p50SttMs = percentileMs(this.sttSamplesMs, 50)
    const p50LlmTtftMs = percentileMs(this.llmTtftSamplesMs, 50)
    const p50TtsTtfbMs = percentileMs(this.ttsTtfbSamplesMs, 50)

    // 僅記錄數值遙測與供應商標籤，嚴禁將長輩語音轉錄或 AI 回覆原文寫入日誌。
    safeLog({
      type: "voice_call_ended",
      status: durationSec,
      detail:
        `engine=pipeline,reason=${reason},turns=${this.turnCount},` +
        `p50TtfaMs=${p50TtfaMs},p95TtfaMs=${p95TtfaMs},` +
        `p50SttMs=${p50SttMs},p50LlmTtftMs=${p50LlmTtftMs},p50TtsTtfbMs=${p50TtsTtfbMs},` +
        `stt=${this.opts.config.sttProvider},tts=${this.opts.config.ttsProvider}`
    })

    await this.opts.onCallEnded({
      callId: this.callId,
      householdId: this.householdId,
      reason,
      startedAt: this.startedAt,
      durationSec,
      turnCount: this.turnCount,
      p50TtfaMs,
      p95TtfaMs,
      p50SttMs,
      p50LlmTtftMs,
      p50TtsTtfbMs
    })
  }
}
