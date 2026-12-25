// 檔案用途：測試週三、週四早上 8:30 社區據點聚會提醒發送邏輯（LINE 群組綁定檢查、暫停檢查與保留快速回覆按鈕）。
// 所在層：test/scheduled；以 FakeD1 驗證排程訊息發送與 mock 呼叫。
// 主要關聯：src/scheduled/reheGathering.ts、src/domain/chat.ts 與 src/domain/dailyFlow.ts。

import { describe, expect, it, vi, beforeEach } from "vitest"
import { FakeD1 } from "../testUtils/fakeD1"
import * as repo from "../../src/db/repo"
import type { Env } from "../../src/config/env"

vi.mock("../../src/domain/chat", () => ({
  generateReheGatheringReminder: vi
    .fn()
    .mockResolvedValue("早安！今天早上要去社區據點參加聚會喔 🌼")
}))
vi.mock("../../src/domain/dailyFlow", () => ({
  pushToMom: vi.fn().mockResolvedValue([true, true])
}))

const { sendReheGatheringReminder } = await import("../../src/scheduled/reheGathering")
const chat = await import("../../src/domain/chat")
const dailyFlow = await import("../../src/domain/dailyFlow")

const asD1 = (fake: FakeD1) => fake as unknown as D1Database
const baseEnv = { GEMINI_API_KEY: "key" } as Env

describe("sendReheGatheringReminder", () => {
  beforeEach(() => vi.clearAllMocks())

  it("sends Wednesday reminder with quick replies enabled", async () => {
    const fake = new FakeD1()
    await repo.setLineGroupId(asD1(fake), "GROUP_1")

    await sendReheGatheringReminder(baseEnv, asD1(fake), 1, 3)

    expect(chat.generateReheGatheringReminder).toHaveBeenCalledWith(baseEnv, asD1(fake), "週三", 1)
    expect(dailyFlow.pushToMom).toHaveBeenCalledWith(
      baseEnv,
      asD1(fake),
      "早安！今天早上要去社區據點參加聚會喔 🌼",
      true,
      undefined,
      1
    )
  })

  it("passes 週四 when weekday is Thursday", async () => {
    const fake = new FakeD1()
    await repo.setLineGroupId(asD1(fake), "GROUP_1")

    await sendReheGatheringReminder(baseEnv, asD1(fake), 1, 4)

    expect(chat.generateReheGatheringReminder).toHaveBeenCalledWith(baseEnv, asD1(fake), "週四", 1)
  })

  it("records bot turn, skips duplicate slotKey, and throws when pushToMom fails", async () => {
    const fake = new FakeD1()
    await repo.setLineGroupId(asD1(fake), "GROUP_1")

    await sendReheGatheringReminder(baseEnv, asD1(fake), 1, 3, "2026-07-08T08:30")
    expect(fake.chatTurns).toHaveLength(1)
    expect(fake.chatTurns[0]).toMatchObject({ role: "bot" })

    await sendReheGatheringReminder(baseEnv, asD1(fake), 1, 3, "2026-07-08T08:30")
    expect(dailyFlow.pushToMom).toHaveBeenCalledOnce()

    vi.mocked(dailyFlow.pushToMom).mockResolvedValueOnce([false])
    await expect(
      sendReheGatheringReminder(baseEnv, asD1(fake), 1, 4, "2026-07-09T08:30")
    ).rejects.toThrow("reheGathering push failed")
    expect(await repo.getLastSentSlot(asD1(fake), "rehe_gathering", 1)).toBeNull()

    // 釋放失敗的 slot 後重試可重新搶佔並成功發送
    await sendReheGatheringReminder(baseEnv, asD1(fake), 1, 4, "2026-07-09T08:30")
    expect(await repo.getLastSentSlot(asD1(fake), "rehe_gathering", 1)).toBe("2026-07-09T08:30")
  })

  it("does nothing when no LINE group has been remembered or paused", async () => {
    await sendReheGatheringReminder(baseEnv, asD1(new FakeD1()), 1, 3)
    expect(chat.generateReheGatheringReminder).not.toHaveBeenCalled()

    const fake = new FakeD1()
    await repo.setLineGroupId(asD1(fake), "GROUP_1")
    await repo.setConfig(asD1(fake), "paused", "true")
    await sendReheGatheringReminder(baseEnv, asD1(fake), 1, 3)
    expect(chat.generateReheGatheringReminder).not.toHaveBeenCalled()
  })

  it("supports custom weekday labels and skips without claiming slot when gathering reminder is disabled", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 2 })
    await repo.setLineGroupId(asD1(fake), "GROUP_2", 2)
    await repo.setHouseholdSettings(asD1(fake), 2, {
      enableGatheringReminder: true,
      gatheringWeekdays: [2]
    })

    await sendReheGatheringReminder(baseEnv, asD1(fake), 2, 2, "2026-07-07T08:30")
    expect(chat.generateReheGatheringReminder).toHaveBeenCalledWith(baseEnv, asD1(fake), "週二", 2)

    vi.clearAllMocks()
    await repo.setHouseholdSettings(asD1(fake), 2, {
      enableGatheringReminder: false
    })
    await sendReheGatheringReminder(baseEnv, asD1(fake), 2, 2, "2026-07-14T08:30")
    expect(chat.generateReheGatheringReminder).not.toHaveBeenCalled()
    expect(await repo.getLastSentSlot(asD1(fake), "rehe_gathering", 2)).toBe("2026-07-07T08:30")
  })
})
