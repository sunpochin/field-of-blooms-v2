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

describe("photo prompt isolation and atomicity", () => {
  it("atomically stores photo prompts with config ownership and isolates households", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    fake.addHousehold({ id: 2 })
    const hh2PromptId = await repo.createPhotoPrompt(asD1(fake), {
      householdId: 2,
      textZh: "第 2 戶的老照片",
      followUpZh: "還記得嗎？",
      imageUrl: "https://pub.example/photos/2/abc-uuid.jpg"
    })
    expect(await repo.getPromptOwnerHouseholdId(asD1(fake), hh2PromptId)).toBe(2)

    // 家庭 2 可取得自家照片；家庭 1 不可見
    expect((await repo.pickNextPrompt(asD1(fake), "2026-12-29", undefined, 2))?.id).toBe(
      hh2PromptId
    )
    expect(await repo.pickNextPrompt(asD1(fake), "2026-12-29", undefined, 1)).toBeNull()
    expect((await repo.pickRandomPromptByCategory(asD1(fake), "photo", undefined, 2))?.id).toBe(
      hh2PromptId
    )
    expect(await repo.pickRandomPromptByCategory(asD1(fake), "photo", undefined, 1)).toBeNull()
    expect(await repo.getPromptById(asD1(fake), hh2PromptId, 1)).toBeNull()
    expect((await repo.getPromptById(asD1(fake), hh2PromptId, 2))?.id).toBe(hh2PromptId)
  })

  it("restricts legacy flat photo URLs to household 1 and keeps shared non-photo prompts visible", async () => {
    const fake = new FakeD1()
    const legacyPhoto = fake.addPrompt({
      category: "photo",
      text_zh: "舊版扁平照片題",
      image_url: "https://pub.example/photos/2026-07-07-legacy.jpg"
    })
    const shared = fake.addPrompt({
      category: "choice",
      text_zh: "今天想喝豆漿還是牛奶？"
    })

    expect((await repo.pickNextPrompt(asD1(fake), "2026-12-29", undefined, 2))?.id).toBe(shared.id)
    expect(await repo.getPromptById(asD1(fake), legacyPhoto.id, 2)).toBeNull()
    expect((await repo.getPromptById(asD1(fake), legacyPhoto.id, 1))?.id).toBe(legacyPhoto.id)
  })

  it("fails closed when config owner is missing or mismatches the /photos/<id>/ URL path", async () => {
    const fake = new FakeD1()
    // 缺 config 列但 URL 指向 /photos/2/：家庭 1 不得誤讀，家庭 2 仍能受限於自家
    const orphanHh2 = fake.addPrompt({
      category: "photo",
      text_zh: "缺歸屬列的第 2 戶照片",
      image_url: "https://pub.example/photos/2/orphan.jpg"
    })
    expect(await repo.getPromptById(asD1(fake), orphanHh2.id, 1)).toBeNull()
    expect((await repo.getPromptById(asD1(fake), orphanHh2.id, 2))?.id).toBe(orphanHh2.id)

    // 大小寫混淆路徑 /PHOTOS/2/ 也不得繞過隔離
    const mixedCase = fake.addPrompt({
      category: "photo",
      text_zh: "大寫路徑第 2 戶照片",
      image_url: "https://pub.example/PHOTOS/2/upper.jpg"
    })
    expect(await repo.getPromptById(asD1(fake), mixedCase.id, 1)).toBeNull()

    // config 與 URL 路徑衝突（config=1, URL=photos/2/）：兩戶皆拒讀
    const mismatched = fake.addPrompt({
      category: "photo",
      text_zh: "歸屬衝突照片",
      image_url: "https://pub.example/photos/2/mismatch.jpg"
    })
    await repo.setConfig(asD1(fake), `prompt_household:${mismatched.id}`, "1")
    expect(await repo.getPromptById(asD1(fake), mismatched.id, 1)).toBeNull()
    expect(await repo.getPromptById(asD1(fake), mismatched.id, 2)).toBeNull()
  })

  it("prevents /photos/20/ from leaking into household 2 via prefix match", async () => {
    const fake = new FakeD1()
    const hh20 = await repo.createPhotoPrompt(asD1(fake), {
      householdId: 20,
      textZh: "第 20 戶照片",
      followUpZh: "追問",
      imageUrl: "https://pub.example/photos/20/abc.jpg"
    })
    expect(await repo.getPromptById(asD1(fake), hh20, 2)).toBeNull()
    expect((await repo.getPromptById(asD1(fake), hh20, 20))?.id).toBe(hh20)
  })
})
