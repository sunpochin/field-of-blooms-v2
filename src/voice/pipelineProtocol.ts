// 檔案用途：定義低延遲非 Live 串流語音管線的純函式、設定解析、子句切分、SSE 解析、PCM16 偶數位元組緩衝與應答提示音產生器。
// 所在層：src/voice；無網路與 I/O 副作用，供 pipelineProviders、pipelineSession、voiceCallRoom 與 benchmark 腳本共用。
// 主要關聯：src/config/env.ts、src/voice/pipelineProviders.ts、src/voice/pipelineSession.ts 與 scripts/bench-voice-pipeline.ts。

import type { Env } from "../config/env"

export type VoiceCallEngine = "live" | "pipeline"
export type PipelineSttProvider = "deepgram" | "gemini"
export type PipelineTtsProvider = "azure" | "elevenlabs" | "gemini"

export const DEFAULT_VOICE_CALL_ENGINE: VoiceCallEngine = "live"
export const DEFAULT_PIPELINE_LLM_MODEL = "gemini-2.5-flash-lite"
export const DEFAULT_PIPELINE_STT_MODEL = "nova-3"
export const DEFAULT_PIPELINE_STT_LANGUAGE = "zh-TW"
export const DEFAULT_PIPELINE_TTS_VOICE_AZURE = "zh-TW-HsiaoChenNeural"
export const DEFAULT_PIPELINE_TTS_MODEL_ELEVENLABS = "eleven_flash_v2_5"
export const DEFAULT_PIPELINE_TTS_MODEL_GEMINI = "gemini-2.5-flash-preview-tts"
export const DEFAULT_PIPELINE_TTS_VOICE_GEMINI = "Leda"

export const PIPELINE_INPUT_SAMPLE_RATE = 16_000
export const PIPELINE_OUTPUT_SAMPLE_RATE = 24_000
// 對齊 Live 模式的 2 秒靜音等待門檻，確保長輩說話思考或換氣時不被過早斷句搶話。
export const DEFAULT_PIPELINE_UTTERANCE_SILENCE_MS = 2_000
export const DEFAULT_PIPELINE_MAX_UTTERANCE_MS = 20_000
// 至少 0.5 秒（16kHz mono 16-bit）才送 STT，避開麥克風底噪與按鍵雜音。
export const DEFAULT_PIPELINE_MIN_UTTERANCE_BYTES = 16_000
export const DEFAULT_PIPELINE_SPEECH_RMS_THRESHOLD = 450

// 硬句尾立刻送出 TTS 縮短首音延遲；軟標點需累積夠長才切，避免碎成過短語句導致語氣斷裂與額外開銷。
const HARD_SENTENCE_BREAK = /[。！？!?；;\n]/
const SOFT_CLAUSE_BREAK = /[，,、：:]/
const MIN_SOFT_CLAUSE_CHARS = 10
const MIN_HARD_CLAUSE_CHARS = 2

export interface PipelineConfig {
  llmModel: string
  sttProvider: PipelineSttProvider
  sttModel: string
  sttLanguage: string
  ttsProvider: PipelineTtsProvider
  ttsVoice: string
  ttsModel: string
  ackToneEnabled: boolean
}

export type PipelineConfigValidation = { ok: true } | { ok: false; missing: string[] }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

// Fail-safe：僅當環境變數明確設為 "pipeline" 才切換至新管線，任何空值或拼字錯誤一律維持 "live"。
export const resolveVoiceCallEngine = (raw: string | undefined): VoiceCallEngine =>
  raw?.trim().toLowerCase() === "pipeline" ? "pipeline" : DEFAULT_VOICE_CALL_ENGINE

