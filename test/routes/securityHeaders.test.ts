// 檔案用途：驗證 Cloudflare Worker 全站安全標頭中介層與 /call 頁面的每請求 CSP nonce 行為。
// 所在層：test/routes；針對 Layer 3 DAST 發現之缺漏標頭提供回歸保護。
// 主要關聯：src/index.ts、src/routes/securityHeaders.ts、src/routes/voiceCall.ts。

import { describe, expect, it } from "vitest"
import worker from "../../src/index"
import type { Env } from "../../src/config/env"

const makeEnv = (overrides: Partial<Env> = {}): Env =>
  ({
    VOICE_CALL_TOKEN: "tablet-secret",
    VOICE_PUBLIC_BASE_URL: "https://media.example.test/bucket",
    LINE_CHANNEL_SECRET: "line-secret",
    ...overrides
  }) as unknown as Env

describe("securityHeadersMiddleware", () => {
  it("applies baseline security headers on /health and 404 responses", async () => {
    const healthRes = await worker.fetch(new Request("http://localhost/health"), makeEnv())
    expect(healthRes.status).toBe(200)
    expect(healthRes.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(healthRes.headers.get("X-Frame-Options")).toBe("DENY")
    expect(healthRes.headers.get("Referrer-Policy")).toBe("no-referrer")
    expect(healthRes.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin")
    expect(healthRes.headers.get("Cross-Origin-Embedder-Policy")).toBe("credentialless")
    expect(healthRes.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin")
    expect(healthRes.headers.get("Permissions-Policy")).toBe(
      "camera=(), microphone=(), geolocation=(), payment=()"
    )
    expect(healthRes.headers.get("Cache-Control")).toBe("no-store")
    expect(healthRes.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'")

    const notFoundRes = await worker.fetch(
      new Request("http://localhost/does-not-exist"),
      makeEnv()
    )
    expect(notFoundRes.status).toBe(404)
    expect(notFoundRes.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(notFoundRes.headers.get("X-Frame-Options")).toBe("DENY")
  })

  it("applies per-request CSP nonce, R2 media-src, and microphone=(self) on /call", async () => {
    const res1 = await worker.fetch(
      new Request("http://localhost/call?token=tablet-secret&household=1"),
      makeEnv()
    )
    const res2 = await worker.fetch(
      new Request("http://localhost/call?token=tablet-secret&household=1"),
      makeEnv()
    )
    expect(res1.status).toBe(200)
    expect(res1.headers.get("Permissions-Policy")).toBe(
      "camera=(), microphone=(self), geolocation=(), payment=()"
    )
    expect(res1.headers.get("X-Frame-Options")).toBe("DENY")
    expect(res1.headers.get("X-Content-Type-Options")).toBe("nosniff")

    const csp1 = res1.headers.get("Content-Security-Policy") ?? ""
    const csp2 = res2.headers.get("Content-Security-Policy") ?? ""
    expect(csp1).not.toContain("unsafe-inline")
    expect(csp1).toContain("connect-src 'self' ws://localhost")
    expect(csp1).toContain("media-src 'self' blob: https://media.example.test")
    expect(csp1).toContain("worker-src 'self' blob:")
    expect(csp1).toContain("frame-ancestors 'none'")
    expect(csp1).not.toBe(csp2)

    const html1 = await res1.text()
    const nonceMatch = csp1.match(/'nonce-([^']+)'/)
    expect(nonceMatch?.[1]).toBeTruthy()
    expect(html1).toContain(`<style nonce="${nonceMatch![1]}">`)
    expect(html1).toContain(`<script nonce="${nonceMatch![1]}">`)
  })

  it("clones immutable non-101 Responses returned by DO stub.fetch() on /call/ws without throwing 500", async () => {
    const immutableHeaders = new Headers({ "Content-Type": "text/plain; charset=utf-8" })
    immutableHeaders.set = () => {
      throw new TypeError("Can't modify immutable headers.")
    }
    const immutableRes = new Response("Expected Upgrade: websocket", { status: 426 })
    Object.defineProperty(immutableRes, "headers", {
      value: immutableHeaders,
      configurable: true
    })

    const env = makeEnv({
      VOICE_CALL_ROOM: {
        idFromName: (name: string) => name as unknown as DurableObjectId,
        get: () => ({
          fetch: async () => immutableRes
        })
      } as unknown as DurableObjectNamespace
    })

    const res = await worker.fetch(
      new Request("http://localhost/call/ws?token=tablet-secret&household=1"),
      env
    )
    expect(res.status).toBe(426)
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(res.headers.get("X-Frame-Options")).toBe("DENY")
  })
})
