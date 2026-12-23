import { describe, it, expect, vi, afterEach } from "vitest"
import type { Env } from "../../src/config/env"

vi.mock("../../src/domain/adminCommands", () => ({
  handleAdminCommand: vi.fn().mockResolvedValue(null)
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
vi.mock("../../src/telegram/client", () => ({ sendMessage: vi.fn().mockResolvedValue(true) }))
vi.mock("../../src/ops/alert", () => ({ sendOpsAlert: vi.fn().mockResolvedValue(undefined) }))

const { webhookTelegramRoute } = await import("../../src/routes/webhookTelegram")
const adminCommands = await import("../../src/domain/adminCommands")
const dailyFlow = await import("../../src/domain/dailyFlow")
const familyMailbox = await import("../../src/domain/familyMailbox")
const telegramClient = await import("../../src/telegram/client")
const userResolver = await import("../../src/domain/userResolver")

const TEST_ENV = {
  TELEGRAM_WEBHOOK_SECRET: "test-secret",
  TELEGRAM_BOT_TOKEN: "bot-token",
  DB: {} as D1Database
} as Env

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

describe("POST /webhook/telegram", () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it("rejects requests with a missing or wrong secret token", async () => {
    const response = await webhookTelegramRoute.request(
      "/webhook/telegram",
      {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": "wrong" },
        body: JSON.stringify({ update_id: 1 })
      },
      TEST_ENV
    )

    expect(response.status).toBe(401)
  })

  it("routes a text message to handleMomMessage when it is not an admin command", async () => {
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    await webhookTelegramRoute.request(
      "/webhook/telegram",
      {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": "test-secret" },
        body: JSON.stringify({
          update_id: 1,
          message: { message_id: 1, chat: { id: 42 }, text: "蛋餅" }
        })
      },
      TEST_ENV,
      ctx
    )
    await waitForBackgroundTasks()

    expect(dailyFlow.handleMomMessage).toHaveBeenCalledWith(
      TEST_ENV,
      TEST_ENV.DB,
      "42",
      {
        channel: "telegram",
        kind: "text",
        text: "蛋餅"
      },
      1,
      true
    )
  })

  it("skips outbound sendMessage and skips handleMomMessage when it is an admin command", async () => {
    vi.mocked(adminCommands.handleAdminCommand).mockResolvedValueOnce("已暫停")
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    await webhookTelegramRoute.request(
      "/webhook/telegram",
      {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": "test-secret" },
        body: JSON.stringify({
          update_id: 1,
          message: { message_id: 1, chat: { id: 999 }, text: "暫停" }
        })
      },
      TEST_ENV,
      ctx
    )
    await waitForBackgroundTasks()

    // 暫時拿掉發到 Telegram bot 的訊息，之後補回；驗證 sendMessage 未被呼叫
    // 日後補回時請改回：expect(telegramClient.sendMessage).toHaveBeenCalledWith("999", "已暫停", "bot-token")
    expect(telegramClient.sendMessage).not.toHaveBeenCalled()
    expect(dailyFlow.handleMomMessage).not.toHaveBeenCalled()
  })

  it("routes a voice message with file id and duration converted to ms", async () => {
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    await webhookTelegramRoute.request(
      "/webhook/telegram",
      {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": "test-secret" },
        body: JSON.stringify({
          update_id: 1,
          message: { message_id: 1, chat: { id: 42 }, voice: { file_id: "f1", duration: 9 } }
        })
      },
      TEST_ENV,
      ctx
    )
    await waitForBackgroundTasks()

    expect(dailyFlow.handleMomMessage).toHaveBeenCalledWith(
      TEST_ENV,
      TEST_ENV.DB,
      "42",
      {
        channel: "telegram",
        kind: "voice",
        voiceRefId: "f1",
        durationMs: 9000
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

    await webhookTelegramRoute.request(
      "/webhook/telegram",
      {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": "test-secret" },
        body: JSON.stringify({
          update_id: 1,
          message: { message_id: 1, chat: { id: 888 }, text: "阿嬤我週末去看妳" }
        })
      },
      TEST_ENV,
      ctx
    )
    await waitForBackgroundTasks()

    expect(familyMailbox.handleFamilyMailboxMessage).toHaveBeenCalledWith(
      TEST_ENV,
      TEST_ENV.DB,
      {
        channel: "telegram",
        kind: "text",
        text: "阿嬤我週末去看妳",
        senderLabel: "家人"
      },
      9
    )
  })

  it("routes shared feature buttons from a family chat to handleMomMessage", async () => {
    vi.mocked(userResolver.resolveIdentity).mockResolvedValueOnce({
      householdId: 9,
      role: "family",
      label: "家人",
      canAdmin: false,
      source: "db"
    })
    const { ctx, waitForBackgroundTasks } = createExecutionContext()

    await webhookTelegramRoute.request(
      "/webhook/telegram",
      {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": "test-secret" },
        body: JSON.stringify({
          update_id: 1,
          message: { message_id: 1, chat: { id: 888 }, text: "🌿 東方智慧" }
        })
      },
      TEST_ENV,
      ctx
    )
    await waitForBackgroundTasks()

    expect(dailyFlow.handleMomMessage).toHaveBeenCalledWith(
      TEST_ENV,
      TEST_ENV.DB,
      "888",
      {
        channel: "telegram",
        kind: "text",
        text: "🌿 東方智慧"
      },
      9,
      true
    )
    expect(familyMailbox.handleFamilyMailboxMessage).not.toHaveBeenCalled()
  })
})
