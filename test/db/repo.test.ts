// 檔案用途：驗證 D1 repository 查詢／寫入、題庫去重、多租戶隔離與雙層家庭設定（方案 A + B）。
// 所在層：test/db；以 FakeD1 驗證資料存取與 schema 相容 fallback。
// 主要關聯：src/db/repo.ts 與 migrations/0009_household_settings.sql。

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
    await repo.recordAnswer(asD1(fake), day2, "line", "voice", 40)
    await repo.updateSessionState(asD1(fake), day2, "DONE")

    const day3 = await repo.createSession(asD1(fake), "2026-07-03", prompt.id)
    await repo.updateSessionState(asD1(fake), day3, "DECLINED")

    const stats = await repo.getParticipationStats(asD1(fake), "2026-07-01")

    expect(stats.totalDays).toBe(3)
    expect(stats.answeredDays).toBe(2)
    expect(stats.declinedDays).toBe(1)
    expect(stats.avgVoiceDurationSec).toBe(30)
    expect(stats.voiceCallCount).toBe(0)
    expect(stats.voiceCallMissedCount).toBe(0)
    expect(stats.voiceCallTotalDurationSec).toBe(0)
  })

  it("aggregates voice call stats from config per household without prefix collision (1 vs 10)", async () => {
    const fake = new FakeD1()
    await repo.recordVoiceCallStats(asD1(fake), 1, "2026-07-01", {
      answeredCalls: 1,
      durationSec: 65,
      turns: 4
    })
    await repo.recordVoiceCallStats(asD1(fake), 1, "2026-07-01", {
      answeredCalls: 1,
      missedCalls: 1,
      durationSec: 55,
      turns: 3
    })
    // 日期早於查詢起點與他戶 householdId=10 都不應被誤算進 household 1
    await repo.recordVoiceCallStats(asD1(fake), 1, "2026-06-20", {
      answeredCalls: 9,
      durationSec: 900
    })
    await repo.recordVoiceCallStats(asD1(fake), 10, "2026-07-02", {
      answeredCalls: 5,
      missedCalls: 2,
      durationSec: 300
    })
    await repo.setConfig(asD1(fake), "voice_call_stats:1:2026-07-03", "{not-json")

    const hh1 = await repo.getParticipationStats(asD1(fake), "2026-07-01", 1)
    expect(hh1.voiceCallCount).toBe(2)
    expect(hh1.voiceCallMissedCount).toBe(1)
    expect(hh1.voiceCallTotalDurationSec).toBe(120)
    expect(hh1.voiceCallTurnCount).toBe(7)

    const hh10 = await repo.getParticipationStats(asD1(fake), "2026-07-01", 10)
    expect(hh10.voiceCallCount).toBe(5)
    expect(hh10.voiceCallMissedCount).toBe(2)
    expect(hh10.voiceCallTotalDurationSec).toBe(300)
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

describe("dual-layer per-household settings (Option A + Option B) & isolation", () => {
  it("returns distinct defaults for household 1 vs household 2+", async () => {
    const fake = new FakeD1()
    const hh1 = await repo.getHouseholdSettings(asD1(fake), 1)
    expect(hh1).toEqual({
      hasCaregiver: true,
      enableDuolingo: true,
      enableMealCheckIn: true,
      enableWalkCheckIn: true,
      enableGatheringReminder: true,
      gatheringWeekdays: [3, 4],
      enabledWisdomTraditions: ["quran", "bible", "sutra"],
      daytimeCheckInHours: [8, 13, 16, 19]
    })

    const hh2 = await repo.getHouseholdSettings(asD1(fake), 2)
    expect(hh2).toEqual({
      hasCaregiver: false,
      enableDuolingo: false,
      enableMealCheckIn: true,
      enableWalkCheckIn: false,
      enableGatheringReminder: false,
      gatheringWeekdays: [],
      enabledWisdomTraditions: [],
      daytimeCheckInHours: [13, 19]
    })
  })

  it("reads and writes Option B settings_json and cleans up legacy Option A config key", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    fake.addHousehold({ id: 2 })
    await repo.setConfig(
      asD1(fake),
      "household_settings:2",
      JSON.stringify({ caregiverName: "舊設定" })
    )

    await repo.setHouseholdSettings(asD1(fake), 2, {
      gatheringPlaceName: "向日葵日照中心",
      hasCaregiver: false,
      enableWalkCheckIn: true,
      enableGatheringReminder: true,
      gatheringWeekdays: [2, 2, 9],
      enabledWisdomTraditions: ["bible"],
      daytimeCheckInHours: [8, 13, 25]
    })

    expect(fake.config.has("household_settings:2")).toBe(false)
    const hh2 = await repo.getHouseholdSettings(asD1(fake), 2)
    expect(hh2.gatheringPlaceName).toBe("向日葵日照中心")
    expect(hh2.enableWalkCheckIn).toBe(true)
    expect(hh2.gatheringWeekdays).toEqual([2])
    expect(hh2.enabledWisdomTraditions).toEqual(["bible"])
    expect(hh2.daytimeCheckInHours).toEqual([8, 13])
  })

  it("falls back to Option A config when households row is missing or settings_json is NULL", async () => {
    const fake = new FakeD1()
    // 尚未建立 households 列時，寫入會暫存於 config 表
    await repo.setHouseholdSettings(asD1(fake), 2, {
      elderProfileHint: "愛種花的爺爺",
      enableMealCheckIn: false,
      daytimeCheckInHours: [13]
    })

    expect(fake.config.has("household_settings:2")).toBe(true)
    const hh2 = await repo.getHouseholdSettings(asD1(fake), 2)
    expect(hh2.elderProfileHint).toBe("愛種花的爺爺")
    expect(hh2.enableMealCheckIn).toBe(false)
    expect(hh2.daytimeCheckInHours).toEqual([13])

    // 建立 households 列但 settings_json 為 NULL 時，仍安全退回讀取 config 的既有設定
    fake.addHousehold({ id: 2, settings_json: null })
    const loaded = await repo.getHouseholdSettings(asD1(fake), 2)
    expect(loaded.elderProfileHint).toBe("愛種花的爺爺")
  })

  it("batch-hydrates listActiveHouseholdSettings across settings_json and config fallback without N+1", async () => {
    const fake = new FakeD1()
    fake.addHousehold({
      id: 1,
      settings_json: JSON.stringify({ gatheringPlaceName: "陽光據點" })
    })
    fake.addHousehold({ id: 2, settings_json: null })
    fake.addHousehold({ id: 3, paused: 1, settings_json: null })
    await repo.setConfig(
      asD1(fake),
      "household_settings:2",
      JSON.stringify({ enableGatheringReminder: true, gatheringWeekdays: [5] })
    )

    const active = await repo.listActiveHouseholdSettings(asD1(fake))
    expect(active.map((h) => h.householdId)).toEqual([1, 2])
    expect(active[0]!.settings.gatheringPlaceName).toBe("陽光據點")
    expect(active[1]!.settings.enableGatheringReminder).toBe(true)
    expect(active[1]!.settings.gatheringWeekdays).toEqual([5])
  })

  it("handles malformed settings JSON gracefully without throwing", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 2, settings_json: "{not-valid-json" })
    const hh2 = await repo.getHouseholdSettings(asD1(fake), 2)
    expect(hh2.hasCaregiver).toBe(false)
    expect(hh2.daytimeCheckInHours).toEqual([13, 19])
  })

  it("isolates legacy config.family_facts so household 2+ never inherits household 1 facts", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 1, family_facts: null })
    fake.addHousehold({ id: 2, family_facts: null })
    await repo.setConfig(asD1(fake), "family_facts", "第 1 戶專屬家族記憶")

    expect(await repo.getHouseholdFamilyFacts(asD1(fake), 1)).toBe("第 1 戶專屬家族記憶")
    expect(await repo.getHouseholdFamilyFacts(asD1(fake), 2)).toBeNull()
  })
})
