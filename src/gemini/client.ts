import type { GeminiGenerateContentResponse } from "./types"
import { safeLog } from "../privacy/logGuard"

const DEFAULT_MODEL = "gemini-2.5-flash-lite"
const GEMINI_TIMEOUT_MS = 15000
const RETRYABLE_STATUSES = [429, 503]
const RETRY_DELAY_MS = 500
const MAX_RETRIES = 2
const DEFAULT_MAX_OUTPUT_TOKENS = 1024

export interface GeminiInlineDataPart {
  mimeType: string
  base64Data: string
}

export interface GeminiCallOptions {
  maxOutputTokens?: number
  logLabel?: string
  // 0 = 關閉思考（轉逐字稿這種機械任務用）；不給 = 交給模型動態決定（聊天品質優先）
  thinkingBudget?: number
}

const requestGemini = (
  endpoint: string,
  prompt: string,
  signal: AbortSignal,
  inlineDataPart?: GeminiInlineDataPart,
  options: GeminiCallOptions = {}
): Promise<Response> => {
  const parts: unknown[] = [{ text: prompt }]
  if (inlineDataPart) {
    parts.push({
      inline_data: { mime_type: inlineDataPart.mimeType, data: inlineDataPart.base64Data }
    })
  }

  return fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts }],
      generationConfig: {
        ...(options.thinkingBudget !== undefined
          ? { thinkingConfig: { thinkingBudget: options.thinkingBudget } }
          : {}),
        maxOutputTokens: options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
      }
    }),
    signal
  })
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

// TTS 專用：回傳 base64 PCM（24kHz mono 16-bit）。失敗回 null，呼叫端退回純文字。
export const callGeminiTts = async (
  text: string,
  apiKey: string,
  model: string,
  voiceName: string
): Promise<string | null> => {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS)

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } }
        }
      }),
      signal: controller.signal
    })

    if (!response.ok) {
      safeLog({ type: "gemini_tts_error", status: response.status })
      return null
    }

    const data = (await response.json()) as {
      candidates?: { content?: { parts?: { inlineData?: { data?: string } }[] } }[]
    }
    const b64 = data.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data
    if (!b64) {
      safeLog({ type: "gemini_tts_empty_response" })
      return null
    }
    return b64
  } catch (error) {
    const isAbort = error instanceof Error && error.name === "AbortError"
    safeLog({ type: isAbort ? "gemini_tts_timeout" : "gemini_tts_fetch_error" })
    return null
  } finally {
    clearTimeout(timeout)
  }
}

export const callGemini = async (
  prompt: string,
  apiKey: string,
  model: string = DEFAULT_MODEL,
  inlineDataPart?: GeminiInlineDataPart,
  options: GeminiCallOptions = {}
): Promise<string | null> => {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS)

  try {
    let response = await requestGemini(endpoint, prompt, controller.signal, inlineDataPart, options)

    for (
      let attempt = 0;
      attempt < MAX_RETRIES && !response.ok && RETRYABLE_STATUSES.includes(response.status);
      attempt++
    ) {
      safeLog({ type: "gemini_retry", status: response.status })
      await wait(RETRY_DELAY_MS)
      response = await requestGemini(endpoint, prompt, controller.signal, inlineDataPart, options)
    }

    if (!response.ok) {
      safeLog({ type: "gemini_api_error", status: response.status })
      return null
    }

    const data = (await response.json()) as GeminiGenerateContentResponse
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text
    const usage = data.usageMetadata

    if (usage) {
      // 只記 token 數和任務類型，不把媽媽的對話內容寫進 production logs。
      safeLog({ type: "gemini_usage", detail: options.logLabel, status: usage.totalTokenCount })
    }

    if (!text) {
      safeLog({ type: "gemini_empty_response", detail: data.candidates?.[0]?.finishReason })
    }

    return text ?? null
  } catch (error) {
    const isAbort = error instanceof Error && error.name === "AbortError"
    safeLog({ type: isAbort ? "gemini_timeout" : "gemini_fetch_error" })
    return null
  } finally {
    clearTimeout(timeout)
  }
}
