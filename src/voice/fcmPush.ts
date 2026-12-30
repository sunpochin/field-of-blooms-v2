// 檔案用途：使用 Web Crypto RS256 簽署 Google Service Account JWT，透過 FCM HTTP v1 發送高優先 data-only 來電喚醒推播。
// 所在層：src/voice；供 Wave 2 整合層與單元測試呼叫，負責憑證交換快取與失效 token 分類。
// 主要關聯：src/config/env.ts、src/privacy/logGuard.ts、src/db/repo.ts。

import type { Env } from "../config/env"
import { safeLog } from "../privacy/logGuard"

const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token"
const FCM_MESSAGING_SCOPE = "https://www.googleapis.com/auth/firebase.messaging"
const DEFAULT_CALLER_NAME = "小花田"
const DEFAULT_RING_TIMEOUT_MS = 90_000
// Google OAuth2 access token 有效期為 60 分鐘；提前 10 分鐘換發避免臨界過期導致來電失敗。
const ACCESS_TOKEN_CACHE_TTL_MS = 50 * 60 * 1000
const JWT_EXPIRES_IN_SEC = 3600
// 為 OAuth 與 FCM 外部請求加上硬超時，避免第三方端點卡頓拖垮 LINE webhook 回覆或排程 Queue ack。
const DEFAULT_FCM_REQUEST_TIMEOUT_MS = 5_000

const fetchWithTimeout = async (
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs = DEFAULT_FCM_REQUEST_TIMEOUT_MS
): Promise<Response> => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

const utf8Encoder = new TextEncoder()

interface CachedAccessToken {
  cacheKey: string
  token: string
  expiresAtMs: number
}

let cachedAccessToken: CachedAccessToken | null = null

export interface FcmPushDeps {
  fetchImpl?: typeof fetch
  nowMs?: () => number
}

export interface FcmIncomingCallPayload {
  callId: string
  householdId: number
  reason: string
  callerName?: string
  ringTimeoutMs?: number
}

export interface FcmPushResult {
  sent: number
  sentTokens: string[]
  invalidTokens: string[]
  failed: number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const bytesToBase64Url = (bytes: Uint8Array): string => {
  let binary = ""
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0)
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")
}

const jsonToBase64Url = (value: unknown): string =>
  bytesToBase64Url(utf8Encoder.encode(JSON.stringify(value)))

export const hasFcmConfig = (env: Env): boolean =>
  Boolean(env.FCM_PROJECT_ID?.trim() && env.FCM_CLIENT_EMAIL?.trim() && env.FCM_PRIVATE_KEY?.trim())

export const clearFcmTokenCache = (): void => {
  cachedAccessToken = null
}

// 兼容 wrangler secret 貼上時常見的字面 \n 跳脫與真實換行，並剝除 PEM 頭尾標記解碼為 PKCS#8 DER bytes。
export const parsePemPrivateKey = (pem: string): ArrayBuffer => {
  const normalized = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, "")
    .replace(/-----END [A-Z0-9 ]+-----/g, "")
    .replace(/\s+/g, "")
  if (!normalized) {
    throw new Error("Empty FCM private key")
  }
  const binary = atob(normalized)
  const buffer = new ArrayBuffer(binary.length)
  const bytes = new Uint8Array(buffer)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return buffer
}

