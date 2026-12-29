// 檔案用途：提供客廳平板即時語音通話頁（/call）、PWA Manifest、WebSocket 升級路由（/call/ws）與行動裝置推播註冊／拒接 API。
// 所在層：src/routes；掛載於 Hono 主入口並轉交給 VOICE_CALL_ROOM Durable Object 與 D1 push_devices。
// 主要關聯：src/voice/liveProtocol.ts、src/voice/voiceCallRoom.ts、src/db/repo.ts 與 src/routes/voiceCallPage.ts。

import { Hono, type Context } from "hono"
import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { verifyVoiceCallToken } from "../voice/liveProtocol"
import { renderVoiceCallHtml, renderVoiceCallManifest } from "./voiceCallPage"

export const voiceCallRoute = new Hono<{ Bindings: Env }>()

const DEVICE_TOKEN_REGEX = /^[A-Za-z0-9:_-]{32,512}$/
const MAX_DEVICE_LABEL_LENGTH = 64
const MAX_CALL_ID_LENGTH = 128

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const parseHouseholdId = (raw: unknown): number => {
  if (raw === undefined || raw === null || raw === "") return repo.DEFAULT_HOUSEHOLD_ID
  const n = typeof raw === "number" ? raw : Number(raw)
  return Number.isInteger(n) && n >= 1 ? n : 0
}

// 優先讀取 Authorization: Bearer，避免行動裝置把通話密碼放在網址列造成伺服器或代理日誌洩漏。
const extractVoiceToken = (c: Context<{ Bindings: Env }>): string | undefined => {
  const auth = c.req.header("Authorization")
  if (auth) {
    const match = auth.match(/^Bearer\s+(.+)$/i)
    if (match?.[1]?.trim()) return match[1].trim()
  }
  return c.req.query("token")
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
    "Cache-Control": "no-store"
  })
)

voiceCallRoute.get("/call", async (c) => {
  if (!c.env.VOICE_CALL_TOKEN?.trim()) {
    return c.text("Voice call is not configured (missing VOICE_CALL_TOKEN)", 503)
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
  return c.html(renderVoiceCallHtml(), 200, {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer"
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

  const mode = c.req.query("mode") === "call" ? "call" : "standby"
  const callId = c.req.query("callId") ?? ""
  const id = c.env.VOICE_CALL_ROOM.idFromName(`household-${householdId}`)
  const stub = c.env.VOICE_CALL_ROOM.get(id)

  const targetUrl = new URL("https://voice-room.internal/ws")
  targetUrl.searchParams.set("mode", mode)
  targetUrl.searchParams.set("household", String(householdId))
  if (callId) targetUrl.searchParams.set("callId", callId)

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
  return c.json({ ok: true, householdId, platform }, 200, { "Cache-Control": "no-store" })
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
  return c.json({ ok: true, deleted }, 200, { "Cache-Control": "no-store" })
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
  return c.json({ ok: true, callId }, 200, { "Cache-Control": "no-store" })
})
