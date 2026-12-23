// 檔案用途：測試排程 Duolingo 學英文進度關心發送邏輯（LINE 群組綁定檢查、暫停檢查與保留快速回覆按鈕）。
// 所在層：test/scheduled；以 FakeD1 驗證排程訊息發送與 mock 呼叫。
// 主要關聯：src/scheduled/duolingoCheckIn.ts、src/domain/chat.ts 與 src/domain/dailyFlow.ts。

import { describe, expect, it, vi, beforeEach } from "vitest"
import { FakeD1 } from "../testUtils/fakeD1"
import * as repo from "../../src/db/repo"
import type { Env } from "../../src/config/env"

vi.mock("../../src/domain/chat", () => ({
  generateDuolingoCheckIn: vi
    .fn()
    .mockResolvedValue("今天有打開 Duolingo 學幾句英文嗎？每天玩一點就很棒喔 🌼")
}))
vi.mock("../../src/domain/dailyFlow", () => ({
  pushToMom: vi.fn().mockResolvedValue([true, true])
}))

const { sendDuolingoCheckIn } = await import("../../src/scheduled/duolingoCheckIn")
const chat = await import("../../src/domain/chat")
const dailyFlow = await import("../../src/domain/dailyFlow")

const asD1 = (fake: FakeD1) => fake as unknown as D1Database
const baseEnv = { GEMINI_API_KEY: "key" } as Env

describe("sendDuolingoCheckIn", () => {
  beforeEach(() => vi.clearAllMocks())

  it("sends to the remembered LINE group with quick replies enabled", async () => {
    const fake = new FakeD1()
    await repo.setLineGroupId(asD1(fake), "GROUP_1")

    await sendDuolingoCheckIn(baseEnv, asD1(fake))

    expect(chat.generateDuolingoCheckIn).toHaveBeenCalledWith(baseEnv, asD1(fake), 1)
    // 第四個參數為 true，確保保留下方經文與聊天快速回覆按鈕
    expect(dailyFlow.pushToMom).toHaveBeenCalledWith(
      baseEnv,
      asD1(fake),
      "今天有打開 Duolingo 學幾句英文嗎？每天玩一點就很棒喔 🌼",
      true,
      undefined,
      1
    )
  })

  it("does nothing when no LINE group has been remembered", async () => {
    await sendDuolingoCheckIn(baseEnv, asD1(new FakeD1()))

    expect(chat.generateDuolingoCheckIn).not.toHaveBeenCalled()
    expect(dailyFlow.pushToMom).not.toHaveBeenCalled()
  })

  it("does nothing when the household is paused", async () => {
    const fake = new FakeD1()
    await repo.setLineGroupId(asD1(fake), "GROUP_1")
    await repo.setConfig(asD1(fake), "paused", "true")

    await sendDuolingoCheckIn(baseEnv, asD1(fake))

    expect(chat.generateDuolingoCheckIn).not.toHaveBeenCalled()
    expect(dailyFlow.pushToMom).not.toHaveBeenCalled()
  })
})
