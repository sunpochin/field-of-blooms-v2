// 檔案用途：驗證 VIP 未回答提醒只在符合條件時發送一次。
// 所在層：test/scheduled；使用 FakeD1 驗證排程與通知目標。
// 主要關聯：src/scheduled/remind.ts、src/domain/dailyFlow.ts 與 LINE client。

import { describe, expect, it, vi, beforeEach } from "vitest"
import { FakeD1 } from "../testUtils/fakeD1"
import * as repo from "../../src/db/repo"
import type { Env } from "../../src/config/env"

vi.mock("../../src/line/client", () => ({
  pushText: vi.fn().mockResolvedValue(true),
  replyText: vi.fn().mockResolvedValue(true)
}))
vi.mock("../../src/telegram/client", () => ({ sendMessage: vi.fn().mockResolvedValue(true) }))

const { remindVipIfUnanswered } = await import("../../src/scheduled/remind")
const lineClient = await import("../../src/line/client")
const telegramClient = await import("../../src/telegram/client")

const asD1 = (fake: FakeD1) => fake as unknown as D1Database

const baseEnv: Env = {
  DB: undefined as unknown as D1Database,
  VOICE_BUCKET: undefined as unknown as R2Bucket,
  LINE_CHANNEL_SECRET: "secret",
  LINE_CHANNEL_ACCESS_TOKEN: "line-token",
  TELEGRAM_BOT_TOKEN: "tg-token",
  TELEGRAM_WEBHOOK_SECRET: "tg-secret",
  MOM_LINE_USER_ID: "MOM_LINE",
  LINE_GROUP_ID: "LINE_GROUP",
  MOM_TELEGRAM_CHAT_ID: "MOM_TG",
  SON_LINE_USER_ID: "SON_LINE",
  SON_TELEGRAM_CHAT_ID: "SON_TG"
}

describe("remindVipIfUnanswered — VIP 單次提醒，只此一次", () => {
  let fake: FakeD1

  beforeEach(() => {
    fake = new FakeD1()
    vi.clearAllMocks()
    vi.setSystemTime(new Date("2026-07-06T11:00:00Z")) // 台北 19:00
  })

  it("does nothing when there is no question today", async () => {
    await remindVipIfUnanswered(baseEnv, asD1(fake), 1)
    expect(lineClient.pushText).not.toHaveBeenCalled()
  })

  it("reminds once when still unanswered", async () => {
    const prompt = fake.addPrompt({ text_zh: "题目" })
    await repo.createSession(asD1(fake), "2026-07-06", prompt.id)

    await remindVipIfUnanswered(baseEnv, asD1(fake), 1)

    expect(lineClient.pushText).toHaveBeenCalledWith(
      "LINE_GROUP",
      expect.stringContaining("今天的題目還在等妳"),
      "line-token",
      expect.any(Array)
    )
    expect(telegramClient.sendMessage).not.toHaveBeenCalled()
    const session = await repo.getSessionByDate(asD1(fake), "2026-07-06")
    expect(session?.reminded_at).not.toBeNull()
  })

  it("never sends a second reminder the same day", async () => {
    const prompt = fake.addPrompt({ text_zh: "题目" })
    await repo.createSession(asD1(fake), "2026-07-06", prompt.id)

    await remindVipIfUnanswered(baseEnv, asD1(fake), 1)
    vi.clearAllMocks()
    await remindVipIfUnanswered(baseEnv, asD1(fake), 1)

    expect(lineClient.pushText).not.toHaveBeenCalled()
  })

  it("does not remind once already answered or declined", async () => {
    const prompt = fake.addPrompt({ text_zh: "题目" })
    const sessionId = await repo.createSession(asD1(fake), "2026-07-06", prompt.id)
    await repo.updateSessionState(asD1(fake), sessionId, "DECLINED")

    await remindVipIfUnanswered(baseEnv, asD1(fake), 1)

    expect(lineClient.pushText).not.toHaveBeenCalled()
  })
})
