// 檔案用途：提供客廳平板即時語音通話頁（/call）、配對驗證（POST /call/auth）、PWA Manifest、WebSocket 升級路由（/call/ws）與行動裝置推播註冊／拒接 API。
// 所在層：src/routes；掛載於 Hono 主入口並轉交給 VOICE_CALL_ROOM Durable Object 與 D1 push_devices。
// 主要關聯：src/voice/liveProtocol.ts、src/voice/voiceCallRoom.ts、src/db/repo.ts 與 src/routes/voiceCallPage.ts。

import { Hono, type Context } from "hono"
import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { verifyVoiceCallToken } from "../voice/liveProtocol"
import { renderVoiceCallHtml, renderVoiceCallManifest } from "./voiceCallPage"
import { buildVoiceCallCsp, generateCspNonce } from "./securityHeaders"

export const voiceCallRoute = new Hono<{ Bindings: Env }>()

const NO_STORE_HEADERS = { "Cache-Control": "no-store" }
const DEVICE_TOKEN_REGEX = /^[A-Za-z0-9:_-]{32,512}$/
const MAX_DEVICE_LABEL_LENGTH = 64
const MAX_CALL_ID_LENGTH = 128

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const parseHouseholdId = (raw: unknown): number => {
  if (raw === undefined || raw === null || raw === "") return repo.DEFAULT_HOUSEHOLD_ID
  // 僅接受純量 number/string，避免 {"householdId":{"toString":null}} 在 Number(raw) 時拋出 TypeError。
  if (typeof raw !== "number" && typeof raw !== "string") return 0
  const n = typeof raw === "number" ? raw : Number(raw)
  return Number.isInteger(n) && n >= 1 ? n : 0
}

// 以 Reflect.get 驗證未知 JSON 欄位，避免使用 TypeScript 型別斷言（as）。
const parseAuthBody = (body: unknown): { token: string | undefined; householdId: number } => {
  if (!isRecord(body)) {
    return { token: undefined, householdId: repo.DEFAULT_HOUSEHOLD_ID }
  }
  const rawToken = Reflect.get(body, "token")
  const rawHousehold = Reflect.get(body, "household")
  const token = typeof rawToken === "string" ? rawToken : undefined
  if (rawHousehold === undefined || rawHousehold === null || rawHousehold === "") {
    return { token, householdId: repo.DEFAULT_HOUSEHOLD_ID }
  }
  if (typeof rawHousehold === "number") {
    return {
      token,
      householdId: Number.isInteger(rawHousehold) && rawHousehold >= 1 ? rawHousehold : 0
    }
  }
  if (typeof rawHousehold === "string") {
    return { token, householdId: parseHouseholdId(rawHousehold) }
  }
  return { token, householdId: 0 }
}

// 優先讀取 Authorization: Bearer，避免 API 呼叫端把通話密碼放在網址列造成伺服器或代理日誌洩漏。
const extractVoiceToken = (c: Context<{ Bindings: Env }>): string | undefined => {
  const auth = c.req.header("Authorization")
  if (auth) {
    const match = auth.match(/^Bearer\s+(.+)$/i)
    if (match?.[1]?.trim()) return match[1].trim()
  }
  return c.req.query("token")
}

// 解析並驗證選填的通話個人記憶識別鍵（支援 speaker 或 profile；兩者同時帶但衝突或格式不合法時一律回 null 讓路由 fail-closed）。
const resolveQuerySubjectKey = (c: Context<{ Bindings: Env }>): string | null => {
  const rawSpeaker = c.req.query("speaker")
  const rawProfile = c.req.query("profile")
  const hasSpeaker = rawSpeaker !== undefined && rawSpeaker.trim() !== ""
  const hasProfile = rawProfile !== undefined && rawProfile.trim() !== ""
  if (hasSpeaker && hasProfile) {
    const normSpeaker = repo.normalizeMemorySubjectKey(rawSpeaker)
    const normProfile = repo.normalizeMemorySubjectKey(rawProfile)
    if (!normSpeaker || !normProfile || normSpeaker !== normProfile) return null
    return normSpeaker
  }
  return repo.resolveMemorySubjectKey(hasSpeaker ? rawSpeaker : rawProfile)
}

const parsePlatform = (raw: unknown): repo.PushDevicePlatform | null => {
  if (raw === undefined || raw === null || raw === "") return "android_fcm"
  if (raw === "android_fcm" || raw === "ios_apns") return raw
  return null
}

