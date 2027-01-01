// 檔案用途：封裝非 Live 串流語音管線的外部供應商呼叫（Deepgram/Gemini STT、Gemini SSE LLM、Azure/ElevenLabs/Gemini 串流 PCM24k TTS）。
// 所在層：src/voice；隔離外部 HTTP/SSE 格式與奇數位元組串流對齊，並支援注入 fetch 供離線單元測試與 benchmark 共用。
// 主要關聯：src/voice/pipelineProtocol.ts、src/voice/tts.ts、src/voice/pipelineSession.ts 與 scripts/bench-voice-pipeline.ts。

import type { Env } from "../config/env"
import type { ChatTurn } from "../gemini/prompt"
import {
  buildAzureSsml,
  createEvenBytePcmChunker,
  extractDeepgramTranscript,
  parseGeminiAudioSseChunk,
  parseGeminiSseChunk,
  type PipelineConfig
} from "./pipelineProtocol"
import { base64ToBytes, bytesToBase64 } from "./tts"

const DEFAULT_MAX_OUTPUT_TOKENS = 256
const AZURE_REGION_PATTERN = /^[a-z0-9-]+$/i
const GEMINI_STT_PROMPT =
  "請將這段語音逐字轉寫成繁體中文（台灣慣用語），只輸出逐字稿本身，不要加任何解釋或前綴；若只有雜音或靜音請輸出空字串。"

export interface SttResult {
  transcript: string
  latencyMs: number
  provider: string
}

export interface LlmStreamResult {
  fullText: string
  ttftMs: number | null
  latencyMs: number
  model: string
}

export interface TtsStreamCallbacks {
  onPcmChunk: (pcm24k: Uint8Array) => void
  onFirstChunk?: (ttfbMs: number) => void
}

export interface TtsStreamResult {
  totalBytes: number
  ttfbMs: number | null
  latencyMs: number
  provider: string
}

export interface PipelineProviderClient {
  transcribe(wav16k: Uint8Array, signal: AbortSignal): Promise<SttResult>
  streamReply(
    systemInstruction: string,
    history: ChatTurn[],
    userText: string,
    onDelta: (delta: string) => void,
    signal: AbortSignal
  ): Promise<LlmStreamResult>
  streamTts(
    text: string,
    callbacks: TtsStreamCallbacks,
    signal: AbortSignal
  ): Promise<TtsStreamResult>
}

export interface ProviderDeps {
  fetchImpl?: typeof fetch
  now?: () => number
  sttTimeoutMs?: number
  llmTimeoutMs?: number
  ttsTimeoutMs?: number
}

const DEFAULT_STT_TIMEOUT_MS = 10_000
const DEFAULT_LLM_TIMEOUT_MS = 15_000
const DEFAULT_TTS_TIMEOUT_MS = 15_000

// 結合呼叫端 AbortSignal 與單次操作逾時，涵蓋 fetch headers 與串流 body 讀取，避免上游卡死佔住通話直到 180 秒硬上限。
const withDeadlineSignal = (
  parent: AbortSignal,
  timeoutMs: number
): { signal: AbortSignal; cleanup: () => void } => {
  const controller = new AbortController()
  const onParentAbort = () => {
    controller.abort(parent.reason)
  }
  if (parent.aborted) {
    controller.abort(parent.reason)
  } else {
    parent.addEventListener("abort", onParentAbort, { once: true })
  }
  const timer = setTimeout(() => {
    controller.abort(new Error("provider_timeout"))
  }, timeoutMs)

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      parent.removeEventListener("abort", onParentAbort)
    }
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const extractFirstGeminiText = (payload: unknown): string => {
  if (!isRecord(payload)) return ""
  const candidates = Reflect.get(payload, "candidates")
  if (!Array.isArray(candidates) || candidates.length === 0) return ""
  const firstCandidate: unknown = candidates[0]
  if (!isRecord(firstCandidate)) return ""
  const content = Reflect.get(firstCandidate, "content")
  if (!isRecord(content)) return ""
  const parts = Reflect.get(content, "parts")
  if (!Array.isArray(parts)) return ""
  const chunks: string[] = []
  for (const part of parts) {
    if (!isRecord(part)) continue
    if (Reflect.get(part, "thought") === true) continue
    const text = Reflect.get(part, "text")
    if (typeof text === "string" && text.length > 0) chunks.push(text)
  }
  return chunks.join("").trim()
}

