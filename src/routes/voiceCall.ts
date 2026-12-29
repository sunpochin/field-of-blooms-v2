// 檔案用途：提供客廳平板即時語音通話頁（/call）、配對驗證（POST /call/auth）、PWA Manifest 與 WebSocket 升級路由（/call/ws）。
// 所在層：src/routes；掛載於 Hono 主入口並轉交給 VOICE_CALL_ROOM Durable Object。
// 主要關聯：src/voice/liveProtocol.ts、src/voice/voiceCallRoom.ts 與 src/routes/voiceCallPage.ts。

import { Hono } from "hono"
import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { verifyVoiceCallToken } from "../voice/liveProtocol"
import { renderVoiceCallHtml, renderVoiceCallManifest } from "./voiceCallPage"

export const voiceCallRoute = new Hono<{ Bindings: Env }>()

const NO_STORE_HEADERS = { "Cache-Control": "no-store" }

const parseHouseholdId = (raw: string | undefined): number => {
  if (!raw) return repo.DEFAULT_HOUSEHOLD_ID
  const n = Number(raw)
  return Number.isInteger(n) && n >= 1 ? n : 0
}

// 以 Reflect.get 驗證未知 JSON 欄位，避免使用 TypeScript 型別斷言（as）。
const parseAuthBody = (body: unknown): { token: string | undefined; householdId: number } => {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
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
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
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
  // iPadOS「加入主畫面」重開 PWA 時會以固定 start_url (/call) 啟動且不帶 ?token=。
  // HTML 外殼不含任何個資、家庭資料或密鑰，實際驗證由 POST /call/auth 與 /call/ws fail-closed 把關；
  // 若 URL 主動帶了 token（含空字串 ?token=），仍必須即時驗證並擋下無效密碼。
  const rawToken = c.req.query("token")
  if (rawToken !== undefined) {
    const householdId = parseHouseholdId(c.req.query("household"))
    const valid = await verifyVoiceCallToken(rawToken, c.env.VOICE_CALL_TOKEN, householdId)
    if (!valid) {
      return c.text("Unauthorized voice call token", 401)
    }
  }
  return c.html(renderVoiceCallHtml(), 200, {
    ...NO_STORE_HEADERS,
    "Referrer-Policy": "no-referrer"
  })
})

voiceCallRoute.get("/call/ws", async (c) => {
  if (!c.env.VOICE_CALL_TOKEN?.trim() || !c.env.VOICE_CALL_ROOM) {
    return c.text("Voice call room is not configured", 503)
  }
  const householdId = parseHouseholdId(c.req.query("household"))
  const valid = await verifyVoiceCallToken(
    c.req.query("token"),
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