export const createGoogleServiceAccountJwt = async (
  clientEmail: string,
  privateKeyPem: string,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<string> => {
  const headerB64 = jsonToBase64Url({ alg: "RS256", typ: "JWT" })
  const payloadB64 = jsonToBase64Url({
    iss: clientEmail,
    scope: FCM_MESSAGING_SCOPE,
    aud: GOOGLE_OAUTH_TOKEN_URL,
    iat: nowSec,
    exp: nowSec + JWT_EXPIRES_IN_SEC
  })
  const signingInput = `${headerB64}.${payloadB64}`

  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    parsePemPrivateKey(privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  )
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    utf8Encoder.encode(signingInput)
  )
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(signature))}`
}

export const getFcmAccessToken = async (env: Env, deps: FcmPushDeps = {}): Promise<string> => {
  const projectId = env.FCM_PROJECT_ID?.trim()
  const clientEmail = env.FCM_CLIENT_EMAIL?.trim()
  const privateKey = env.FCM_PRIVATE_KEY?.trim()
  if (!projectId || !clientEmail || !privateKey) {
    throw new Error("FCM credentials are not fully configured")
  }

  const nowMs = deps.nowMs?.() ?? Date.now()
  // 以 projectId + clientEmail 區隔快取鍵，避免多專案或測試切換憑證時誤用舊 token。
  const cacheKey = `${projectId}:${clientEmail}`
  if (
    cachedAccessToken &&
    cachedAccessToken.cacheKey === cacheKey &&
    cachedAccessToken.expiresAtMs > nowMs
  ) {
    return cachedAccessToken.token
  }

  const fetchImpl = deps.fetchImpl ?? fetch
  const assertion = await createGoogleServiceAccountJwt(
    clientEmail,
    privateKey,
    Math.floor(nowMs / 1000)
  )
  const form = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion
  })
  const response = await fetchWithTimeout(fetchImpl, GOOGLE_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString()
  })
  if (!response.ok) {
    throw new Error(`OAuth token exchange failed with status ${response.status}`)
  }

  const json: unknown = await response.json()
  if (!isRecord(json) || typeof json.access_token !== "string" || !json.access_token.trim()) {
    throw new Error("OAuth token response missing access_token")
  }

  const token = json.access_token.trim()
  cachedAccessToken = {
    cacheKey,
    token,
    expiresAtMs: nowMs + ACCESS_TOKEN_CACHE_TTL_MS
  }
  return token
}

const isInvalidTokenError = (status: number, rawBody: string): boolean => {
  if (status === 404) return true
  if (status !== 400) return false
  let parsed: unknown = null
  try {
    parsed = JSON.parse(rawBody)
  } catch {
    return /UNREGISTERED|not a valid FCM registration token/i.test(rawBody)
  }
  if (!isRecord(parsed) || !isRecord(parsed.error)) return false
  const message = typeof parsed.error.message === "string" ? parsed.error.message : ""
  const statusText = typeof parsed.error.status === "string" ? parsed.error.status : ""
  if (statusText === "UNREGISTERED") return true
  if (/not a valid FCM registration token/i.test(message)) return true
  const details = Array.isArray(parsed.error.details) ? parsed.error.details : []
  for (const detail of details) {
    if (isRecord(detail) && detail.errorCode === "UNREGISTERED") return true
    if (
      isRecord(detail) &&
      detail.errorCode === "INVALID_ARGUMENT" &&
      /registration token/i.test(message)
    ) {
      return true
    }
  }
  return false
}

export const buildFcmIncomingCallMessage = (
  deviceToken: string,
  payload: FcmIncomingCallPayload
) => ({
  message: {
    token: deviceToken,
    // 刻意不帶 notification 欄位：Android 在背景或鎖螢幕時只有純 data-only 高優先訊息會保證呼叫 onMessageReceived 喚醒全螢幕來電。
    data: {
      type: "incoming_call",
      callId: payload.callId,
      householdId: String(payload.householdId),
      callerName: payload.callerName?.trim() || DEFAULT_CALLER_NAME,
      reason: payload.reason,
      ringTimeoutMs: String(payload.ringTimeoutMs ?? DEFAULT_RING_TIMEOUT_MS)
    },
    android: {
      priority: "HIGH",
      ttl: "60s"
    }
  }
})

export const sendFcmIncomingCallPush = async (
  env: Env,
  tokens: string[],
  payload: FcmIncomingCallPayload,
  deps: FcmPushDeps = {}
): Promise<FcmPushResult> => {
  if (!hasFcmConfig(env) || tokens.length === 0) {
    return { sent: 0, sentTokens: [], invalidTokens: [], failed: 0 }
  }

  const projectId = env.FCM_PROJECT_ID?.trim() ?? ""
  const fetchImpl = deps.fetchImpl ?? fetch
  const accessToken = await getFcmAccessToken(env, deps)
  const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`

  let sent = 0
  let failed = 0
  const sentTokens: string[] = []
  const invalidTokens: string[] = []

  await Promise.all(
    tokens.map(async (deviceToken) => {
      try {
        const res = await fetchWithTimeout(fetchImpl, endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify(buildFcmIncomingCallMessage(deviceToken, payload))
        })
        if (res.ok) {
          sent++
          sentTokens.push(deviceToken)
          return
        }
        const errText = await res.text()
        if (isInvalidTokenError(res.status, errText)) {
          invalidTokens.push(deviceToken)
        } else {
          failed++
        }
      } catch {
        failed++
      }
    })
  )

  // 只記錄統計數量，嚴禁印出私鑰、JWT、access token 或完整 device_token。
  safeLog({
    type: "fcm_incoming_call_push",
    status: sent,
    detail: `invalid=${invalidTokens.length},failed=${failed}`
  })
  return { sent, sentTokens, invalidTokens, failed }
}
