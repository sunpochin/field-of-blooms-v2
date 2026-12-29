// 檔案用途：提供客廳平板即時語音通話頁（/call）、PWA Manifest 與驗證密碼後的 WebSocket 升級路由（/call/ws）。
// 所在層：src/routes；掛載於 Hono 主入口並轉交給 VOICE_CALL_ROOM Durable Object。
// 主要關聯：src/voice/liveProtocol.ts、src/voice/voiceCallRoom.ts 與 src/routes/voiceCallPage.ts。

import { Hono } from "hono"
import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { verifyVoiceCallToken } from "../voice/liveProtocol"
import { renderVoiceCallHtml, renderVoiceCallManifest } from "./voiceCallPage"
import { buildVoiceCallCsp, generateCspNonce } from "./securityHeaders"

export const voiceCallRoute = new Hono<{ Bindings: Env }>()

const parseHouseholdId = (raw: string | undefined): number => {
  if (!raw) return repo.DEFAULT_HOUSEHOLD_ID
  const n = Number(raw)
  return Number.isInteger(n) && n >= 1 ? n : 0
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
    c.req.query("token"),
    c.env.VOICE_CALL_TOKEN,
    householdId
  )
  if (!valid) {
    return c.text("Unauthorized voice call token", 401)
  }
  // 每請求產生獨立 CSP nonce，讓單頁內聯樣式與腳本免用 'unsafe-inline'，同時鎖定 AudioWorklet blob、同源 WebSocket 與 R2 音檔來源。
  const cspNonce = generateCspNonce()
  return c.html(renderVoiceCallHtml(cspNonce), 200, {
    "Cache-Control": "no-store",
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
