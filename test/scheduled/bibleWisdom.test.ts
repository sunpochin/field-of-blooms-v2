import { describe, expect, it, vi, beforeEach } from "vitest"
import { FakeD1 } from "../testUtils/fakeD1"
import * as repo from "../../src/db/repo"
import type { Env } from "../../src/config/env"

vi.mock("../../src/domain/chat", () => ({
  generateBibleReply: vi.fn().mockResolvedValue("願您今天心裡平安 🌼"),
  pickRandomBibleVerse: vi.fn().mockReturnValue({ id: "isaiah-46-4" })
}))
vi.mock("../../src/domain/dailyFlow", () => ({
  pushToMom: vi.fn().mockResolvedValue([true, true])
}))

const { sendBibleWisdom } = await import("../../src/scheduled/bibleWisdom")
const chat = await import("../../src/domain/chat")
const dailyFlow = await import("../../src/domain/dailyFlow")

const asD1 = (fake: FakeD1) => fake as unknown as D1Database
const baseEnv = { GEMINI_API_KEY: "key" } as Env

describe("sendBibleWisdom", () => {
  beforeEach(() => vi.clearAllMocks())

  it("sends only to the remembered LINE group", async () => {
    const fake = new FakeD1()
    await repo.setLineGroupId(asD1(fake), "GROUP_1")

    await sendBibleWisdom(baseEnv, asD1(fake))

    expect(chat.generateBibleReply).toHaveBeenCalledWith(
      baseEnv,
      asD1(fake),
      { id: "isaiah-46-4" },
      1
    )
    expect(dailyFlow.pushToMom).toHaveBeenCalledWith(
      baseEnv,
      asD1(fake),
      "願您今天心裡平安 🌼",
      true,
      undefined,
      1
    )
  })

  it("does nothing when no LINE group has been remembered", async () => {
    await sendBibleWisdom(baseEnv, asD1(new FakeD1()))

    expect(chat.generateBibleReply).not.toHaveBeenCalled()
    expect(dailyFlow.pushToMom).not.toHaveBeenCalled()
  })
})
