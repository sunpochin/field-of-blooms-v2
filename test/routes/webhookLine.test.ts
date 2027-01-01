// 檔案用途：測試 LINE Webhook 簽章驗證、管理指令分流、私聊與群組來源目標傳遞。
// 所在層：test/routes；以 mock domain handler 驗證 webhook 路由與事件欄位解析。
// 主要關聯：src/routes/webhookLine.ts、src/domain/dailyFlow.ts 與 src/domain/familyMailbox.ts。

import { describe, it, expect, vi, afterEach } from "vitest"
import type { Env } from "../../src/config/env"

vi.mock("../../src/domain/adminCommands", () => ({
  handleAdminCommand: vi.fn().mockResolvedValue(null),
  isAdmin: vi.fn().mockReturnValue(false)
}))
vi.mock("../../src/domain/photoPrompts", () => ({
  handleAdminPhotoUpload: vi.fn().mockResolvedValue(undefined),
  handleAdminNonImageWhileDrafting: vi.fn().mockResolvedValue(undefined)
}))
vi.mock("../../src/domain/dailyFlow", () => ({
  handleMomMessage: vi.fn().mockResolvedValue(undefined)
}))
vi.mock("../../src/domain/familyMailbox", () => ({
  handleFamilyMailboxMessage: vi.fn().mockResolvedValue(undefined)
}))
vi.mock("../../src/domain/userResolver", () => ({
  resolveIdentity: vi.fn().mockResolvedValue({
    householdId: 1,
    role: "elder",
    label: "媽媽",
    canAdmin: false,
    source: "env"
  })
}))
vi.mock("../../src/ops/alert", () => ({ sendOpsAlert: vi.fn().mockResolvedValue(undefined) }))

const repo = await import("../../src/db/repo")
const { webhookLineRoute } = await import("../../src/routes/webhookLine")
const adminCommands = await import("../../src/domain/adminCommands")
const photoPrompts = await import("../../src/domain/photoPrompts")
const dailyFlow = await import("../../src/domain/dailyFlow")
const familyMailbox = await import("../../src/domain/familyMailbox")
const userResolver = await import("../../src/domain/userResolver")
const { FakeD1 } = await import("../testUtils/fakeD1")

const CHANNEL_SECRET = "test-channel-secret"

const TEST_ENV = {
  LINE_CHANNEL_SECRET: CHANNEL_SECRET,
  LINE_CHANNEL_ACCESS_TOKEN: "test-access-token",
  DB: {} as D1Database
} as Env

const signBody = async (rawBody: string): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(CHANNEL_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  )
  const bytes = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody))
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
}

const createExecutionContext = () => {
  const tasks: Promise<unknown>[] = []
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => {
      tasks.push(promise)
    },
    passThroughOnException: () => undefined
  } as ExecutionContext
  return { ctx, waitForBackgroundTasks: () => Promise.all(tasks) }
}

