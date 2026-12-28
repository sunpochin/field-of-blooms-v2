// 檔案用途：驗證每週摘要只送參與統計，不推論照護者或長輩能力。
// 所在層：test/scheduled；以 FakeD1 建立最小摘要資料並檢查 LINE 目標。
// 主要關聯：src/scheduled/weeklyDigest.ts、src/domain/participationSummary.ts。

import { describe, expect, it, vi, beforeEach } from "vitest"
import { FakeD1 } from "../testUtils/fakeD1"
import * as repo from "../../src/db/repo"
import type { Env } from "../../src/config/env"

vi.mock("../../src/line/client", () => ({ pushText: vi.fn().mockResolvedValue(true) }))

const { sendWeeklyDigest } = await import("../../src/scheduled/weeklyDigest")
const lineClient = await import("../../src/line/client")

const asD1 = (fake: FakeD1) => fake as unknown as D1Database

const baseEnv: Env = {
  DB: undefined as unknown as D1Database,
  VOICE_BUCKET: undefined as unknown as R2Bucket,
  LINE_CHANNEL_SECRET: "secret",
  LINE_CHANNEL_ACCESS_TOKEN: "line-token",
  MOM_LINE_USER_ID: "MOM_LINE",
  LINE_GROUP_ID: "LINE_GROUP",
  SON_LINE_USER_ID: "SON_LINE"
}

describe("sendWeeklyDigest — 只呈現參與率，不做認知推論（PLAN.md §2.2 f）", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.setSystemTime(new Date("2026-07-06T12:00:00Z")) // 台北週日 20:00
  })

  it("sends participation-only stats to caregivers in the LINE group", async () => {
    const fake = new FakeD1()
    const prompt = fake.addPrompt({ text_zh: "题目" })
    const sessionId = await repo.createSession(asD1(fake), "2026-07-05", prompt.id)
    await repo.recordAnswer(asD1(fake), sessionId, "line", "voice", 20)
    await repo.updateSessionState(asD1(fake), sessionId, "DONE")
    await repo.recordVoiceCallStats(asD1(fake), 1, "2026-07-05", {
      answeredCalls: 2,
      missedCalls: 1,
      durationSec: 185,
      turns: 8
    })

    await sendWeeklyDigest(baseEnv, asD1(fake))

    expect(lineClient.pushText).toHaveBeenCalledWith(
      "SON_LINE",
      expect.stringContaining("完成 1/1 天"),
      "line-token"
    )
    expect(lineClient.pushText).toHaveBeenCalledWith(
      "SON_LINE",
      expect.stringContaining("語音電話：接聽 2 通（共 3 分 5 秒），未接 1 通"),
      "line-token"
    )
  })

  it("skips duplicate slotKey and throws when all caregiver pushes fail", async () => {
    const fake = new FakeD1()
    await sendWeeklyDigest(baseEnv, asD1(fake), 1, "2026-07-05T20:00")
    await sendWeeklyDigest(baseEnv, asD1(fake), 1, "2026-07-05T20:00")
    expect(lineClient.pushText).toHaveBeenCalledOnce()

    vi.mocked(lineClient.pushText).mockResolvedValueOnce(false)
    await expect(sendWeeklyDigest(baseEnv, asD1(fake), 1, "2026-07-12T20:00")).rejects.toThrow(
      "weeklyDigest push failed"
    )
    expect(await repo.getLastSentSlot(asD1(fake), "weekly_digest", 1)).toBeNull()

    // 失敗釋放 slot 後可重試成功
    await sendWeeklyDigest(baseEnv, asD1(fake), 1, "2026-07-12T20:00")
    expect(await repo.getLastSentSlot(asD1(fake), "weekly_digest", 1)).toBe("2026-07-12T20:00")
  })
})

describe("formatWeeklyDigestMarkdown", () => {
  it("formats a vault-safe summary without storing conversation content", async () => {
    const { formatWeeklyDigestMarkdown } = await import("../../src/domain/participationSummary")

    const text = formatWeeklyDigestMarkdown(
      { answeredDays: 2, declinedDays: 1, totalDays: 3, avgVoiceDurationSec: 24.6 },
      "2026-06-29",
      "2026-07-06"
    )

    expect(text).toContain("# 小花田週摘要 2026-06-29 ~ 2026-07-06")
    expect(text).toContain("完成：2/3 天")
    expect(text).toContain("語音平均長度：25 秒")
    expect(text).toContain("不做認知表現推論")
  })
})
