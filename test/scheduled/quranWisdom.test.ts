// 檔案用途：測試排程古蘭經解讀發送邏輯（LINE 群組綁定檢查、暫停檢查與訊息推送）。
// 所在層：test/scheduled；以 FakeD1 驗證排程訊息發送與 mock 呼叫。
// 主要關聯：src/scheduled/quranWisdom.ts、src/domain/chat.ts 與 src/domain/dailyFlow.ts。

import { describe, expect, it, vi, beforeEach } from "vitest"
import { FakeD1 } from "../testUtils/fakeD1"
import * as repo from "../../src/db/repo"
import type { Env } from "../../src/config/env"

vi.mock("../../src/domain/chat", () => ({
  generateQuranReply: vi.fn().mockResolvedValue("願您今天心裡安定 🌼"),
  pickRandomQuranVerse: vi.fn().mockReturnValue({ id: "93-3" })
}))
vi.mock("../../src/domain/dailyFlow", () => ({
  pushToMom: vi.fn().mockResolvedValue([true, true])
}))

const { sendQuranWisdom } = await import("../../src/scheduled/quranWisdom")
const chat = await import("../../src/domain/chat")
const dailyFlow = await import("../../src/domain/dailyFlow")

const asD1 = (fake: FakeD1) => fake as unknown as D1Database
const baseEnv = { GEMINI_API_KEY: "key" } as Env

describe("sendQuranWisdom", () => {
  beforeEach(() => vi.clearAllMocks())

  it("sends only to the remembered LINE group", async () => {
    const fake = new FakeD1()
    await repo.setLineGroupId(asD1(fake), "GROUP_1")

    await sendQuranWisdom(baseEnv, asD1(fake))

    expect(chat.generateQuranReply).toHaveBeenCalledWith(baseEnv, asD1(fake), { id: "93-3" }, 1)
    expect(dailyFlow.pushToMom).toHaveBeenCalledWith(
      baseEnv,
      asD1(fake),
      "願您今天心裡安定 🌼",
      true,
      undefined,
      1
    )
  })

  it("does nothing when no LINE group has been remembered", async () => {
    await sendQuranWisdom(baseEnv, asD1(new FakeD1()))

    expect(chat.generateQuranReply).not.toHaveBeenCalled()
    expect(dailyFlow.pushToMom).not.toHaveBeenCalled()
  })

  it("does nothing when the household is paused", async () => {
    const fake = new FakeD1()
    await repo.setLineGroupId(asD1(fake), "GROUP_1")
    await repo.setConfig(asD1(fake), "paused", "true")

    await sendQuranWisdom(baseEnv, asD1(fake))

    expect(chat.generateQuranReply).not.toHaveBeenCalled()
    expect(dailyFlow.pushToMom).not.toHaveBeenCalled()
  })
})