describe("POST /webhook/line", () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it("rejects requests with an invalid signature", async () => {
    const rawBody = JSON.stringify({ events: [] })

    const response = await webhookLineRoute.request(
      "/webhook/line",
      { method: "POST", headers: { "x-line-signature": "bogus" }, body: rawBody },
      TEST_ENV
    )

    expect(response.status).toBe(401)
  })

  it("routes a text event to handleMomMessage when it is not an admin command", async () => {
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const rawBody = JSON.stringify({
      events: [
        {
          type: "message",
          replyToken: "r1",
          source: { userId: "U1" },
          message: { type: "text", text: "蛋餅" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    const response = await webhookLineRoute.request(
      "/webhook/line",
      { method: "POST", headers: { "x-line-signature": signature }, body: rawBody },
      TEST_ENV,
      ctx
    )
    await waitForBackgroundTasks()

    expect(response.status).toBe(200)
    expect(dailyFlow.handleMomMessage).toHaveBeenCalledWith(
      TEST_ENV,
      TEST_ENV.DB,
      "U1",
      {
        channel: "line",
        kind: "text",
        text: "蛋餅",
        lineReplyToken: "r1",
        lineReplyTargetId: "U1"
      },
      1,
      true
    )
  })

  it("replies directly and skips handleMomMessage when it is an admin command", async () => {
    vi.mocked(adminCommands.handleAdminCommand).mockResolvedValueOnce("狀態：ASKED")
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }))
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    const rawBody = JSON.stringify({
      events: [
        {
          type: "message",
          replyToken: "r1",
          source: { userId: "SON" },
          message: { type: "text", text: "狀態" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    await webhookLineRoute.request(
      "/webhook/line",
      { method: "POST", headers: { "x-line-signature": signature }, body: rawBody },
      TEST_ENV,
      ctx
    )
    await waitForBackgroundTasks()

    expect(dailyFlow.handleMomMessage).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it("routes an audio event to handleMomMessage with the message id and duration", async () => {
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const rawBody = JSON.stringify({
      events: [
        {
          type: "message",
          replyToken: "r2",
          source: { userId: "U1" },
          message: { type: "audio", id: "m1", duration: 8000 }
        }
      ]
    })
    const signature = await signBody(rawBody)

    await webhookLineRoute.request(
      "/webhook/line",
      { method: "POST", headers: { "x-line-signature": signature }, body: rawBody },
      TEST_ENV,
      ctx
    )
    await waitForBackgroundTasks()

    expect(dailyFlow.handleMomMessage).toHaveBeenCalledWith(
      TEST_ENV,
      TEST_ENV.DB,
      "U1",
      {
        channel: "line",
        kind: "voice",
        voiceRefId: "m1",
        durationMs: 8000,
        lineReplyToken: "r2",
        lineReplyTargetId: "U1"
      },
      1,
      true
    )
  })

  it("routes non-mom family text to the family mailbox with the sender label", async () => {
    vi.mocked(userResolver.resolveIdentity).mockResolvedValueOnce({
      householdId: 9,
      role: "family",
      label: "家人",
      canAdmin: false,
      source: "db"
    })
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const rawBody = JSON.stringify({
      events: [
        {
          type: "message",
          replyToken: "r3",
          source: { userId: "GRANDCHILD" },
          message: { type: "text", text: "阿嬤我週末去看妳" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    await webhookLineRoute.request(
      "/webhook/line",
      { method: "POST", headers: { "x-line-signature": signature }, body: rawBody },
      TEST_ENV,
      ctx
    )
    await waitForBackgroundTasks()

    expect(familyMailbox.handleFamilyMailboxMessage).toHaveBeenCalledWith(
      TEST_ENV,
      TEST_ENV.DB,
      {
        channel: "line",
        kind: "text",
        text: "阿嬤我週末去看妳",
        senderLabel: "家人"
      },
      9
    )
  })

  it("does not echo normal family chat inside a LINE group back to the family mailbox", async () => {
    vi.mocked(userResolver.resolveIdentity).mockResolvedValueOnce({
      householdId: 9,
      role: "family",
      label: "家人",
      canAdmin: false,
      source: "db"
    })
    const fake = new FakeD1()
    const envWithFake = { ...TEST_ENV, DB: fake as unknown as D1Database }
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const rawBody = JSON.stringify({
      events: [
        {
          type: "message",
          replyToken: "group-ack",
          source: { userId: "GRANDCHILD", groupId: "G1" },
          message: { type: "text", text: "阿嬤我到家了" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    await webhookLineRoute.request(
      "/webhook/line",
      { method: "POST", headers: { "x-line-signature": signature }, body: rawBody },
      envWithFake,
      ctx
    )
    await waitForBackgroundTasks()

    expect(familyMailbox.handleFamilyMailboxMessage).not.toHaveBeenCalled()
    expect(await repo.getLineGroupId(fake as unknown as D1Database, 9)).toBe("G1")
  })

  it("does not overwrite an already-bound line_group_id when a different group sends a message", async () => {
    const fake = new FakeD1()
    await repo.setLineGroupId(fake as unknown as D1Database, "PRIMARY_GROUP", 1)
    const envWithFake = { ...TEST_ENV, DB: fake as unknown as D1Database }
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const rawBody = JSON.stringify({
      events: [
        {
          type: "message",
          replyToken: "r-hijack",
          source: { userId: "U1", groupId: "OTHER_GROUP" },
          message: { type: "text", text: "嗨" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    await webhookLineRoute.request(
      "/webhook/line",
      { method: "POST", headers: { "x-line-signature": signature }, body: rawBody },
      envWithFake,
      ctx
    )
    await waitForBackgroundTasks()

    expect(await repo.getLineGroupId(fake as unknown as D1Database, 1)).toBe("PRIMARY_GROUP")
  })

  it("routes elder sticker events to handleMomMessage(other) and ignores family stickers", async () => {
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const rawBody = JSON.stringify({
      events: [
        {
          type: "message",
          replyToken: "r-sticker",
          source: { userId: "U1", groupId: "G1" },
          message: { type: "sticker" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    await webhookLineRoute.request(
      "/webhook/line",
      { method: "POST", headers: { "x-line-signature": signature }, body: rawBody },
      TEST_ENV,
      ctx
    )
    await waitForBackgroundTasks()

    expect(dailyFlow.handleMomMessage).toHaveBeenCalledWith(
      TEST_ENV,
      TEST_ENV.DB,
      "U1",
      {
        channel: "line",
        kind: "other",
        lineReplyToken: "r-sticker",
        lineReplyTargetId: "G1"
      },
      1,
      true
    )

    vi.clearAllMocks()
    vi.mocked(userResolver.resolveIdentity).mockResolvedValueOnce({
      householdId: 1,
      role: "family",
      label: "家人",
      canAdmin: false,
      source: "db"
    })
    const ctx2 = createExecutionContext()
    await webhookLineRoute.request(
      "/webhook/line",
      { method: "POST", headers: { "x-line-signature": signature }, body: rawBody },
      TEST_ENV,
      ctx2.ctx
    )
    await ctx2.waitForBackgroundTasks()

    expect(dailyFlow.handleMomMessage).not.toHaveBeenCalled()
  })

  it("routes shared feature buttons from a family group member to handleMomMessage", async () => {
    vi.mocked(userResolver.resolveIdentity).mockResolvedValueOnce({
      householdId: 9,
      role: "family",
      label: "家人",
      canAdmin: false,
      source: "db"
    })
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const rawBody = JSON.stringify({
      events: [
        {
          type: "message",
          replyToken: "group-reply",
          source: { userId: "SON", groupId: "G1" },
          message: { type: "text", text: "🌿 東方智慧" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    await webhookLineRoute.request(
      "/webhook/line",
      { method: "POST", headers: { "x-line-signature": signature }, body: rawBody },
      TEST_ENV,
      ctx
    )
    await waitForBackgroundTasks()

    expect(dailyFlow.handleMomMessage).toHaveBeenCalledWith(
      TEST_ENV,
      TEST_ENV.DB,
      "SON",
      {
        channel: "line",
        kind: "text",
        text: "🌿 東方智慧",
        lineReplyToken: "group-reply",
        lineReplyTargetId: "G1"
      },
      9,
      true
    )
    expect(familyMailbox.handleFamilyMailboxMessage).not.toHaveBeenCalled()
  })

  it("routes caregiver DM image events to handleAdminPhotoUpload and ignores group/room images", async () => {
    vi.mocked(userResolver.resolveIdentity).mockResolvedValueOnce({
      householdId: 2,
      role: "caregiver",
      label: "女兒",
      canAdmin: true,
      source: "db"
    })
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const dmBody = JSON.stringify({
      events: [
        {
          type: "message",
          replyToken: "r-img",
          source: { userId: "CAREGIVER_2" },
          message: { type: "image", id: "img-999" }
        }
      ]
    })
    await webhookLineRoute.request(
      "/webhook/line",
      {
        method: "POST",
        headers: { "x-line-signature": await signBody(dmBody) },
        body: dmBody
      },
      TEST_ENV,
      ctx
    )
    await waitForBackgroundTasks()

    expect(photoPrompts.handleAdminPhotoUpload).toHaveBeenCalledWith(TEST_ENV, TEST_ENV.DB, {
      householdId: 2,
      senderId: "CAREGIVER_2",
      messageId: "img-999",
      replyToken: "r-img",
      isAuthorized: true
    })

    // 非管理員私訊傳圖：仍傳入 isAuthorized: false 讓 handler 明確回覆拒絕
    vi.clearAllMocks()
    vi.mocked(userResolver.resolveIdentity).mockResolvedValueOnce({
      householdId: 2,
      role: "family",
      label: "孫女",
      canAdmin: false,
      source: "db"
    })
    const ctxDeny = createExecutionContext()
    await webhookLineRoute.request(
      "/webhook/line",
      {
        method: "POST",
        headers: { "x-line-signature": await signBody(dmBody) },
        body: dmBody
      },
      TEST_ENV,
      ctxDeny.ctx
    )
    await ctxDeny.waitForBackgroundTasks()

    expect(photoPrompts.handleAdminPhotoUpload).toHaveBeenCalledWith(TEST_ENV, TEST_ENV.DB, {
      householdId: 2,
      senderId: "CAREGIVER_2",
      messageId: "img-999",
      replyToken: "r-img",
      isAuthorized: false
    })

    // 群組與多人聊天室內非長輩傳圖：完全忽略不插話
    for (const source of [
      { userId: "CAREGIVER_2", groupId: "G2" },
      { type: "room", userId: "CAREGIVER_2", roomId: "ROOM_2" }
    ]) {
      vi.clearAllMocks()
      vi.mocked(userResolver.resolveIdentity).mockResolvedValueOnce({
        householdId: 2,
        role: "caregiver",
        label: "女兒",
        canAdmin: true,
        source: "db"
      })
      const sharedBody = JSON.stringify({
        events: [
          {
            type: "message",
            replyToken: "r-img-shared",
            source,
            message: { type: "image", id: "img-1000" }
          }
        ]
      })
      const ctxShared = createExecutionContext()
      await webhookLineRoute.request(
        "/webhook/line",
        {
          method: "POST",
          headers: { "x-line-signature": await signBody(sharedBody) },
          body: sharedBody
        },
        TEST_ENV,
        ctxShared.ctx
      )
      await ctxShared.waitForBackgroundTasks()

      expect(photoPrompts.handleAdminPhotoUpload).not.toHaveBeenCalled()
      expect(dailyFlow.handleMomMessage).not.toHaveBeenCalled()
    }
  })

  it("reminds an authorized admin sending a sticker in DM when a photo draft is active", async () => {
    vi.mocked(userResolver.resolveIdentity).mockResolvedValueOnce({
      householdId: 2,
      role: "caregiver",
      label: "女兒",
      canAdmin: true,
      source: "db"
    })
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const body = JSON.stringify({
      events: [
        {
          type: "message",
          replyToken: "r-st",
          source: { userId: "CAREGIVER_2" },
          message: { type: "sticker" }
        }
      ]
    })
    await webhookLineRoute.request(
      "/webhook/line",
      { method: "POST", headers: { "x-line-signature": await signBody(body) }, body },
      TEST_ENV,
      ctx
    )
    await waitForBackgroundTasks()

    expect(photoPrompts.handleAdminNonImageWhileDrafting).toHaveBeenCalledWith(
      TEST_ENV,
      TEST_ENV.DB,
      2,
      "CAREGIVER_2",
      "r-st"
    )
  })

  it("forwards roomId to handleAdminCommand and keeps room messages out of family mailbox", async () => {
    vi.mocked(userResolver.resolveIdentity).mockResolvedValueOnce({
      householdId: 1,
      role: "caregiver",
      label: "兒子",
      canAdmin: true,
      source: "db"
    })
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const rawBody = JSON.stringify({
      events: [
        {
          type: "message",
          replyToken: "room-reply",
          source: { type: "room", userId: "SON_LINE", roomId: "ROOM_1" },
          message: { type: "text", text: "設定" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    await webhookLineRoute.request(
      "/webhook/line",
      { method: "POST", headers: { "x-line-signature": signature }, body: rawBody },
      TEST_ENV,
      ctx
    )
    await waitForBackgroundTasks()

    expect(adminCommands.handleAdminCommand).toHaveBeenCalledWith(
      TEST_ENV,
      TEST_ENV.DB,
      "line",
      "SON_LINE",
      "設定",
      {
        householdId: 1,
        role: "caregiver",
        canAdmin: true,
        lineGroupId: undefined,
        lineRoomId: "ROOM_1"
      }
    )
    expect(familyMailbox.handleFamilyMailboxMessage).not.toHaveBeenCalled()
  })

  it("passes non-admin caregiver role to handleAdminCommand and prevents feedback commands from leaking to mailbox", async () => {
    vi.mocked(userResolver.resolveIdentity).mockResolvedValueOnce({
      householdId: 1,
      role: "caregiver",
      label: "女兒",
      canAdmin: false,
      source: "db"
    })
    vi.mocked(adminCommands.handleAdminCommand).mockResolvedValueOnce(
      "已記下這次通話回饋：「👍 聊得自然」"
    )
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }))
    const { ctx, waitForBackgroundTasks } = createExecutionContext()
    const rawBody = JSON.stringify({
      events: [
        {
          type: "message",
          replyToken: "fb-reply",
          source: { userId: "CAREGIVER_DM" },
          message: { type: "text", text: "通話回饋 👍 聊得自然" }
        }
      ]
    })
    const signature = await signBody(rawBody)

    await webhookLineRoute.request(
      "/webhook/line",
      { method: "POST", headers: { "x-line-signature": signature }, body: rawBody },
      TEST_ENV,
      ctx
    )
    await waitForBackgroundTasks()

    expect(adminCommands.handleAdminCommand).toHaveBeenCalledWith(
      TEST_ENV,
      TEST_ENV.DB,
      "line",
      "CAREGIVER_DM",
      "通話回饋 👍 聊得自然",
      {
        householdId: 1,
        role: "caregiver",
        canAdmin: false,
        lineGroupId: undefined,
        lineRoomId: undefined
      }
    )
    expect(dailyFlow.handleMomMessage).not.toHaveBeenCalled()
    expect(familyMailbox.handleFamilyMailboxMessage).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })
})