export const resolvePipelineConfig = (env: Partial<Env>): PipelineConfig => {
  const rawStt = env.PIPELINE_STT_PROVIDER?.trim().toLowerCase()
  const sttProvider: PipelineSttProvider =
    rawStt === "deepgram" || rawStt === "gemini"
      ? rawStt
      : env.DEEPGRAM_API_KEY?.trim()
        ? "deepgram"
        : "gemini"

  const rawTts = env.PIPELINE_TTS_PROVIDER?.trim().toLowerCase()
  const hasAzure = Boolean(env.AZURE_SPEECH_KEY?.trim() && env.AZURE_SPEECH_REGION?.trim())
  // gemini 串流 TTS 需明確設 PIPELINE_TTS_PROVIDER="gemini" 啟用，保留既有 azure/elevenlabs 的 fail-closed 預設行為。
  const ttsProvider: PipelineTtsProvider =
    rawTts === "azure" || rawTts === "elevenlabs" || rawTts === "gemini"
      ? rawTts
      : hasAzure
        ? "azure"
        : "elevenlabs"

  const ttsVoice =
    env.PIPELINE_TTS_VOICE?.trim() ||
    (ttsProvider === "azure"
      ? DEFAULT_PIPELINE_TTS_VOICE_AZURE
      : ttsProvider === "gemini"
        ? env.GEMINI_TTS_VOICE?.trim() || DEFAULT_PIPELINE_TTS_VOICE_GEMINI
        : (env.ELEVENLABS_VOICE_ID?.trim() ?? ""))

  const rawAck = env.PIPELINE_ACK_TONE_ENABLED?.trim().toLowerCase()
  const ackToneEnabled = rawAck !== "false" && rawAck !== "0"

  return {
    llmModel: env.PIPELINE_LLM_MODEL?.trim() || DEFAULT_PIPELINE_LLM_MODEL,
    sttProvider,
    sttModel:
      env.PIPELINE_STT_MODEL?.trim() ||
      (sttProvider === "deepgram"
        ? DEFAULT_PIPELINE_STT_MODEL
        : env.GEMINI_AUDIO_MODEL?.trim() || DEFAULT_PIPELINE_LLM_MODEL),
    sttLanguage: env.PIPELINE_STT_LANGUAGE?.trim() || DEFAULT_PIPELINE_STT_LANGUAGE,
    ttsProvider,
    ttsVoice,
    ttsModel:
      env.PIPELINE_TTS_MODEL?.trim() ||
      (ttsProvider === "gemini"
        ? env.GEMINI_TTS_MODEL?.trim() || DEFAULT_PIPELINE_TTS_MODEL_GEMINI
        : DEFAULT_PIPELINE_TTS_MODEL_ELEVENLABS),
    ackToneEnabled
  }
}

export const hasRequiredPipelineConfig = (
  env: Partial<Env>,
  config: PipelineConfig
): PipelineConfigValidation => {
  const missing: string[] = []
  if (!env.GEMINI_API_KEY?.trim()) missing.push("GEMINI_API_KEY")
  if (config.sttProvider === "deepgram" && !env.DEEPGRAM_API_KEY?.trim()) {
    missing.push("DEEPGRAM_API_KEY")
  }
  if (config.ttsProvider === "azure") {
    if (!env.AZURE_SPEECH_KEY?.trim()) missing.push("AZURE_SPEECH_KEY")
    if (!env.AZURE_SPEECH_REGION?.trim()) missing.push("AZURE_SPEECH_REGION")
  } else if (config.ttsProvider === "elevenlabs") {
    if (!env.ELEVENLABS_API_KEY?.trim()) missing.push("ELEVENLABS_API_KEY")
    if (!config.ttsVoice.trim()) missing.push("ELEVENLABS_VOICE_ID")
  }
  // gemini TTS 直接複用上方已檢查的 GEMINI_API_KEY，不要求 Azure / ElevenLabs 金鑰。
  return missing.length === 0 ? { ok: true } : { ok: false, missing }
}

export const splitTextIntoClauses = (
  buffer: string,
  flush = false
): { clauses: string[]; rest: string } => {
  const clauses: string[] = []
  let start = 0

  for (let i = 0; i < buffer.length; i++) {
    const ch = buffer[i]
    if (!ch) continue
    const candidate = buffer.slice(start, i + 1)
    const trimmedLen = candidate.trim().length

    if (HARD_SENTENCE_BREAK.test(ch) && trimmedLen >= MIN_HARD_CLAUSE_CHARS) {
      clauses.push(candidate.trim())
      start = i + 1
    } else if (SOFT_CLAUSE_BREAK.test(ch) && trimmedLen >= MIN_SOFT_CLAUSE_CHARS) {
      clauses.push(candidate.trim())
      start = i + 1
    }
  }

  let rest = buffer.slice(start)
  if (flush) {
    const tail = rest.trim()
    if (tail.length > 0) clauses.push(tail)
    rest = ""
  }
  return { clauses, rest }
}

