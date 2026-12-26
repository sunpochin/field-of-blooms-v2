// 檔案用途：封裝 Google Gemini generateContent 與 TTS 語音合成 API 呼叫、逾時中斷與 429/503 重試。
// 所在層：src/gemini；隔離外部 Gemini REST 格式，確保不將對話原文寫入日誌。
// 主要關聯：src/domain/chat.ts、src/voice/tts.ts 與 evals/。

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
  thinkingBudget?: number
}

const geminiUrl = (model: string, apiKey: string) =>
  `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// 統一封裝 15 秒 AbortController 逾時與例外日誌，避免文字與 TTS 兩條路徑重複樣板。
const withGeminiTimeout = async <T>(
  logPrefix: "gemini" | "gemini_tts",
  work: (signal: AbortSignal) => Promise<T | null>
): Promise<T | null> => {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS)
  try {
    return await work(controller.signal)
  } catch (error) {
    const isAbort = error instanceof Error && error.name === "AbortError"
    safeLog({ type: isAbort ? `${logPrefix}_timeout` : `${logPrefix}_fetch_error` })
    return null
  } finally {
    clearTimeout(timeout)
  }
}

// TTS 專用：回傳 base64 PCM（24kHz mono 16-bit）；失敗回 null 由呼叫端退回純文字。
export const callGeminiTts = (
  text: string,
  apiKey: string,
  model: string,
  voiceName: string
): Promise<string | null> =>
  withGeminiTimeout("gemini_tts", async (signal) => {
    const response = await fetch(geminiUrl(model, apiKey), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } }
        }
      }),
      signal
    })
    if (!response.ok) {
      safeLog({ type: "gemini_tts_error", status: response.status })
      return null
    }
    const data = (await response.json()) as {
      candidates?: { content?: { parts?: { inlineData?: { data?: string } }[] } }[]
    }
    const b64 = data.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data
    if (!b64) safeLog({ type: "gemini_tts_empty_response" })
    return b64 ?? null
  })

export const callGemini = (
  prompt: string,
  apiKey: string,
  model: string = DEFAULT_MODEL,
  inlineDataPart?: GeminiInlineDataPart,
  options: GeminiCallOptions = {}
): Promise<string | null> =>
  withGeminiTimeout("gemini", async (signal) => {
    const parts: unknown[] = [{ text: prompt }]
    if (inlineDataPart) {
      parts.push({
        inline_data: { mime_type: inlineDataPart.mimeType, data: inlineDataPart.base64Data }
      })
    }
    const body = JSON.stringify({
      contents: [{ parts }],
      generationConfig: {
        ...(options.thinkingBudget !== undefined
          ? { thinkingConfig: { thinkingBudget: options.thinkingBudget } }
          : {}),
        maxOutputTokens: options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
      }
    })
    const send = () =>
      fetch(geminiUrl(model, apiKey), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal
      })

    let response = await send()
    for (
      let attempt = 0;
      attempt < MAX_RETRIES && !response.ok && RETRYABLE_STATUSES.includes(response.status);
      attempt++
    ) {
      safeLog({ type: "gemini_retry", status: response.status })
      await wait(RETRY_DELAY_MS)
      response = await send()
    }
    if (!response.ok) {
      safeLog({ type: "gemini_api_error", status: response.status })
      return null
    }

    const data = (await response.json()) as GeminiGenerateContentResponse
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text
    if (data.usageMetadata) {
      // 只記 token 數與任務標籤，嚴禁記錄長輩對話原文。
      safeLog({
        type: "gemini_usage",
        detail: options.logLabel,
        status: data.usageMetadata.totalTokenCount
      })
    }
    if (!text)
      safeLog({ type: "gemini_empty_response", detail: data.candidates?.[0]?.finishReason })
    return text ?? null
  })
