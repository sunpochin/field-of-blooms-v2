import { describe, expect, it } from "vitest"
import { FakeD1 } from "../testUtils/fakeD1"
import * as repo from "../../src/db/repo"

const asD1 = (fake: FakeD1) => fake as unknown as D1Database

describe("pickNextPrompt", () => {
  it("skips prompts sent within the last 45 days (PLAN.md §4.4 no-repeat rule)", async () => {
    const fake = new FakeD1()
    fake.addPrompt({ text_zh: "recently sent", last_sent_at: "2026-06-25" })
    const eligible = fake.addPrompt({ text_zh: "eligible", last_sent_at: "2026-05-01" })

    const picked = await repo.pickNextPrompt(asD1(fake), "2026-07-06")

    expect(picked?.id).toBe(eligible.id)
  })

  it("falls back to the least-recently-sent prompt when everything is within 45 days", async () => {
    const fake = new FakeD1()
    const older = fake.addPrompt({ text_zh: "older", last_sent_at: "2026-07-01" })
    fake.addPrompt({ text_zh: "newer", last_sent_at: "2026-07-05" })

    const picked = await repo.pickNextPrompt(asD1(fake), "2026-07-06")

    expect(picked?.id).toBe(older.id)
  })

  it("returns null when there are no active prompts at all", async () => {
    const fake = new FakeD1()
    const picked = await repo.pickNextPrompt(asD1(fake), "2026-07-06")
    expect(picked).toBeNull()
  })
})

describe("session lifecycle", () => {
  it("creates a session, records an answer, and reads it back", async () => {
    const fake = new FakeD1()
    const prompt = fake.addPrompt({ text_zh: "今天想吃什麼？" })

    const sessionId = await repo.createSession(asD1(fake), "2026-07-06", prompt.id)
    let session = await repo.getSessionByDate(asD1(fake), "2026-07-06")
    expect(session?.state).toBe("ASKED")

    await repo.recordAnswer(asD1(fake), sessionId, "line", "voice", 30)
    await repo.updateSessionState(asD1(fake), sessionId, "FOLLOWED_UP")

    session = await repo.getSessionByDate(asD1(fake), "2026-07-06")
    expect(session?.state).toBe("FOLLOWED_UP")
    expect(session?.answer_channel).toBe("line")
    expect(session?.answer_type).toBe("voice")
    expect(session?.answer_duration_sec).toBe(30)
  })

  it("only allows one session per date (unique index)", async () => {
    const fake = new FakeD1()
    const prompt = fake.addPrompt({ text_zh: "题目" })
    await repo.createSession(asD1(fake), "2026-07-06", prompt.id)

    const session = await repo.getSessionByDate(asD1(fake), "2026-07-06")
    expect(session).not.toBeNull()
    expect(fake.sessions.filter((s) => s.date === "2026-07-06")).toHaveLength(1)
  })
})

describe("getParticipationStats", () => {
  it("counts answered/declined days and averages voice duration", async () => {
    const fake = new FakeD1()
    const prompt = fake.addPrompt({ text_zh: "题目" })

    const day1 = await repo.createSession(asD1(fake), "2026-07-01", prompt.id)
    await repo.recordAnswer(asD1(fake), day1, "line", "voice", 20)
    await repo.updateSessionState(asD1(fake), day1, "DONE")

    const day2 = await repo.createSession(asD1(fake), "2026-07-02", prompt.id)
    await repo.recordAnswer(asD1(fake), day2, "telegram", "voice", 40)
    await repo.updateSessionState(asD1(fake), day2, "DONE")

    const day3 = await repo.createSession(asD1(fake), "2026-07-03", prompt.id)
    await repo.updateSessionState(asD1(fake), day3, "DECLINED")

    const stats = await repo.getParticipationStats(asD1(fake), "2026-07-01")

    expect(stats.totalDays).toBe(3)
    expect(stats.answeredDays).toBe(2)
    expect(stats.declinedDays).toBe(1)
    expect(stats.avgVoiceDurationSec).toBe(30)
  })
})

describe("config", () => {
  it("round-trips ask_hour / paused settings", async () => {
    const fake = new FakeD1()
    await repo.setConfig(asD1(fake), "ask_hour", "11")
    expect(await repo.getConfig(asD1(fake), "ask_hour")).toBe("11")
    expect(await repo.isPaused(asD1(fake))).toBe(false)

    await repo.setConfig(asD1(fake), "paused", "true")
    expect(await repo.isPaused(asD1(fake))).toBe(true)
  })

  it("round-trips last_daytime_reminder and last_wisdom_tradition per household", async () => {
    const fake = new FakeD1()
    expect(await repo.getLastDaytimeReminder(asD1(fake), 1)).toBeNull()
    expect(await repo.getLastWisdomTradition(asD1(fake), 1)).toBeNull()

    await repo.setLastDaytimeReminder(asD1(fake), "meal", 1)
    await repo.setLastWisdomTradition(asD1(fake), "bible", 1)

    expect(await repo.getLastDaytimeReminder(asD1(fake), 1)).toBe("meal")
    expect(await repo.getLastWisdomTradition(asD1(fake), 1)).toBe("bible")
    expect(await repo.getLastDaytimeReminder(asD1(fake), 2)).toBeNull()
  })
})
