import { describe, expect, it, vi, beforeEach } from "vitest"
import { FakeD1 } from "../testUtils/fakeD1"
import * as repo from "../../src/db/repo"
import type { Env } from "../../src/config/env"

vi.mock("../../src/line/client", () => ({ pushText: vi.fn().mockResolvedValue(true) }))
vi.mock("../../src/telegram/client", () => ({ sendMessage: vi.fn().mockResolvedValue(true) }))
vi.mock("../../src/ops/alert", () => ({ sendOpsAlert: vi.fn().mockResolvedValue(undefined) }))

const { selfCheck } = await import("../../src/scheduled/selfCheck")
const opsAlert = await import("../../src/ops/alert")

const asD1 = (fake: FakeD1) => fake as unknown as D1Database

const baseEnv = {} as Env

describe("selfCheck — fail-loudly 防線（鐵律 4）", () => {
  let fake: FakeD1

  beforeEach(() => {
    fake = new FakeD1()
    vi.clearAllMocks()
    vi.setSystemTime(new Date("2026-07-06T02:10:00Z")) // 台北 10:10
  })

  it("alerts ops when the ask cron never created a session for today", async () => {
    await selfCheck(baseEnv, asD1(fake))

    expect(opsAlert.sendOpsAlert).toHaveBeenCalledWith(
      expect.stringContaining("出題 cron 可能沒有觸發"),
      baseEnv,
      1
    )
  })

  it("stays silent when a session already exists", async () => {
    const prompt = fake.addPrompt({ text_zh: "题目" })
    await repo.createSession(asD1(fake), "2026-07-06", prompt.id)

    await selfCheck(baseEnv, asD1(fake))

    expect(opsAlert.sendOpsAlert).not.toHaveBeenCalled()
  })

  it("stays silent while paused (an intentional pause is not a failure)", async () => {
    await repo.setConfig(asD1(fake), "paused", "true")

    await selfCheck(baseEnv, asD1(fake))

    expect(opsAlert.sendOpsAlert).not.toHaveBeenCalled()
  })
})