const parseEnvironment = (raw: unknown): repo.PushDeviceEnvironment | null => {
  if (raw === undefined || raw === null || raw === "") return "production"
  if (raw === "production" || raw === "sandbox") return raw
  return null
}

const readJsonObject = async (
  c: Context<{ Bindings: Env }>
): Promise<Record<string, unknown> | null> => {
  try {
    const parsed: unknown = await c.req.json()
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

voiceCallRoute.get("/call/manifest.webmanifest", (c) =>
  c.body(renderVoiceCallManifest(), 200, {
    "Content-Type": "application/manifest+json; charset=utf-8",
    ...NO_STORE_HEADERS
  })
)

voiceCallRoute.post("/call/auth", async (c) => {
  if (!c.env.VOICE_CALL_TOKEN?.trim()) {
    return c.json({ ok: false, error: "not_configured" }, 503, NO_STORE_HEADERS)
  }
  const body = await readJsonObject(c)
  if (!body) {
    return c.json({ ok: false, error: "invalid_json" }, 400, NO_STORE_HEADERS)
  }
  const { token, householdId } = parseAuthBody(body)
  const valid = await verifyVoiceCallToken(token, c.env.VOICE_CALL_TOKEN, householdId)
  if (!valid) {
    return c.json({ ok: false }, 401, NO_STORE_HEADERS)
  }
  return c.json({ ok: true, household: householdId }, 200, NO_STORE_HEADERS)
})

voiceCallRoute.get("/call", async (c) => {
  if (!c.env.VOICE_CALL_TOKEN?.trim()) {
    return c.text("Voice call is not configured (missing VOICE_CALL_TOKEN)", 503)
  }
  const subjectKey = resolveQuerySubjectKey(c)
  if (!subjectKey) {
    return c.text("Invalid speaker profile key", 400)
  }
  // iPadOS「加入主畫面」重開 PWA 時會以固定 start_url (/call) 啟動且不帶 ?token=。
  // HTML 外殼只讀 URL 或 localStorage 的密碼，因此此路由只驗證 query token（不接受 Bearer header 以免產生無法連線的頁面）。
  const rawToken = c.req.query("token")
  if (rawToken !== undefined) {
    const householdId = parseHouseholdId(c.req.query("household"))
    const valid = await verifyVoiceCallToken(rawToken, c.env.VOICE_CALL_TOKEN, householdId)
    if (!valid) {
      return c.text("Unauthorized voice call token", 401)
    }
  }
  // 每請求產生獨立 CSP nonce，讓單頁內聯樣式與腳本免用 'unsafe-inline'，同時鎖定 AudioWorklet blob、同源 WebSocket 與 R2 音檔來源。
  const cspNonce = generateCspNonce()
  return c.html(renderVoiceCallHtml(cspNonce), 200, {
    ...NO_STORE_HEADERS,
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": buildVoiceCallCsp(cspNonce, c.env.VOICE_PUBLIC_BASE_URL, c.req.url)
  })
})

voiceCallRoute.get("/call/ws", async (c) => {
  if (!c.env.VOICE_CALL_TOKEN?.trim() || !c.env.VOICE_CALL_ROOM) {
    return c.text("Voice call room is not configured", 503)
  }
  const householdId = parseHouseholdId(c.req.query("household"))
  const valid = await verifyVoiceCallToken(
    extractVoiceToken(c),
    c.env.VOICE_CALL_TOKEN,
    householdId
  )
  if (!valid) {
    return c.text("Unauthorized voice call token", 401)
  }
  const subjectKey = resolveQuerySubjectKey(c)
  if (!subjectKey) {
    return c.text("Invalid speaker profile key", 400)
  }

  const mode = c.req.query("mode") === "call" ? "call" : "standby"
  const callId = c.req.query("callId") ?? ""
  const id = c.env.VOICE_CALL_ROOM.idFromName(`household-${householdId}`)
  const stub = c.env.VOICE_CALL_ROOM.get(id)

  const targetUrl = new URL("https://voice-room.internal/ws")
  targetUrl.searchParams.set("mode", mode)
  targetUrl.searchParams.set("household", String(householdId))
  if (callId) targetUrl.searchParams.set("callId", callId)
  if (subjectKey !== repo.DEFAULT_MEMORY_SUBJECT_KEY) {
    targetUrl.searchParams.set("speaker", subjectKey)
  }

  return stub.fetch(new Request(targetUrl.toString(), c.req.raw))
})

voiceCallRoute.post("/call/devices", async (c) => {
  if (!c.env.VOICE_CALL_TOKEN?.trim() || !c.env.DB) {
    return c.json({ ok: false, error: "Voice call device registry is not configured" }, 503)
  }
  const body = await readJsonObject(c)
  if (!body) {
    return c.json({ ok: false, error: "Invalid JSON body" }, 400)
  }

  const householdId = parseHouseholdId(body.householdId ?? c.req.query("household"))
  const valid = await verifyVoiceCallToken(
    extractVoiceToken(c),
    c.env.VOICE_CALL_TOKEN,
    householdId
  )
  if (!valid) {
    return c.json({ ok: false, error: "Unauthorized voice call token" }, 401)
  }

  const platform = parsePlatform(body.platform)
  const environment = parseEnvironment(body.environment)
  if (!platform || !environment) {
    return c.json({ ok: false, error: "Invalid platform or environment" }, 400)
  }

  const deviceToken = typeof body.deviceToken === "string" ? body.deviceToken.trim() : ""
  if (!DEVICE_TOKEN_REGEX.test(deviceToken)) {
    return c.json({ ok: false, error: "Invalid deviceToken" }, 400)
  }

  const rawLabel = typeof body.deviceLabel === "string" ? body.deviceLabel.trim() : ""
  const deviceLabel = rawLabel ? rawLabel.slice(0, MAX_DEVICE_LABEL_LENGTH) : null

  await repo.upsertPushDevice(c.env.DB, {
    householdId,
    platform,
    deviceToken,
    environment,
    deviceLabel
  })
  return c.json({ ok: true, householdId, platform }, 200, NO_STORE_HEADERS)
})

voiceCallRoute.delete("/call/devices", async (c) => {
  if (!c.env.VOICE_CALL_TOKEN?.trim() || !c.env.DB) {
    return c.json({ ok: false, error: "Voice call device registry is not configured" }, 503)
  }
  const body = await readJsonObject(c)
  if (!body) {
    return c.json({ ok: false, error: "Invalid JSON body" }, 400)
  }

  const householdId = parseHouseholdId(body.householdId ?? c.req.query("household"))
  const valid = await verifyVoiceCallToken(
    extractVoiceToken(c),
    c.env.VOICE_CALL_TOKEN,
    householdId
  )
  if (!valid) {
    return c.json({ ok: false, error: "Unauthorized voice call token" }, 401)
  }

  const deviceToken = typeof body.deviceToken === "string" ? body.deviceToken.trim() : ""
  if (!DEVICE_TOKEN_REGEX.test(deviceToken)) {
    return c.json({ ok: false, error: "Invalid deviceToken" }, 400)
  }

  const deleted = await repo.deletePushDevice(c.env.DB, householdId, deviceToken)
  return c.json({ ok: true, deleted }, 200, NO_STORE_HEADERS)
})

voiceCallRoute.post("/call/decline", async (c) => {
  if (!c.env.VOICE_CALL_TOKEN?.trim()) {
    return c.json({ ok: false, error: "Voice call is not configured" }, 503)
  }
  const body = await readJsonObject(c)
  if (!body) {
    return c.json({ ok: false, error: "Invalid JSON body" }, 400)
  }

  const householdId = parseHouseholdId(body.householdId ?? c.req.query("household"))
  const valid = await verifyVoiceCallToken(
    extractVoiceToken(c),
    c.env.VOICE_CALL_TOKEN,
    householdId
  )
  if (!valid) {
    return c.json({ ok: false, error: "Unauthorized voice call token" }, 401)
  }

  const callId = typeof body.callId === "string" ? body.callId.trim() : ""
  if (!callId || callId.length > MAX_CALL_ID_LENGTH) {
    return c.json({ ok: false, error: "Invalid callId" }, 400)
  }

  // Wave 2 才會在 Durable Object 實作 /internal/decline 廣播；此處先容忍 404 維持前向相容。
  if (c.env.VOICE_CALL_ROOM) {
    const id = c.env.VOICE_CALL_ROOM.idFromName(`household-${householdId}`)
    const stub = c.env.VOICE_CALL_ROOM.get(id)
    try {
      await stub.fetch("https://voice-room.internal/internal/decline", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ householdId, callId })
      })
    } catch {
      // 通知房間失敗不應讓手機端拒接按鈕報錯卡住。
    }
  }
  return c.json({ ok: true, callId }, 200, NO_STORE_HEADERS)
})
