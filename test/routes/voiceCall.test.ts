// 檔案用途：測試客廳平板語音通話頁路由（/call、POST /call/auth、/call/manifest.webmanifest、/call/ws）與行動裝置推播註冊／拒接 API 的密碼驗證與轉發。
// 所在層：test/routes；驗證 fail-closed 安全邊界、iPad 主畫面重開配對、快取標頭、多租戶衍生密碼與 push_devices 隔離。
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
  it("serves PWA manifest with inline SVG icon and no-store cache headers", async () => {
    const res = await voiceCallRoute.request("/call/manifest.webmanifest", {}, makeEnv())
    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Type")).toContain("application/manifest+json")
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    const manifestText = await res.text()
    expect(manifestText).toContain("小花田電話")
    expect(manifestText).toContain('"id": "/call"')
    expect(manifestText).toContain('"scope": "/call"')
    expect(manifestText).toContain("data:image/svg+xml,")
  })

  it("allows bare GET /call shell for Home Screen PWA while failing closed on missing config or invalid token", async () => {
    const unsetBareRes = await voiceCallRoute.request(
      "/call",
      {},
      makeEnv({ VOICE_CALL_TOKEN: undefined })
    )
    expect(unsetBareRes.status).toBe(503)

    const bareRes = await voiceCallRoute.request("/call", {}, makeEnv())
    expect(bareRes.status).toBe(200)
    expect(bareRes.headers.get("Cache-Control")).toBe("no-store")
    expect(bareRes.headers.get("Referrer-Policy")).toBe("no-referrer")
    const bareHtml = await bareRes.text()
    expect(bareHtml).toContain("panelSetup")
    expect(bareHtml).toContain("trust-badge")
    expect(bareHtml).toContain("不是詐騙")

    const emptyRes = await voiceCallRoute.request("/call?token=", {}, makeEnv())
    expect(emptyRes.status).toBe(401)

    const badRes = await voiceCallRoute.request("/call?token=wrong", {}, makeEnv())
    expect(badRes.status).toBe(401)

    const hh2MasterRes = await voiceCallRoute.request(
      "/call?token=tablet-secret&household=2",
      {},
      makeEnv()
    )
    expect(hh2MasterRes.status).toBe(401)
  })

  it("validates POST /call/auth fail-closed with no-store headers", async () => {
    const postAuth = (body: string, env = makeEnv()) =>
      voiceCallRoute.request(
        "/call/auth",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body
        },
        env
      )

    const unsetRes = await postAuth(
      JSON.stringify({ token: "tablet-secret", household: 1 }),
      makeEnv({ VOICE_CALL_TOKEN: undefined })
    )
    expect(unsetRes.status).toBe(503)
    expect(unsetRes.headers.get("Cache-Control")).toBe("no-store")

    const invalidJsonRes = await postAuth("{not-json")
    expect(invalidJsonRes.status).toBe(400)
    expect(invalidJsonRes.headers.get("Cache-Control")).toBe("no-store")

    const missingTokenRes = await postAuth(JSON.stringify({ household: 1 }))
    expect(missingTokenRes.status).toBe(401)
    expect(missingTokenRes.headers.get("Cache-Control")).toBe("no-store")

    const wrongTokenRes = await postAuth(JSON.stringify({ token: "wrong", household: 1 }))
    expect(wrongTokenRes.status).toBe(401)

    const hh2MasterRes = await postAuth(JSON.stringify({ token: "tablet-secret", household: 2 }))
    expect(hh2MasterRes.status).toBe(401)

    const zeroHhRes = await postAuth(JSON.stringify({ token: "tablet-secret", household: 0 }))
    expect(zeroHhRes.status).toBe(401)

    const hh1OkRes = await postAuth(JSON.stringify({ token: "tablet-secret", household: 1 }))
    expect(hh1OkRes.status).toBe(200)
    expect(hh1OkRes.headers.get("Cache-Control")).toBe("no-store")
    expect(await hh1OkRes.json()).toEqual({ ok: true, household: 1 })

    const hh2Token = await deriveHouseholdVoiceToken("tablet-secret", 2)
    const hh2OkRes = await postAuth(JSON.stringify({ token: hh2Token, household: "2" }))
    expect(hh2OkRes.status).toBe(200)
    expect(hh2OkRes.headers.get("Cache-Control")).toBe("no-store")
    expect(await hh2OkRes.json()).toEqual({ ok: true, household: 2 })
  })

  it("renders high-contrast elder PWA HTML with pairing, trust badges, and compilable script", async () => {
    const res = await voiceCallRoute.request("/call?token=tablet-secret&household=1", {}, makeEnv())
    expect(res.status).toBe(200)
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer")
    const html = await res.text()
    expect(html).toContain("小花田待命中")
    expect(html).toContain("想跟小花田聊天 📞")
    expect(html).toContain("btn-callout")
    expect(html).toContain("接聽小花田")
    // 確認 iPad 主畫面配對、防詐安心提示與網址列密鑰清除機制存在，且不使用 inline 事件處理器。
    expect(html).toContain("history.replaceState")
    expect(html).toContain("panelSetup")
    expect(html).toContain("btnSaveSetup")
    expect(html).toContain("/call/auth")
    expect(html).toContain("不是詐騙")
    expect(html).toContain("audioHintBanner")
    expect(html).toContain("storageWarning")
    expect(html).toContain("btnReopenSetup")
    expect(html).toContain("setupInput.value = token")
    expect(html).toContain("persistAuth")
    expect(html).toContain("AUTH_TIMEOUT_MS")
    expect(html).toContain("fetchAuthWithTimeout")
    expect(html).toContain("AbortController")
    expect(html).toContain("isFullUrl")
    expect(html).not.toMatch(/\sonclick=/i)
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
    // 確認非預設 speaker 會同步持久化至 localStorage，避免主畫面 PWA 以固定 start_url (/call) 重開時切回 elder。
    expect(html).toContain("fob_voice_speaker")
    expect(html).toContain("sanitizeSpeakerKey")
    // 確認手動停止播放時會將 queuedMailbox 提升為 currentMailbox，避免新留言被卡住。
    expect(html).toMatch(
      /function stopMailboxAudio\(resetStatus\)[\s\S]*?if \(queuedMailbox\)[\s\S]*?currentMailbox = queuedMailbox;/
    )
    const scriptMatch = html.match(/<script(?:\s+nonce="([^"]+)")?>([\s\S]*?)<\/script>/)
    expect(scriptMatch?.[1]).toBeTruthy()
    expect(scriptMatch?.[2]).toBeTruthy()
    expect(res.headers.get("Content-Security-Policy")).toContain(`'nonce-${scriptMatch![1]}'`)
    expect(() => new Function(scriptMatch![2]!)).not.toThrow()

    const hh2Token = await deriveHouseholdVoiceToken("tablet-secret", 2)
    const hh2Res = await voiceCallRoute.request(
      `/call?token=${hh2Token}&household=2`,
      {},
      makeEnv()
    )
    expect(hh2Res.status).toBe(200)
  })

  it("validates token and proxies /call/ws to household Durable Object", async () => {
    const missingWs = await voiceCallRoute.request("/call/ws", {}, makeEnv())
    expect(missingWs.status).toBe(401)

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

    // 選填合法 speaker / profile 會正規化為小寫轉交給該家庭房間；不合法或衝突參數直接 400 拒絕。
    const speakerWs = await voiceCallRoute.request(
      "/call/ws?mode=call&household=1&token=tablet-secret&speaker=Tester_1",
      { headers: { Upgrade: "websocket" } },
      env
    )
    expect(speakerWs.status).toBe(200)
    expect(await speakerWs.text()).toBe(
      "proxied:https://voice-room.internal/ws?mode=call&household=1&speaker=tester_1"
    )

    const badSpeakerWs = await voiceCallRoute.request(
      "/call/ws?mode=call&household=1&token=tablet-secret&speaker=elder:2",
      { headers: { Upgrade: "websocket" } },
      env
    )
    expect(badSpeakerWs.status).toBe(400)

    const conflictSpeakerWs = await voiceCallRoute.request(
      "/call/ws?mode=call&household=1&token=tablet-secret&speaker=dad&profile=mom",
      { headers: { Upgrade: "websocket" } },
      env
    )
    expect(conflictSpeakerWs.status).toBe(400)

    const badSpeakerPage = await voiceCallRoute.request(
      "/call?token=tablet-secret&speaker=../bad",
      {},
      env
    )
    expect(badSpeakerPage.status).toBe(400)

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
    const fetchSpy = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response("Not Found", { status: 404 })
    )
    const idFromNameSpy = vi.fn((name: string) => name as unknown as DurableObjectId)
    const env = makeEnv({
      VOICE_CALL_ROOM: {
        idFromName: idFromNameSpy,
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

    const nonScalarHh = await voiceCallRoute.request(
      "/call/decline",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tablet-secret"
        },
        body: JSON.stringify({ householdId: { toString: null }, callId: "call-1" })
      },
      env
    )
    expect(nonScalarHh.status).toBe(401)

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
    expect(idFromNameSpy).toHaveBeenCalledWith("household-1")
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [forwardUrl, forwardInit] = fetchSpy.mock.calls[0]!
    expect(forwardUrl).toBe("https://voice-room.internal/internal/decline")
    expect(forwardInit?.method).toBe("POST")
    expect(JSON.parse(String(forwardInit?.body ?? "{}"))).toEqual({
      householdId: 1,
      callId: "call-123"
    })
  })
})