const GEMINI_PCM_MIME_PATTERN = /^audio\/(pcm|l16)/i

// 共用 SSE 行緩衝器：保留跨 TCP chunk 的殘留尾巴，供文字與音訊 SSE 解析共用。
const parseSseDataPayloads = (
  sseBuffer: string,
  flush = false
): { payloads: string[]; rest: string } => {
  const payloads: string[] = []
  const lines = sseBuffer.split(/\r?\n/)
  const rest = flush ? "" : (lines.pop() ?? "")

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("data:")) continue
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === "[DONE]") continue
    payloads.push(payload)
  }
  return { payloads, rest }
}

const extractGeminiPartsFromEvent = (rawJson: string): unknown[] => {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return []
  }
  if (!isRecord(parsed)) return []
  const candidates = Reflect.get(parsed, "candidates")
  if (!Array.isArray(candidates) || candidates.length === 0) return []
  const firstCandidate: unknown = candidates[0]
  if (!isRecord(firstCandidate)) return []
  const content = Reflect.get(firstCandidate, "content")
  if (!isRecord(content)) return []
  const parts = Reflect.get(content, "parts")
  return Array.isArray(parts) ? parts : []
}

const extractGeminiTextFromEvent = (rawJson: string): string | null => {
  const out: string[] = []
  for (const part of extractGeminiPartsFromEvent(rawJson)) {
    if (!isRecord(part)) continue
    // 略過模型內部 reasoning part，避免思考草稿被送到 TTS 唸出來。
    if (Reflect.get(part, "thought") === true) continue
    const text = Reflect.get(part, "text")
    if (typeof text === "string" && text.length > 0) out.push(text)
  }
  return out.length > 0 ? out.join("") : null
}

const extractGeminiAudioBase64FromEvent = (rawJson: string): string[] => {
  const out: string[] = []
  for (const part of extractGeminiPartsFromEvent(rawJson)) {
    if (!isRecord(part)) continue
    if (Reflect.get(part, "thought") === true) continue
    // 同時相容 Gemini REST 文件常見的 camelCase inlineData 與 snake_case inline_data。
    const inline = Reflect.get(part, "inlineData") ?? Reflect.get(part, "inline_data")
    if (!isRecord(inline)) continue
    const mimeRaw = Reflect.get(inline, "mimeType") ?? Reflect.get(inline, "mime_type")
    if (typeof mimeRaw === "string" && mimeRaw.trim() && !GEMINI_PCM_MIME_PATTERN.test(mimeRaw)) {
      continue
    }
    const data = Reflect.get(inline, "data")
    if (typeof data === "string" && data.trim().length > 0) out.push(data.trim())
  }
  return out
}

// 狀態式 SSE 行解析器：保留跨 TCP chunk 的殘留尾巴，避免 JSON 被截在半行而漏字。
export const parseGeminiSseChunk = (
  sseBuffer: string,
  flush = false
): { texts: string[]; rest: string } => {
  const texts: string[] = []
  const { payloads, rest } = parseSseDataPayloads(sseBuffer, flush)
  for (const payload of payloads) {
    const text = extractGeminiTextFromEvent(payload)
    if (text) texts.push(text)
  }
  return { texts, rest }
}

// 解析 Gemini streamGenerateContent?alt=sse 的 PCM 音訊區塊，維持跨 chunk 的緩衝與格式篩選。
export const parseGeminiAudioSseChunk = (
  sseBuffer: string,
  flush = false
): { audioBase64Chunks: string[]; rest: string } => {
  const audioBase64Chunks: string[] = []
  const { payloads, rest } = parseSseDataPayloads(sseBuffer, flush)
  for (const payload of payloads) {
    audioBase64Chunks.push(...extractGeminiAudioBase64FromEvent(payload))
  }
  return { audioBase64Chunks, rest }
}