const streamPcmBody = async (
  response: Response,
  callbacks: TtsStreamCallbacks,
  startedAt: number,
  now: () => number,
  provider: string,
  signal: AbortSignal
): Promise<TtsStreamResult> => {
  const chunker = createEvenBytePcmChunker()
  let totalBytes = 0
  let ttfbMs: number | null = null

  const emitChunk = (raw: Uint8Array) => {
    const aligned = chunker.push(raw)
    if (aligned.length === 0) return
    if (ttfbMs === null) {
      ttfbMs = Math.max(0, now() - startedAt)
      callbacks.onFirstChunk?.(ttfbMs)
    }
    totalBytes += aligned.length
    callbacks.onPcmChunk(aligned)
  }

  if (response.body) {
    const reader = response.body.getReader()
    try {
      while (true) {
        if (signal.aborted) {
          await reader.cancel().catch(() => {})
          // 中途 abort／timeout 不可靜默當成成功回傳，避免截斷音訊被上層誤判為完整回覆。
          throw signal.reason instanceof Error
            ? signal.reason
            : new Error(`${provider}_tts_aborted`)
        }
        const { done, value } = await reader.read()
        if (done) break
        if (signal.aborted) {
          await reader.cancel().catch(() => {})
          throw signal.reason instanceof Error
            ? signal.reason
            : new Error(`${provider}_tts_aborted`)
        }
        if (value) emitChunk(value)
      }
    } finally {
      reader.releaseLock()
    }
  } else {
    emitChunk(new Uint8Array(await response.arrayBuffer()))
  }

  chunker.flush()
  return {
    totalBytes,
    ttfbMs,
    latencyMs: Math.max(0, now() - startedAt),
    provider
  }
}

export const transcribeWithDeepgram = async (
  wavBytes: Uint8Array,
  options: { apiKey: string; model: string; language: string },
  signal: AbortSignal,
  deps: ProviderDeps = {}
): Promise<SttResult> => {
  const fetchImpl = deps.fetchImpl ?? fetch
  const now = deps.now ?? (() => Date.now())
  const startedAt = now()

  // Deepgram Nova-3 需明確指定單語 zh-TW；language=multi 尚未包含繁體中文台灣腔。
  const url =
    `https://api.deepgram.com/v1/listen?model=${encodeURIComponent(options.model)}` +
    `&language=${encodeURIComponent(options.language)}&smart_format=true`

  const deadline = withDeadlineSignal(signal, deps.sttTimeoutMs ?? DEFAULT_STT_TIMEOUT_MS)
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Token ${options.apiKey}`,
        "Content-Type": "audio/wav"
      },
      // 複製為獨立 ArrayBuffer 以符合 fetch BodyInit 型別且不使用型別斷言。
      body: wavBytes.slice().buffer,
      signal: deadline.signal
    })
    if (!response.ok) {
      throw new Error(`deepgram_stt_http_${response.status}`)
    }
    const payload: unknown = await response.json()
    return {
      transcript: extractDeepgramTranscript(payload),
      latencyMs: Math.max(0, now() - startedAt),
      provider: "deepgram"
    }
  } finally {
    deadline.cleanup()
  }
}

export const transcribeWithGemini = async (
  wavBytes: Uint8Array,
  options: { apiKey: string; model: string },
  signal: AbortSignal,
  deps: ProviderDeps = {}
): Promise<SttResult> => {
  const fetchImpl = deps.fetchImpl ?? fetch
  const now = deps.now ?? (() => Date.now())
  const startedAt = now()

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(options.model)}:generateContent`
  const deadline = withDeadlineSignal(signal, deps.sttTimeoutMs ?? DEFAULT_STT_TIMEOUT_MS)
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // 透過 header 傳遞金鑰，避免錯誤追蹤或代理記錄到網址列 query string。
        "x-goog-api-key": options.apiKey
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: GEMINI_STT_PROMPT },
              { inline_data: { mime_type: "audio/wav", data: bytesToBase64(wavBytes) } }
            ]
          }
        ],
        generationConfig: {
          thinkingConfig: { thinkingBudget: 0 },
          maxOutputTokens: 256
        }
      }),
      signal: deadline.signal
    })
    if (!response.ok) {
      throw new Error(`gemini_stt_http_${response.status}`)
    }
    const payload: unknown = await response.json()
    return {
      transcript: extractFirstGeminiText(payload),
      latencyMs: Math.max(0, now() - startedAt),
      provider: "gemini"
    }
  } finally {
    deadline.cleanup()
  }
}

