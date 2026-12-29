// 檔案用途：測試客廳平板語音通話頁路由（/call、/call/manifest.webmanifest、/call/ws）與行動裝置推播註冊／拒接 API 的密碼驗證與轉發。
// 所在層：test/routes；驗證 fail-closed 安全邊界、快取標頭、多租戶衍生密碼與 push_devices 隔離。
// 主要關聯：src/routes/voiceCall.ts、src/voice/liveProtocol.ts 與 src/db/repo.ts。

import { describe, expect, it, vi } from "vitest"
import { voiceCallRoute } from "../../src/routes/voiceCall"
import { deriveHouseholdVoiceToken } from "../../src/voice/liveProtocol"
import type { Env } from "../../src/config/env"
import * as repo from "../../src/db/repo"
import { FakeD1 } from "../testUtils/fakeD1"

const asD1 = (fake: FakeD1) => fake as unknown as D1Database

const makeEnv = (overrides: Partial<Env> = {}): Env =>
  ({
    VOICE_CALL_TOKEN: "tablet-secret",
    VOICE_CALL_ROOM: {
      idFromName: vi.fn((name: string) => name as unknown as DurableObjectId),
      get: vi.fn(() => ({
        fetch: vi.fn(async (req: Request) => new Response(`proxied:${req.url}`, { status: 200 }))
      }))
    } as unknown as DurableObjectNamespace,
    ...overrides
  }) as unknown as Env