export const extractDeepgramTranscript = (payload: unknown): string => {
  if (!isRecord(payload)) return ""
  const results = Reflect.get(payload, "results")
  if (!isRecord(results)) return ""
  const channels = Reflect.get(results, "channels")
  if (!Array.isArray(channels) || channels.length === 0) return ""
  const firstChannel: unknown = channels[0]
  if (!isRecord(firstChannel)) return ""
  const alternatives = Reflect.get(firstChannel, "alternatives")
  if (!Array.isArray(alternatives) || alternatives.length === 0) return ""
  const firstAlt: unknown = alternatives[0]
  if (!isRecord(firstAlt)) return ""
  const transcript = Reflect.get(firstAlt, "transcript")
  return typeof transcript === "string" ? transcript.trim() : ""
}

export const computePcm16Rms = (pcm: Uint8Array): number => {
  const sampleCount = Math.floor(pcm.length / 2)
  if (sampleCount === 0) return 0
  const view = new DataView(pcm.buffer, pcm.byteOffset, sampleCount * 2)
  let sumSq = 0
  for (let i = 0; i < sampleCount; i++) {
    const sample = view.getInt16(i * 2, true)
    sumSq += sample * sample
  }
  return Math.sqrt(sumSq / sampleCount)
}

export const concatBytes = (chunks: Uint8Array[]): Uint8Array => {
  let total = 0
  for (const chunk of chunks) total += chunk.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

// 串流 TTS HTTP chunk 可能把一個 16-bit PCM sample 拆成兩半；
// 透過奇數位元組暫存確保每段送給播放器的 PCM 都維持偶數長度與 little-endian 對齊，避免出現爆音或雜訊。
export const createEvenBytePcmChunker = () => {
  let carry: number | null = null

  return {
    push(chunk: Uint8Array): Uint8Array {
      if (chunk.length === 0) return new Uint8Array(0)
      let combined: Uint8Array
      if (carry !== null) {
        combined = new Uint8Array(chunk.length + 1)
        combined[0] = carry
        combined.set(chunk, 1)
        carry = null
      } else {
        combined = chunk
      }

      if (combined.length % 2 === 1) {
        const last = combined[combined.length - 1]
        carry = last !== undefined ? last : null
        return combined.subarray(0, combined.length - 1)
      }
      return combined
    },
    flush(): { droppedTrailingByte: boolean } {
      const dropped = carry !== null
      carry = null
      return { droppedTrailingByte: dropped }
    }
  }
}

// 柔和短音提示（預設 C5 140ms + 淡入淡出），讓長輩剛講完就聽見「有聽到」而不必乾等。
export const generateAckTonePcm24k = (durationMs = 140, freqHz = 523.25): Uint8Array => {
  const sampleCount = Math.max(1, Math.round((PIPELINE_OUTPUT_SAMPLE_RATE * durationMs) / 1000))
  const pcm = new Uint8Array(sampleCount * 2)
  const view = new DataView(pcm.buffer)
  const fadeSamples = Math.min(Math.floor(sampleCount / 4), 240)
  const amplitude = 0.12 * 32767

  for (let i = 0; i < sampleCount; i++) {
    let env = 1
    if (fadeSamples > 0) {
      if (i < fadeSamples) env = i / fadeSamples
      else if (i >= sampleCount - fadeSamples) env = (sampleCount - 1 - i) / fadeSamples
    }
    const sample = Math.round(
      Math.sin((2 * Math.PI * freqHz * i) / PIPELINE_OUTPUT_SAMPLE_RATE) * amplitude * env
    )
    view.setInt16(i * 2, sample, true)
  }
  return pcm
}

export const escapeXmlText = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")

export const buildAzureSsml = (text: string, voiceName: string): string => {
  const safeVoice = escapeXmlText(voiceName)
  const safeText = escapeXmlText(text)
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-TW"><voice name="${safeVoice}">${safeText}</voice></speak>`
}

export const percentileMs = (samples: number[], p: number): number => {
  if (samples.length === 0) return 0
  const sorted = [...samples].sort((a, b) => a - b)
  const ratio = Math.min(1, Math.max(0, p / 100))
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(ratio * sorted.length) - 1))
  return sorted[idx] ?? 0
}
