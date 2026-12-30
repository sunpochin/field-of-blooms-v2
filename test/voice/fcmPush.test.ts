// 檔案用途：驗證 FCM HTTP v1 高優先推播模組的 RS256 JWT 簽章、OAuth2 token 快取、data-only 格式與失效 token 分類。
// 所在層：test/voice；以 Web Crypto 動態產生 RSA 金鑰與 mock fetch 進行純單元測試。
// 主要關聯：src/voice/fcmPush.ts。

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import type { Env } from "../../src/config/env"
import {
  buildFcmIncomingCallMessage,
  clearFcmTokenCache,
  createGoogleServiceAccountJwt,
  getFcmAccessToken,
  hasFcmConfig,
  sendFcmIncomingCallPush
} from "../../src/voice/fcmPush"

const toPem = (buffer: ArrayBuffer, label: string): string => {
  const bytes = new Uint8Array(buffer)
  let binary = ""
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0)
  }
  const base64 = btoa(binary)
  const lines = base64.match(/.{1,64}/g) ?? []
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----`
}

const decodeBase64UrlJson = (segment: string): Record<string, unknown> => {
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/")
  const normalized = padded.padEnd(Math.ceil(padded.length / 4) * 4, "=")
  return JSON.parse(atob(normalized)) as Record<string, unknown>
}

const decodeBase64UrlBytes = (segment: string): Uint8Array => {
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/")
  const normalized = padded.padEnd(Math.ceil(padded.length / 4) * 4, "=")
  const binary = atob(normalized)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

let testPrivateKeyPem = ""
let testPublicKey: CryptoKey

beforeAll(async () => {
  // 測試期間動態產生 RSA 金鑰，確保 repository 不會出現任何靜態私鑰字串。
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256"
    },
    true,
    ["sign", "verify"]
  )
  // Workers 型別定義中 generateKey 與 exportKey 為聯集型別，改以執行期窄化取代 as 斷言。
  if (!("privateKey" in pair)) {
    throw new Error("Expected RSA CryptoKeyPair")
  }
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", pair.privateKey)
  if (!(pkcs8 instanceof ArrayBuffer)) {
    throw new Error("Expected PKCS#8 ArrayBuffer")
  }
  testPrivateKeyPem = toPem(pkcs8, "PRIVATE KEY")
  testPublicKey = pair.publicKey
})

afterEach(() => {
  clearFcmTokenCache()
  vi.restoreAllMocks()
})

const makeFcmEnv = (overrides: Partial<Env> = {}): Env =>
  ({
    FCM_PROJECT_ID: "test-bloom-project",
    FCM_CLIENT_EMAIL: "firebase-adminsdk@test-bloom-project.iam.gserviceaccount.com",
    FCM_PRIVATE_KEY: testPrivateKeyPem.replace(/\n/g, "\\n"),
    ...overrides
  }) as unknown as Env

describe("fcmPush", () => {
  it("reports config readiness accurately", () => {
    expect(hasFcmConfig(makeFcmEnv())).toBe(true)
    expect(hasFcmConfig(makeFcmEnv({ FCM_PRIVATE_KEY: "" }))).toBe(false)
    expect(hasFcmConfig(makeFcmEnv({ FCM_PROJECT_ID: undefined }))).toBe(false)
  })

  it("signs a verifiable RS256 Google Service Account JWT including escaped newlines", async () => {
    const escapedPem = testPrivateKeyPem.replace(/\n/g, "\\n")
    const nowSec = 1_767_000_000
    const jwt = await createGoogleServiceAccountJwt(
      "firebase-adminsdk@test-bloom-project.iam.gserviceaccount.com",
      escapedPem,
      nowSec
    )
    const parts = jwt.split(".")
    expect(parts).toHaveLength(3)

    const header = decodeBase64UrlJson(parts[0]!)
    const payload = decodeBase64UrlJson(parts[1]!)
    expect(header).toEqual({ alg: "RS256", typ: "JWT" })
    expect(payload).toEqual({
      iss: "firebase-adminsdk@test-bloom-project.iam.gserviceaccount.com",
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: "https://oauth2.googleapis.com/token",
      iat: nowSec,
      exp: nowSec + 3600
    })

    const verified = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      testPublicKey,
      decodeBase64UrlBytes(parts[2]!),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
    )
    expect(verified).toBe(true)
  })

  it("caches OAuth2 access token for 50 minutes and refreshes after expiry", async () => {
    let callCount = 0
    const fetchMock = vi.fn(async () => {
      callCount++
      return new Response(JSON.stringify({ access_token: `oauth-token-${callCount}` }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      })
    })

    const env = makeFcmEnv()
    const t0 = 1_767_000_000_000
    const token1 = await getFcmAccessToken(env, { fetchImpl: fetchMock, nowMs: () => t0 })
    const token2 = await getFcmAccessToken(env, {
      fetchImpl: fetchMock,
      nowMs: () => t0 + 49 * 60 * 1000
    })
    const token3 = await getFcmAccessToken(env, {
      fetchImpl: fetchMock,
      nowMs: () => t0 + 51 * 60 * 1000
    })

    expect(token1).toBe("oauth-token-1")
    expect(token2).toBe("oauth-token-1")
    expect(token3).toBe("oauth-token-2")
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("builds high-priority data-only FCM incoming_call payload without notification key", () => {
    const msg = buildFcmIncomingCallMessage("fcm-token-123", {
      callId: "call-001",
      householdId: 2,
      reason: "每日大廳散步關心",
      ringTimeoutMs: 90_000
    })

    expect("notification" in msg.message).toBe(false)
    expect(msg.message.android).toEqual({ priority: "HIGH", ttl: "60s" })
    expect(msg.message.data).toEqual({
      type: "incoming_call",
      callId: "call-001",
      householdId: "2",
      callerName: "小花田",
      reason: "每日大廳散步關心",
      ringTimeoutMs: "90000"
    })
  })

  it("returns zeroed stats without calling fetch when FCM env is missing", async () => {
    const fetchMock = vi.fn()
    const result = await sendFcmIncomingCallPush(
      makeFcmEnv({ FCM_PROJECT_ID: undefined }),
      ["token-a-12345678901234567890123456"],
      { callId: "c-1", householdId: 1, reason: "測試" },
      { fetchImpl: fetchMock }
    )
    expect(result).toEqual({ sent: 0, sentTokens: [], invalidTokens: [], failed: 0 })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("classifies mixed FCM HTTP v1 responses without logging secrets or tokens", async () => {
    const okToken = "fcm_ok_token_123456789012345678901234567890"
    const unregisteredToken = "fcm_unregistered_1234567890123456789012345"
    const invalidToken = "fcm_invalid_12345678901234567890123456789"
    const failedToken = "fcm_failed_123456789012345678901234567890"
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({ access_token: "secret-oauth-access-token" }), {
          status: 200
        })
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { message?: { token?: string } }
      const token = body.message?.token
      if (token === okToken) {
        return new Response(JSON.stringify({ name: "projects/p/messages/1" }), { status: 200 })
      }
      if (token === unregisteredToken) {
        return new Response(
          JSON.stringify({
            error: {
              status: "NOT_FOUND",
              details: [{ errorCode: "UNREGISTERED" }]
            }
          }),
          { status: 404 }
        )
      }
      if (token === invalidToken) {
        return new Response(
          JSON.stringify({
            error: {
              status: "INVALID_ARGUMENT",
              message: "The registration token is not a valid FCM registration token"
            }
          }),
          { status: 400 }
        )
      }
      return new Response("server error", { status: 500 })
    })

    const result = await sendFcmIncomingCallPush(
      makeFcmEnv(),
      [okToken, unregisteredToken, invalidToken, failedToken],
      { callId: "call-xyz", householdId: 1, reason: "問候" },
      { fetchImpl: fetchMock }
    )

    expect(result.sent).toBe(1)
    expect(result.sentTokens).toEqual([okToken])
    expect(result.failed).toBe(1)
    expect(result.invalidTokens.sort()).toEqual([unregisteredToken, invalidToken].sort())

    const logged = logSpy.mock.calls.map((c) => String(c[0])).join("\n")
    expect(logged).toContain("fcm_incoming_call_push")
    expect(logged).not.toContain("secret-oauth-access-token")
    expect(logged).not.toContain(okToken)
    expect(logged).not.toContain(unregisteredToken)
    expect(logged).not.toContain("BEGIN PRIVATE KEY")
  })
})
