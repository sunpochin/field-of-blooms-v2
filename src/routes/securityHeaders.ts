// 檔案用途：統一套用 Cloudflare Worker 全站 HTTP 安全回應標頭與 /call 頁面的每請求 CSP nonce 產生器。
// 所在層：src/routes；掛載於 src/index.ts 主入口並由 src/routes/voiceCall.ts 共用。
// 主要關聯：src/index.ts、src/routes/voiceCall.ts、test/routes/securityHeaders.test.ts。

import type { MiddlewareHandler } from "hono"
import type { Env } from "../config/env"

const DEFAULT_API_CSP =
  "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

// 產生 128-bit 隨機 base64 nonce，讓 /call 的內聯樣式與腳本免用 'unsafe-inline'。
export const generateCspNonce = (): string => {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let binary = ""
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

// 僅接受合法 http/https URL 的 origin，避免將設定錯誤或非預期字元注入 CSP 指令。
const extractSafeOrigin = (rawUrl: string | undefined): string | null => {
  if (!rawUrl?.trim()) return null
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null
    return parsed.origin
  } catch {
    return null
  }
}

// /call 單頁 PWA 需要 AudioWorklet 的 blob: 載入、同源 /call/ws WebSocket 與 R2 語音留言播放，
// 其餘來源一律鎖死，並以每請求 nonce 取代 script-src／style-src 的 'unsafe-inline'。
export const buildVoiceCallCsp = (
  nonce: string,
  voicePublicBaseUrl?: string,
  requestUrl?: string
): string => {
  const r2Origin = extractSafeOrigin(voicePublicBaseUrl)
  const mediaSrc = r2Origin ? `'self' blob: ${r2Origin}` : "'self' blob:"
  // 釘定同源 ws/wss 而不使用寬鬆的 ws:/wss: 萬用字元，避免頁面被導向任意外部 WebSocket 端點。
  let wsOrigin = ""
  if (requestUrl) {
    try {
      const parsed = new URL(requestUrl)
      if (parsed.protocol === "https:") wsOrigin = ` wss://${parsed.host}`
      else if (parsed.protocol === "http:") wsOrigin = ` ws://${parsed.host}`
    } catch {
      wsOrigin = ""
    }
  }
  return [
    "default-src 'self'",
    `script-src 'nonce-${nonce}' blob:`,
    `style-src 'nonce-${nonce}'`,
    `connect-src 'self'${wsOrigin}`,
    "worker-src 'self' blob:",
    `media-src ${mediaSrc}`,
    "img-src 'self' data:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'"
  ].join("; ")
}

export const securityHeadersMiddleware: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  await next()

  // WebSocket 101 或附掛 webSocket 的回應不可重建與修改標頭；其餘由 DO stub.fetch() 等回傳之 Response
  // 在 workerd 中 headers 為不可變，先複製為可變 Response 避免 426/503 被誤拋成 HTTP 500。
  if (c.res.status === 101 || Reflect.get(c.res, "webSocket")) return
  c.res = new Response(c.res.body, c.res)

  const headers = c.res.headers
  headers.set("X-Content-Type-Options", "nosniff")
  headers.set("X-Frame-Options", "DENY")
  headers.set("Referrer-Policy", "no-referrer")
  headers.set("Cross-Origin-Opener-Policy", "same-origin")
  // 採 credentialless 而非 require-corp，避免跨網域播放 R2 語音留言檔時因缺 CORP 標頭被瀏覽器阻擋。
  headers.set("Cross-Origin-Embedder-Policy", "credentialless")
  headers.set("Cross-Origin-Resource-Policy", "same-origin")

  const permissionsPolicy =
    c.req.path === "/call"
      ? "camera=(), microphone=(self), geolocation=(), payment=()"
      : "camera=(), microphone=(), geolocation=(), payment=()"
  headers.set("Permissions-Policy", permissionsPolicy)

  if (!headers.has("Cache-Control")) {
    headers.set("Cache-Control", "no-store")
  }
  if (!headers.has("Content-Security-Policy")) {
    headers.set("Content-Security-Policy", DEFAULT_API_CSP)
  }
}
