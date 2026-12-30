// 檔案用途：封裝 OpenAI Chat Completions API 呼叫、逾時中斷與 429/503 重試，保留供 evals/ 跨模型評測使用。
// 所在層：src/openai；隔離外部 OpenAI REST 介面，確保不將對話內容寫入日誌。
// 主要關聯：src/domain/chat.ts 與 evals/。

import { safeLog } from "../privacy/logGuard"

const DEFAULT_MODEL = "gpt-5.4-mini"
const OPENAI_TIMEOUT_MS = 15000
const RETRYABLE_STATUSES = [429, 503]
const RETRY_DELAY_MS = 500
const MAX_RETRIES = 2
const DEFAULT_MAX_OUTPUT_TOKENS = 1024
const ENDPOINT = "https://api.openai.com/v1/chat/completions"

export interface OpenAiCallOptions {
  maxOutputTokens?: number
  logLabel?: string
}

interface OpenAiChatCompletionResponse {
  choices?: { message?: { content?: string }; finish_reason?: string }[]
  usage?: { total_tokens?: number }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export const callOpenAi = async (
  prompt: string,
  apiKey: string,
  model: string = DEFAULT_MODEL,
  options: OpenAiCallOptions = {}
): Promise<string | null> => {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), OPENAI_TIMEOUT_MS)
  const body = JSON.stringify({
    model,
    messages: [{ role: "user", content: prompt }],
    max_completion_tokens: options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
  })
  const send = () =>
    fetch(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body,
      signal: controller.signal
    })

  try {
    let response = await send()
    for (
      let attempt = 0;
      attempt < MAX_RETRIES && !response.ok && RETRYABLE_STATUSES.includes(response.status);
      attempt++
    ) {
      safeLog({ type: "openai_retry", status: response.status })
      await wait(RETRY_DELAY_MS)
      response = await send()
    }
    if (!response.ok) {
      safeLog({ type: "openai_api_error", status: response.status })
      return null
    }

    const data = (await response.json()) as OpenAiChatCompletionResponse
    const text = data.choices?.[0]?.message?.content
    if (data.usage) {
      safeLog({ type: "openai_usage", detail: options.logLabel, status: data.usage.total_tokens })
    }
    if (!text) safeLog({ type: "openai_empty_response", detail: data.choices?.[0]?.finish_reason })
    return text ?? null
  } catch (error) {
    const isAbort = error instanceof Error && error.name === "AbortError"
    safeLog({ type: isAbort ? "openai_timeout" : "openai_fetch_error" })
    return null
  } finally {
    clearTimeout(timeout)
  }
}