export const streamGeminiReply = async (
  options: { apiKey: string; model: string; maxOutputTokens?: number },
  systemInstruction: string,
  history: ChatTurn[],
  userText: string,
  onDelta: (delta: string) => void,
  signal: AbortSignal,
  deps: ProviderDeps = {}
): Promise<LlmStreamResult> => {
  const fetchImpl = deps.fetchImpl ?? fetch
  const now = deps.now ?? (() => Date.now())
  const startedAt = now()

  const contents = [
    ...history.map((turn) => ({
      role: turn.role === "bot" ? "model" : "user",
      parts: [{ text: turn.content }]
    })),
    {
      role: "user",
      parts: [{ text: userText }]
    }
  ]

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(options.model)}:streamGenerateContent?alt=sse`
  const deadline = withDeadlineSignal(signal, deps.llmTimeoutMs ?? DEFAULT_LLM_TIMEOUT_MS)
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": options.apiKey
      },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemInstruction }] },
        contents,
        generationConfig: {
          // 關閉 Flash-Lite 思考預算以壓低首字延遲（TTFT），符合語音通話 2–4 秒目標。
          thinkingConfig: { thinkingBudget: 0 },
          maxOutputTokens: options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
        }
      }),
      signal: deadline.signal
    })
    if (!response.ok) {
      throw new Error(`gemini_llm_http_${response.status}`)
    }

    const decoder = new TextDecoder()
    let sseBuffer = ""
    let fullText = ""
    let ttftMs: number | null = null

    const consume = (chunkText: string, flush: boolean) => {
      sseBuffer += chunkText
      const parsed = parseGeminiSseChunk(sseBuffer, flush)
      sseBuffer = parsed.rest
      for (const delta of parsed.texts) {
        if (ttftMs === null) ttftMs = Math.max(0, now() - startedAt)
        fullText += delta
        onDelta(delta)
      }
    }

    if (response.body) {
      const reader = response.body.getReader()
      try {
        while (true) {
          if (deadline.signal.aborted) {
            await reader.cancel().catch(() => {})
            throw new Error("gemini_llm_aborted")
          }
          const { done, value } = await reader.read()
          if (done) break
          if (value) consume(decoder.decode(value, { stream: true }), false)
        }
        consume(decoder.decode(), true)
      } finally {
        reader.releaseLock()
      }
    } else {
      consume(await response.text(), true)
    }

    return {
      fullText,
      ttftMs,
      latencyMs: Math.max(0, now() - startedAt),
      model: options.model
    }
  } finally {
    deadline.cleanup()
  }
}

export const streamAzureTts = async (
  text: string,
  options: { apiKey: string; region: string; voiceName: string },
  callbacks: TtsStreamCallbacks,
  signal: AbortSignal,
  deps: ProviderDeps = {}
): Promise<TtsStreamResult> => {
  const region = options.region.trim()
  // 防護設定錯誤造成的 hostname 注入或非預期連線目標。
  if (!AZURE_REGION_PATTERN.test(region)) {
    throw new Error("azure_tts_invalid_region")
  }
  const fetchImpl = deps.fetchImpl ?? fetch
  const now = deps.now ?? (() => Date.now())
  const startedAt = now()

  const url = `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`
  const deadline = withDeadlineSignal(signal, deps.ttsTimeoutMs ?? DEFAULT_TTS_TIMEOUT_MS)
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Ocp-Apim-Subscription-Key": options.apiKey,
        "Content-Type": "application/ssml+xml",
        "X-Microsoft-OutputFormat": "raw-24khz-16bit-mono-pcm",
        "User-Agent": "field-of-blooms-v2"
      },
      body: buildAzureSsml(text, options.voiceName),
      signal: deadline.signal
    })
    if (!response.ok) {
      throw new Error(`azure_tts_http_${response.status}`)
    }
    return await streamPcmBody(response, callbacks, startedAt, now, "azure", deadline.signal)
  } finally {
    deadline.cleanup()
  }
}

export const streamElevenLabsTts = async (
  text: string,
  options: { apiKey: string; voiceId: string; modelId: string },
  callbacks: TtsStreamCallbacks,
  signal: AbortSignal,
  deps: ProviderDeps = {}
): Promise<TtsStreamResult> => {
  const fetchImpl = deps.fetchImpl ?? fetch
  const now = deps.now ?? (() => Date.now())
  const startedAt = now()

  const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(options.voiceId)}/stream?output_format=pcm_24000`
  const deadline = withDeadlineSignal(signal, deps.ttsTimeoutMs ?? DEFAULT_TTS_TIMEOUT_MS)
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "xi-api-key": options.apiKey,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        text,
        model_id: options.modelId
      }),
      signal: deadline.signal
    })
    if (!response.ok) {
      throw new Error(`elevenlabs_tts_http_${response.status}`)
    }
    return await streamPcmBody(response, callbacks, startedAt, now, "elevenlabs", deadline.signal)
  } finally {
    deadline.cleanup()
  }
}