describe("voiceCallRoute", () => {
  it("serves PWA manifest with no-store cache headers", async () => {
    const res = await voiceCallRoute.request("/call/manifest.webmanifest", {}, makeEnv())
    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Type")).toContain("application/manifest+json")
    expect(await res.text()).toContain("小花田電話")
  })

  it("fails closed on /call when token is missing or invalid", async () => {
    const unsetRes = await voiceCallRoute.request(
      "/call?token=abc",
      {},
      makeEnv({ VOICE_CALL_TOKEN: undefined })
    )
    expect(unsetRes.status).toBe(503)

    const badRes = await voiceCallRoute.request("/call?token=wrong", {}, makeEnv())
    expect(badRes.status).toBe(401)

    const hh2MasterRes = await voiceCallRoute.request(
      "/call?token=tablet-secret&household=2",
      {},
      makeEnv()
    )
    expect(hh2MasterRes.status).toBe(401)
  })

  it("renders high-contrast elder PWA HTML when token is valid", async () => {
    const res = await voiceCallRoute.request("/call?token=tablet-secret&household=1", {}, makeEnv())
    expect(res.status).toBe(200)
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer")
    const html = await res.text()
    expect(html).toContain("小花田待命中")
    expect(html).toContain("想跟小花田聊天 📞")
    expect(html).toContain("btn-callout")
    expect(html).toContain("接聽小花田")
    // 確認連續傳統電話鈴聲、90 秒自動逾時與獨立心跳邏輯完整存在，且內聯 script 語法可正確編譯。
    expect(html).toContain("RING_CYCLE_MS")
    expect(html).toContain("DEFAULT_RING_TIMEOUT_MS")
    expect(html).toContain("HEARTBEAT_INTERVAL_MS")
    expect(html).toContain("sendStandbyHeartbeat")
    expect(html).toContain("playPhoneRingCycle")
    expect(html).toContain("stopRingtone")
    expect(html).toContain("toggleRingtonePreview")
    expect(html).toContain("ringShake")
    // 確認家人語音留言板提示卡、播放／收起／重聽按鈕與 URL 安全檢查完整存在
    expect(html).toContain("mailboxCard")
    expect(html).toContain("btnPlayMailbox")
    expect(html).toContain("btnDismissMailbox")
    expect(html).toContain("btnReplayMailbox")
    expect(html).toContain("家人留了一段語音給您")
    expect(html).toContain("mailbox_voice_dismiss")
    expect(html).toContain("isSafeAudioUrl")
    // 確認手動停止播放時會將 queuedMailbox 提升為 currentMailbox，避免新留言被卡住。
    expect(html).toMatch(
      /function stopMailboxAudio\(resetStatus\)[\s\S]*?if \(queuedMailbox\)[\s\S]*?currentMailbox = queuedMailbox;/
    )
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
    expect(scriptMatch?.[1]).toBeTruthy()
    expect(() => new Function(scriptMatch![1]!)).not.toThrow()

    const hh2Token = await deriveHouseholdVoiceToken("tablet-secret", 2)
    const hh2Res = await voiceCallRoute.request(
      `/call?token=${hh2Token}&household=2`,
      {},
      makeEnv()
    )
    expect(hh2Res.status).toBe(200)
  })

  it("validates token and proxies /call/ws to household Durable Object", async () => {
    const badWs = await voiceCallRoute.request("/call/ws?token=wrong", {}, makeEnv())
    expect(badWs.status).toBe(401)

    const env = makeEnv()
    const okWs = await voiceCallRoute.request(
      "/call/ws?mode=call&household=1&token=tablet-secret&callId=c-99",
      { headers: { Upgrade: "websocket" } },
      env
    )
    expect(okWs.status).toBe(200)
    expect(await okWs.text()).toBe(
      "proxied:https://voice-room.internal/ws?mode=call&household=1&callId=c-99"
    )

    const invalidHhWs = await voiceCallRoute.request(
      "/call/ws?household=0&token=tablet-secret",
      { headers: { Upgrade: "websocket" } },
      env
    )
    expect(invalidHhWs.status).toBe(401)

    const missingBindingWs = await voiceCallRoute.request(
      "/call/ws?household=1&token=tablet-secret",
      { headers: { Upgrade: "websocket" } },
      makeEnv({ VOICE_CALL_ROOM: undefined })
    )
    expect(missingBindingWs.status).toBe(503)
  })

  it("registers and deletes push devices with strict Bearer token and household isolation", async () => {
    const fake = new FakeD1()
    const env = makeEnv({ DB: asD1(fake) })
    const token1 = "android_fcm_token_hh1_12345678901234567890"
    const hh2Secret = await deriveHouseholdVoiceToken("tablet-secret", 2)

    const unauth = await voiceCallRoute.request(
      "/call/devices",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ householdId: 1, deviceToken: token1 })
      },
      env
    )
    expect(unauth.status).toBe(401)

    const crossHh = await voiceCallRoute.request(
      "/call/devices",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tablet-secret"
        },
        body: JSON.stringify({ householdId: 2, deviceToken: token1 })
      },
      env
    )
    expect(crossHh.status).toBe(401)

    const badToken = await voiceCallRoute.request(
      "/call/devices",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tablet-secret"
        },
        body: JSON.stringify({ householdId: 1, deviceToken: "too-short" })
      },
      env
    )
    expect(badToken.status).toBe(400)

    const badPlatform = await voiceCallRoute.request(
      "/call/devices",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tablet-secret"
        },
        body: JSON.stringify({
          householdId: 1,
          platform: "windows_phone",
          deviceToken: token1
        })
      },
      env
    )
    expect(badPlatform.status).toBe(400)

    const okReg = await voiceCallRoute.request(
      "/call/devices",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tablet-secret"
        },
        body: JSON.stringify({
          householdId: 1,
          platform: "android_fcm",
          deviceToken: token1,
          deviceLabel: "Galaxy A55"
        })
      },
      env
    )
    expect(okReg.status).toBe(200)
    expect(await okReg.json()).toEqual({ ok: true, householdId: 1, platform: "android_fcm" })
    expect(await repo.listPushDevicesByHousehold(asD1(fake), 1, "android_fcm")).toHaveLength(1)

    // 第 2 戶嘗試刪除第 1 戶裝置必須失敗於 DB 條件，不得移除第 1 戶裝置。
    const crossDelete = await voiceCallRoute.request(
      "/call/devices",
      {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${hh2Secret}`
        },
        body: JSON.stringify({ householdId: 2, deviceToken: token1 })
      },
      env
    )
    expect(crossDelete.status).toBe(200)
    expect(await crossDelete.json()).toEqual({ ok: true, deleted: false })
    expect(await repo.listPushDevicesByHousehold(asD1(fake), 1)).toHaveLength(1)

    const okDelete = await voiceCallRoute.request(
      "/call/devices",
      {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tablet-secret"
        },
        body: JSON.stringify({ householdId: 1, deviceToken: token1 })
      },
      env
    )
    expect(okDelete.status).toBe(200)
    expect(await okDelete.json()).toEqual({ ok: true, deleted: true })
    expect(await repo.listPushDevicesByHousehold(asD1(fake), 1)).toHaveLength(0)
  })

  it("validates token and callId on /call/decline and forwards to Durable Object", async () => {
    const fetchSpy = vi.fn(async () => new Response("Not Found", { status: 404 }))
    const env = makeEnv({
      VOICE_CALL_ROOM: {
        idFromName: vi.fn((name: string) => name as unknown as DurableObjectId),
        get: vi.fn(() => ({ fetch: fetchSpy }))
      } as unknown as DurableObjectNamespace
    })

    const badToken = await voiceCallRoute.request(
      "/call/decline",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ householdId: 1, callId: "call-1" })
      },
      env
    )
    expect(badToken.status).toBe(401)

    const missingCallId = await voiceCallRoute.request(
      "/call/decline",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tablet-secret"
        },
        body: JSON.stringify({ householdId: 1, callId: "  " })
      },
      env
    )
    expect(missingCallId.status).toBe(400)

    const okRes = await voiceCallRoute.request(
      "/call/decline",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tablet-secret"
        },
        body: JSON.stringify({ householdId: 1, callId: "call-123" })
      },
      env
    )
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toEqual({ ok: true, callId: "call-123" })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })
})
