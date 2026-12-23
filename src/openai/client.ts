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

const requestOpenAi = (
  prompt: string,
  apiKey: string,
  model: string,
  signal: AbortSignal,
  maxOutputTokens: number
): Promise<Response> =>
  fetch(ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      max_completion_tokens: maxOutputTokens
    }),
    signal
  })

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export const callOpenAi = async (
  prompt: string,
  apiKey: string,
  model: string = DEFAULT_MODEL,
  options: OpenAiCallOptions = {}
): Promise<string | null> => {
  const maxOutputTokens = options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), OPENAI_TIMEOUT_MS)

  try {
    let response = await requestOpenAi(prompt, apiKey, model, controller.signal, maxOutputTokens)

    for (
      let attempt = 0;
      attempt < MAX_RETRIES && !response.ok && RETRYABLE_STATUSES.includes(response.status);
      attempt++
    ) {
      safeLog({ type: "openai_retry", status: response.status })
      await wait(RETRY_DELAY_MS)
      response = await requestOpenAi(prompt, apiKey, model, controller.signal, maxOutputTokens)
    }

    if (!response.ok) {
      safeLog({ type: "openai_api_error", status: response.status })
      return null
    }

    const data = (await response.json()) as OpenAiChatCompletionResponse
    const text = data.choices?.[0]?.message?.content
    const usage = data.usage

    if (usage) {
      safeLog({ type: "openai_usage", detail: options.logLabel, status: usage.total_tokens })
    }

    if (!text) {
      safeLog({ type: "openai_empty_response", detail: data.choices?.[0]?.finish_reason })
    }

    return text ?? null
  } catch (error) {
    const isAbort = error instanceof Error && error.name === "AbortError"
    safeLog({ type: isAbort ? "openai_timeout" : "openai_fetch_error" })
    return null
  } finally {
    clearTimeout(timeout)
  }
}