export const streamGeminiTts = async (
  text: string,
  options: { apiKey: string; model: string; voiceName: string },
  callbacks: TtsStreamCallbacks,
  signal: AbortSignal,
  deps: ProviderDeps = {}
): Promise<TtsStreamResult> => {
  const fetchImpl = deps.fetchImpl ?? fetch
  const now = deps.now ?? (() => Date.now())
  const startedAt = now()

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(options.model)}:streamGenerateContent?alt=sse`
  const deadline = withDeadlineSignal(signal, deps.ttsTimeoutMs ?? DEFAULT_TTS_TIMEOUT_MS)
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // 透過 header 傳遞金鑰，避免錯誤追蹤或代理記錄到網址列 query string。
        "x-goog-api-key": options.apiKey
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: options.voiceName } }
          }
        }
      }),
      signal: deadline.signal
    })
    if (!response.ok) {
      throw new Error(`gemini_tts_http_${response.status}`)
    }

    const chunker = createEvenBytePcmChunker()
    const decoder = new TextDecoder()
    let sseBuffer = ""
    let totalBytes = 0
    let ttfbMs: number | null = null

    const emitAudioBase64 = (b64: string) => {
      let raw: Uint8Array
      try {
        raw = base64ToBytes(b64)
      } catch {
        throw new Error("gemini_tts_invalid_audio")
      }
      const aligned = chunker.push(raw)
      if (aligned.length === 0) return
      if (ttfbMs === null) {
        ttfbMs = Math.max(0, now() - startedAt)
        callbacks.onFirstChunk?.(ttfbMs)
      }
      totalBytes += aligned.length
      callbacks.onPcmChunk(aligned)
    }

    const consume = (chunkText: string, flush: boolean) => {
      sseBuffer += chunkText
      const parsed = parseGeminiAudioSseChunk(sseBuffer, flush)
      sseBuffer = parsed.rest
      for (const b64 of parsed.audioBase64Chunks) {
        emitAudioBase64(b64)
      }
    }

    if (response.body) {
      const reader = response.body.getReader()
      try {
        while (true) {
          if (deadline.signal.aborted) {
            await reader.cancel().catch(() => {})
            throw new Error("gemini_tts_aborted")
          }
          const { done, value } = await reader.read()
          if (done) break
          if (value) consume(decoder.decode(value, { stream: true }), false)
        }
        consume(decoder.decode(), true)
      } finally {
        reader.releaseLock()
      }
    } else {
      consume(await response.text(), true)
    }

    chunker.flush()
    return {
      totalBytes,
      ttfbMs,
      latencyMs: Math.max(0, now() - startedAt),
      provider: "gemini"
    }
  } finally {
    deadline.cleanup()
  }
}

export const createPipelineProviderClient = (
  env: Partial<Env>,
  config: PipelineConfig,
  deps: ProviderDeps = {}
): PipelineProviderClient => ({
  transcribe(wav16k, signal) {
    if (config.sttProvider === "deepgram") {
      return transcribeWithDeepgram(
        wav16k,
        {
          apiKey: env.DEEPGRAM_API_KEY?.trim() ?? "",
          model: config.sttModel,
          language: config.sttLanguage
        },
        signal,
        deps
      )
    }
    return transcribeWithGemini(
      wav16k,
      {
        apiKey: env.GEMINI_API_KEY?.trim() ?? "",
        model: config.sttModel
      },
      signal,
      deps
    )
  },
  streamReply(systemInstruction, history, userText, onDelta, signal) {
    return streamGeminiReply(
      {
        apiKey: env.GEMINI_API_KEY?.trim() ?? "",
        model: config.llmModel
      },
      systemInstruction,
      history,
      userText,
      onDelta,
      signal,
      deps
    )
  },
  streamTts(text, callbacks, signal) {
    if (config.ttsProvider === "azure") {
      return streamAzureTts(
        text,
        {
          apiKey: env.AZURE_SPEECH_KEY?.trim() ?? "",
          region: env.AZURE_SPEECH_REGION?.trim() ?? "",
          voiceName: config.ttsVoice
        },
        callbacks,
        signal,
        deps
      )
    }
    if (config.ttsProvider === "gemini") {
      return streamGeminiTts(
        text,
        {
          apiKey: env.GEMINI_API_KEY?.trim() ?? "",
          model: config.ttsModel,
          voiceName: config.ttsVoice
        },
        callbacks,
        signal,
        deps
      )
    }
    return streamElevenLabsTts(
      text,
      {
        apiKey: env.ELEVENLABS_API_KEY?.trim() ?? "",
        voiceId: config.ttsVoice,
        modelId: config.ttsModel
      },
      callbacks,
      signal,
      deps
    )
  }
})
