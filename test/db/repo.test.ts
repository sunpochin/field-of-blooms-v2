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
      enableDailyVoiceCall: true,
      enableGatheringReminder: true,
      gatheringWeekdays: [3, 4],
      enabledWisdomTraditions: ["quran", "bible", "sutra"],
      daytimeCheckInHours: [8, 13, 16],
      avoidTopics: []
    })

    const hh2 = await repo.getHouseholdSettings(asD1(fake), 2)
    expect(hh2).toEqual({
      hasCaregiver: false,
      enableDuolingo: false,
      enableMealCheckIn: true,
      enableWalkCheckIn: false,
      enableDailyVoiceCall: false,
      enableGatheringReminder: false,
      gatheringWeekdays: [],
      enabledWisdomTraditions: [],
      daytimeCheckInHours: [13, 19],
      avoidTopics: []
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

  it("updateHouseholdSettings merges partial updates without wiping other fields and migrates config fallback", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    fake.addHousehold({ id: 2, settings_json: null })
    await repo.setConfig(
      asD1(fake),
      "household_settings:2",
      JSON.stringify({
        caregiverName: "阿玲",
        gatheringWeekdays: [2, 5],
        avoidTopics: ["醫院開刀"]
      })
    )

    const updated = await repo.updateHouseholdSettings(asD1(fake), 2, {
      enableGatheringReminder: true
    })

    expect(fake.config.has("household_settings:2")).toBe(false)
    expect(updated.caregiverName).toBe("阿玲")
    expect(updated.gatheringWeekdays).toEqual([2, 5])
    expect(updated.avoidTopics).toEqual(["醫院開刀"])
    expect(updated.enableGatheringReminder).toBe(true)
    // 確認第 1 戶完全不受第 2 戶局部更新影響
    const hh1 = await repo.getHouseholdSettings(asD1(fake), 1)
    expect(hh1.caregiverName).toBeUndefined()
    expect(hh1.avoidTopics).toEqual([])
  })

  it("validates, deduplicates, sanitizes, and isolates household avoidTopics", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    fake.addHousehold({ id: 2 })

    expect((await repo.addHouseholdAvoidTopic(asD1(fake), 2, "   \n  ")).status).toBe("empty")
    expect(
      (
        await repo.addHouseholdAvoidTopic(
          asD1(fake),
          2,
          "字".repeat(repo.MAX_AVOID_TOPIC_LENGTH + 1)
        )
      ).status
    ).toBe("too_long")

    const added = await repo.addHouseholdAvoidTopic(asD1(fake), 2, "  股票\n虧損\u0007  ")
    expect(added).toEqual({
      status: "added",
      topic: "股票 虧損",
      avoidTopics: ["股票 虧損"]
    })
    expect((await repo.addHouseholdAvoidTopic(asD1(fake), 2, "股票 虧損")).status).toBe("duplicate")

    // 補滿到上限 MAX_AVOID_TOPICS 後，再新增必須被擋下
    for (let i = 1; i < repo.MAX_AVOID_TOPICS; i++) {
      expect((await repo.addHouseholdAvoidTopic(asD1(fake), 2, `主題${i}`)).status).toBe("added")
    }
    expect((await repo.addHouseholdAvoidTopic(asD1(fake), 2, "超額主題")).status).toBe(
      "limit_reached"
    )

    // 嚴格租戶隔離：第 1 戶完全不受第 2 戶避開主題影響
    expect((await repo.getHouseholdSettings(asD1(fake), 1)).avoidTopics).toEqual([])

    expect((await repo.removeHouseholdAvoidTopic(asD1(fake), 2, "不存在")).status).toBe("not_found")
    const removed = await repo.removeHouseholdAvoidTopic(asD1(fake), 2, "股票 虧損")
    expect(removed.status).toBe("removed")
    expect(removed.avoidTopics).not.toContain("股票 虧損")
    expect(removed.avoidTopics).toHaveLength(repo.MAX_AVOID_TOPICS - 1)
  })

  it("sanitizes duplicate, empty, overlong, and excess avoidTopics when parsing stored JSON", async () => {
    const fake = new FakeD1()
    const rawTopics = [
      "  賣房\n子 ",
      "賣房 子",
      "",
      123,
      "長".repeat(repo.MAX_AVOID_TOPIC_LENGTH + 5),
      ...Array.from({ length: 25 }, (_, i) => `項目${i}`)
    ]
    fake.addHousehold({ id: 2, settings_json: JSON.stringify({ avoidTopics: rawTopics }) })

    const hh2 = await repo.getHouseholdSettings(asD1(fake), 2)
    expect(hh2.avoidTopics).toHaveLength(repo.MAX_AVOID_TOPICS)
    expect(hh2.avoidTopics[0]).toBe("賣房 子")
    expect(hh2.avoidTopics.filter((t) => t === "賣房 子")).toHaveLength(1)
  })

  it("retries household settings updates and avoid-topic additions under CAS contention", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 2, settings_json: JSON.stringify({ enableMealCheckIn: true }) })

    // 攔截第一次條件 UPDATE，模擬另一個 Worker 搶先修改 settings_json。
    let injectedRowConflict = false
    const contendedRowDb = {
      prepare(sql: string) {
        const stmt = fake.prepare(sql)
        return {
          bind(...params: unknown[]) {
            stmt.bind(...params)
            return this
          },
          first: () => stmt.first(),
          all: () => stmt.all(),
          async run() {
            if (!injectedRowConflict && sql.startsWith("UPDATE households SET settings_json")) {
              injectedRowConflict = true
              await repo.updateHouseholdSettings(asD1(fake), 2, { enableDuolingo: false })
              await repo.addHouseholdAvoidTopic(asD1(fake), 2, "股市")
            }
            return stmt.run()
          }
        }
      }
    } as unknown as D1Database

    const result = await repo.addHouseholdAvoidTopic(contendedRowDb, 2, "醫院")
    expect(injectedRowConflict).toBe(true)
    expect(result).toEqual({ status: "added", topic: "醫院", avoidTopics: ["股市", "醫院"] })
    const saved = await repo.getHouseholdSettings(asD1(fake), 2)
    expect(saved.enableDuolingo).toBe(false)
    expect(saved.avoidTopics).toEqual(["股市", "醫院"])

    // 列尚未建立（household 9）時走 config fallback，併發寫入仍須透過 CAS 重試保留兩筆資料。
    let injectedConfigConflict = false
    const contendedConfigDb = {
      prepare(sql: string) {
        const stmt = fake.prepare(sql)
        return {
          bind(...params: unknown[]) {
            stmt.bind(...params)
            return this
          },
          first: () => stmt.first(),
          all: () => stmt.all(),
          async run() {
            if (!injectedConfigConflict && sql.startsWith("INSERT OR IGNORE INTO config")) {
              injectedConfigConflict = true
              await repo.addHouseholdAvoidTopic(asD1(fake), 9, "債務")
            }
            return stmt.run()
          }
        }
      }
    } as unknown as D1Database

    const cfgResult = await repo.addHouseholdAvoidTopic(contendedConfigDb, 9, "房價")
    expect(injectedConfigConflict).toBe(true)
    expect(cfgResult).toEqual({ status: "added", topic: "房價", avoidTopics: ["債務", "房價"] })
    expect(fake.config.has("household_settings:9")).toBe(true)
  })

  it("reads settings_json and config fallback in a single snapshot so concurrent migration cannot skip enabling wisdom", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 1, settings_json: null })
    await repo.setConfig(
      asD1(fake),
      "household_settings:1",
      JSON.stringify({ enabledWisdomTraditions: [] })
    )

    let snapshotReads = 0
    let injectedMigration = false
    const snapshotSpyDb = {
      prepare(sql: string) {
        const stmt = fake.prepare(sql)
        return {
          bind(...params: unknown[]) {
            stmt.bind(...params)
            return this
          },
          async first() {
            if (sql.includes("AS config_value") && sql.includes("AS row_exists")) {
              snapshotReads++
            }
            return stmt.first()
          },
          all: () => stmt.all(),
          async run() {
            // 模擬讀取快照後、條件 UPDATE 前，另一個請求先搬遷並清除 config fallback。
            if (!injectedMigration && sql.startsWith("UPDATE households SET settings_json")) {
              injectedMigration = true
              await repo.updateHouseholdSettings(asD1(fake), 1, { enableDuolingo: false })
            }
            return stmt.run()
          }
        }
      }
    } as unknown as D1Database

    const updated = await repo.updateHouseholdSettings(snapshotSpyDb, 1, (_raw, current) =>
      current.enabledWisdomTraditions.length > 0
        ? null
        : { enabledWisdomTraditions: [...repo.ALL_WISDOM_TRADITIONS] }
    )
    expect(injectedMigration).toBe(true)
    expect(snapshotReads).toBe(2)
    expect(updated.enabledWisdomTraditions).toEqual(["quran", "bible", "sutra"])
    expect(fake.config.has("household_settings:1")).toBe(false)
    const persisted = await repo.getHouseholdSettings(asD1(fake), 1)
    expect(persisted.enableDuolingo).toBe(false)
    expect(persisted.enabledWisdomTraditions).toEqual(["quran", "bible", "sutra"])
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

describe("push_devices repository", () => {
  it("upserts, filters by platform, marks pushed time, and enforces household isolation on delete", async () => {
    const fake = new FakeD1()
    const tokenAndroid = "android_token_000000000000000000000000000001"
    const tokenIos = "ios_apns_token_00000000000000000000000000002"

    await repo.upsertPushDevice(asD1(fake), {
      householdId: 1,
      platform: "android_fcm",
      deviceToken: tokenAndroid,
      deviceLabel: "Galaxy A55"
    })
    await repo.upsertPushDevice(asD1(fake), {
      householdId: 1,
      platform: "ios_apns",
      deviceToken: tokenIos,
      environment: "sandbox",
      deviceLabel: "iPhone"
    })

    // 同一 device_token 重複註冊會覆寫更新標籤與歸屬，不會新增重複列。
    await repo.upsertPushDevice(asD1(fake), {
      householdId: 1,
      platform: "android_fcm",
      deviceToken: tokenAndroid,
      deviceLabel: "媽媽的 Galaxy A55"
    })

    const allHh1 = await repo.listPushDevicesByHousehold(asD1(fake), 1)
    expect(allHh1).toHaveLength(2)

    const androidOnly = await repo.listPushDevicesByHousehold(asD1(fake), 1, "android_fcm")
    expect(androidOnly).toHaveLength(1)
    expect(androidOnly[0]?.device_label).toBe("媽媽的 Galaxy A55")
    expect(androidOnly[0]?.last_pushed_at).toBeNull()

    await repo.markPushDevicePushed(asD1(fake), 2, [tokenAndroid])
    const afterWrongHh = await repo.listPushDevicesByHousehold(asD1(fake), 1, "android_fcm")
    expect(afterWrongHh[0]?.last_pushed_at).toBeNull()

    await repo.markPushDevicePushed(asD1(fake), 1, [tokenAndroid])
    const afterPush = await repo.listPushDevicesByHousehold(asD1(fake), 1, "android_fcm")
    expect(afterPush[0]?.last_pushed_at).not.toBeNull()

    // 跨戶刪除不得成功，也不會影響原家庭紀錄。
    expect(await repo.deletePushDevice(asD1(fake), 2, tokenAndroid)).toBe(false)
    expect(await repo.listPushDevicesByHousehold(asD1(fake), 1, "android_fcm")).toHaveLength(1)

    expect(await repo.deletePushDevice(asD1(fake), 1, tokenAndroid)).toBe(true)
    expect(await repo.listPushDevicesByHousehold(asD1(fake), 1, "android_fcm")).toHaveLength(0)
  })
})

describe("personal_memories repository isolation and merging", () => {
  it("validates subjectKey format strictly and defaults empty input to elder", () => {
    expect(repo.resolveMemorySubjectKey(undefined)).toBe("elder")
    expect(repo.resolveMemorySubjectKey("")).toBe("elder")
    expect(repo.resolveMemorySubjectKey("  Tester_01 ")).toBe("tester_01")
    expect(repo.normalizeMemorySubjectKey("dad-2")).toBe("dad-2")

    // 拒絕可能造成跨戶注入、萬用字元、冒號分層破壞或超長的非法識別鍵
    for (const bad of [
      "",
      "-leading",
      "_leading",
      "elder:2",
      "../1",
      "中文",
      "a".repeat(33),
      123
    ]) {
      expect(repo.normalizeMemorySubjectKey(bad)).toBeNull()
    }
    expect(repo.resolveMemorySubjectKey("elder:2")).toBeNull()
  })

  it("strictly isolates personal memories across households (1 vs 2 vs 10) and across subjects within the same household", async () => {
    const fake = new FakeD1()
    const db = asD1(fake)

    await repo.savePersonalMemories(db, 1, "elder", [
      {
        topic: "陽台九層塔",
        summary: "種在陽台長得很茂盛",
        followUpHook: "上次說九層塔要摘來煎蛋",
        updatedAt: "2027-01-01T10:00:00.000Z"
      }
    ])
    await repo.savePersonalMemories(db, 1, "tester_1", [
      {
        topic: "週末爬象山",
        summary: "下山喝無糖豆漿",
        updatedAt: "2027-01-01T11:00:00.000Z"
      }
    ])
    await repo.savePersonalMemories(db, 2, "elder", [
      {
        topic: "照顧蘭花",
        summary: "每週澆水一次",
        updatedAt: "2027-01-01T12:00:00.000Z"
      }
    ])
    // household 10 的前綴字元與 household 1 相似，驗證 B-tree `[1:, 1;)` 範圍絕不誤撈第 10 戶。
    await repo.savePersonalMemories(db, 10, "elder", [
      {
        topic: "第10戶專屬話題",
        summary: "去公園下象棋",
        updatedAt: "2027-01-01T13:00:00.000Z"
      }
    ])

    expect((await repo.getPersonalMemories(db, 1, "elder")).map((m) => m.topic)).toEqual([
      "陽台九層塔"
    ])
    expect((await repo.getPersonalMemories(db, 1, "tester_1")).map((m) => m.topic)).toEqual([
      "週末爬象山"
    ])
    expect((await repo.getPersonalMemories(db, 2, "elder")).map((m) => m.topic)).toEqual([
      "照顧蘭花"
    ])
    expect((await repo.getPersonalMemories(db, 10, "elder")).map((m) => m.topic)).toEqual([
      "第10戶專屬話題"
    ])

    // Fail-closed：不合法的 householdId 或 subjectKey 一律回空陣列。
    expect(await repo.getPersonalMemories(db, 0, "elder")).toEqual([])
    expect(await repo.getPersonalMemories(db, 1, "elder:2")).toEqual([])

    // 列舉同戶對象不漏含底線的 tester_1，且絕不混入第 2 或第 10 戶。
    expect(await repo.listPersonalMemorySubjects(db, 1)).toEqual(["elder", "tester_1"])
    expect(await repo.listPersonalMemorySubjects(db, 2)).toEqual(["elder"])
    expect(await repo.listPersonalMemorySubjects(db, 10)).toEqual(["elder"])

    // 清除單一對象不影響同戶其他對象與其他家庭。
    expect(await repo.clearPersonalMemories(db, 1, "tester_1")).toBe(true)
    expect(await repo.clearPersonalMemories(db, 1, "tester_1")).toBe(false)
    expect(await repo.getPersonalMemories(db, 1, "tester_1")).toEqual([])
    expect((await repo.getPersonalMemories(db, 1, "elder")).map((m) => m.topic)).toEqual([
      "陽台九層塔"
    ])
    expect((await repo.getPersonalMemories(db, 2, "elder")).map((m) => m.topic)).toEqual([
      "照顧蘭花"
    ])
  })

  it("deduplicates topics with newer summaries and enforces the 15-item cap ordered by updatedAt desc", async () => {
    const fake = new FakeD1()
    const db = asD1(fake)

    const initial = Array.from({ length: 14 }, (_, idx) => ({
      topic: `話題${idx + 1}`,
      summary: `舊摘要${idx + 1}`,
      updatedAt: `2027-01-01T00:${String(idx).padStart(2, "0")}:00.000Z`
    }))
    await repo.savePersonalMemories(db, 1, "elder", initial)

    const merged = await repo.mergeAndSavePersonalMemories(db, 1, "elder", [
      {
        topic: "話題 1",
        summary: "已更新的最新摘要1",
        followUpHook: "順口問後續",
        updatedAt: "2027-01-02T08:00:00.000Z"
      },
      {
        topic: "話題15",
        summary: "新增話題15",
        updatedAt: "2027-01-02T09:00:00.000Z"
      },
      {
        topic: "話題16",
        summary: "新增話題16",
        updatedAt: "2027-01-02T10:00:00.000Z"
      }
    ])

    expect(merged).toHaveLength(15)
    expect(merged[0]?.topic).toBe("話題16")
    expect(merged[1]?.topic).toBe("話題15")
    expect(merged[2]?.summary).toBe("已更新的最新摘要1")
    // 最舊的「話題2」（00:01）因超過 15 筆上限被淘汰，而「話題1」因更新時間推進得以保留。
    expect(merged.some((m) => m.topic === "話題2")).toBe(false)
  })
})

describe("voice call feedback stats", () => {
  it("atomically increments 4 pure tags, isolates households (1 vs 10) and date ranges, and recovers from corrupt JSON", async () => {
    const fake = new FakeD1()
    const db = asD1(fake)

    await Promise.all([
      repo.recordVoiceCallFeedback(db, 1, "2026-07-01", "natural"),
      repo.recordVoiceCallFeedback(db, 1, "2026-07-01", "natural"),
      repo.recordVoiceCallFeedback(db, 1, "2026-07-01", "interrupting")
    ])
    await repo.recordVoiceCallFeedback(db, 1, "2026-07-05", "bedtime_push")
    await repo.recordVoiceCallFeedback(db, 1, "2026-07-06", "missed_continuity")
    // 區間外與 householdId=10 不得誤混入 household 1 統計。
    await repo.recordVoiceCallFeedback(db, 1, "2026-06-30", "natural")
    await repo.recordVoiceCallFeedback(db, 1, "2026-07-07", "interrupting")
    await repo.recordVoiceCallFeedback(db, 10, "2026-07-02", "bedtime_push")

    const stored = JSON.parse(fake.config.get("voice_call_feedback:1:2026-07-01") ?? "{}")
    expect(Object.keys(stored).sort()).toEqual([
      "bedtime_push",
      "interrupting",
      "missed_continuity",
      "natural"
    ])

    const hh1 = await repo.getVoiceCallFeedbackStats(db, 1, "2026-07-01", "2026-07-06")
    expect(hh1).toEqual({
      natural: 2,
      interrupting: 1,
      bedtime_push: 1,
      missed_continuity: 1,
      total: 5,
      daysWithFeedback: 3
    })

    const hh10 = await repo.getVoiceCallFeedbackStats(db, 10, "2026-07-01", "2026-07-06")
    expect(hh10).toEqual({
      natural: 0,
      interrupting: 0,
      bedtime_push: 1,
      missed_continuity: 0,
      total: 1,
      daysWithFeedback: 1
    })

    // 毀損的舊 JSON 應在查詢時略過、寫入時安全重置，而不丟 SQLite 錯誤。
    await repo.setConfig(db, "voice_call_feedback:1:2026-07-03", "{not-json")
    expect((await repo.getVoiceCallFeedbackStats(db, 1, "2026-07-03", "2026-07-03")).total).toBe(0)
    await repo.recordVoiceCallFeedback(db, 1, "2026-07-03", "natural")
    expect(await repo.getVoiceCallFeedbackStats(db, 1, "2026-07-03", "2026-07-03")).toEqual({
      natural: 1,
      interrupting: 0,
      bedtime_push: 0,
      missed_continuity: 0,
      total: 1,
      daysWithFeedback: 1
    })
  })

  it("rejects invalid tag, dateKey, and householdId on write and returns zeros on invalid range read", async () => {
    const fake = new FakeD1()
    const db = asD1(fake)

    await expect(repo.recordVoiceCallFeedback(db, 0, "2026-07-01", "natural")).rejects.toThrow()
    await expect(repo.recordVoiceCallFeedback(db, 1, "2026-02-30", "natural")).rejects.toThrow()
    await expect(
      repo.recordVoiceCallFeedback(db, 1, "2026-07-01", "bad_tag" as repo.VoiceCallFeedbackTag)
    ).rejects.toThrow()

    expect(await repo.getVoiceCallFeedbackStats(db, 1, "2026-07-10", "2026-07-01")).toEqual({
      natural: 0,
      interrupting: 0,
      bedtime_push: 0,
      missed_continuity: 0,
      total: 0,
      daysWithFeedback: 0
    })
    expect(await repo.getVoiceCallFeedbackStats(db, 0, "2026-07-01", "2026-07-07")).toEqual({
      natural: 0,
      interrupting: 0,
      bedtime_push: 0,
      missed_continuity: 0,
      total: 0,
      daysWithFeedback: 0
    })
  })
})

describe("one-time scheduled voice call repository helpers", () => {
  it("validates 10-minute step slotKeys and real calendar dates", () => {
    expect(repo.isValidOneTimeVoiceCallSlotKey("2027-01-05T09:00")).toBe(true)
    expect(repo.isValidOneTimeVoiceCallSlotKey("2027-01-05T23:50")).toBe(true)
    expect(repo.isValidOneTimeVoiceCallSlotKey("2028-02-29T10:10")).toBe(true)

    expect(repo.isValidOneTimeVoiceCallSlotKey("2027-01-05T09:05")).toBe(false)
    expect(repo.isValidOneTimeVoiceCallSlotKey("2027-01-05T24:00")).toBe(false)
    expect(repo.isValidOneTimeVoiceCallSlotKey("2027-02-30T09:00")).toBe(false)
    expect(repo.isValidOneTimeVoiceCallSlotKey("2027-02-29T09:00")).toBe(false)
    expect(repo.isValidOneTimeVoiceCallSlotKey("2027-04-31T10:00")).toBe(false)
    expect(repo.isValidOneTimeVoiceCallSlotKey("not-a-slot")).toBe(false)
  })

  it("supports set, get, clear, and rejects invalid householdId or slotKey", async () => {
    const fake = new FakeD1()
    const db = asD1(fake)

    const saved = await repo.setOneTimeVoiceCallSchedule(db, 1, {
      slotKey: "2027-01-05T14:30",
      reason: "  問候午餐\n順便聊散步  ",
      createdAt: "2027-01-05T01:00:00.000Z"
    })
    expect(saved).toEqual({
      slotKey: "2027-01-05T14:30",
      reason: "問候午餐 順便聊散步",
      createdAt: "2027-01-05T01:00:00.000Z"
    })
    expect(await repo.getOneTimeVoiceCallSchedule(db, 1)).toEqual(saved)
    expect(await repo.getOneTimeVoiceCallSchedule(db, 2)).toBeNull()

    await expect(
      repo.setOneTimeVoiceCallSchedule(db, 1, { slotKey: "2027-02-30T09:00" })
    ).rejects.toThrow()
    await expect(
      repo.setOneTimeVoiceCallSchedule(db, 0, { slotKey: "2027-01-05T14:30" })
    ).rejects.toThrow()

    expect(await repo.clearOneTimeVoiceCallSchedule(db, 1)).toBe(true)
    expect(await repo.clearOneTimeVoiceCallSchedule(db, 1)).toBe(false)
    expect(await repo.getOneTimeVoiceCallSchedule(db, 1)).toBeNull()
  })

  it("lists only valid due entries via B-tree range scan and ignores corrupted JSON", async () => {
    const fake = new FakeD1()
    const db = asD1(fake)

    await repo.setOneTimeVoiceCallSchedule(db, 1, {
      slotKey: "2027-01-05T14:00",
      reason: "下午打招呼"
    })
    await repo.setOneTimeVoiceCallSchedule(db, 2, {
      slotKey: "2027-01-05T14:10",
      reason: "準點到"
    })
    await repo.setOneTimeVoiceCallSchedule(db, 3, {
      slotKey: "2027-01-05T14:20",
      reason: "尚未到期"
    })
    // 損毀 JSON 與異常 key 後綴不得阻斷正常家庭。
    await repo.setConfig(db, "scheduled_voice_call_once:4", "{bad json")
    await repo.setConfig(
      db,
      "scheduled_voice_call_once:5",
      JSON.stringify({ slotKey: "2027-02-30T09:00", reason: "壞日期", createdAt: "" })
    )
    await repo.setConfig(
      db,
      "scheduled_voice_call_once:abc",
      JSON.stringify({ slotKey: "2027-01-05T14:00", reason: "壞戶號", createdAt: "" })
    )

    const due = await repo.listDueOneTimeVoiceCalls(db, "2027-01-05T14:10")
    expect(due.map((item) => ({ householdId: item.householdId, slotKey: item.slotKey }))).toEqual([
      { householdId: 1, slotKey: "2027-01-05T14:00" },
      { householdId: 2, slotKey: "2027-01-05T14:10" }
    ])
  })

  it("consumes schedule atomically, prevents double consumption, and preserves rescheduled booking", async () => {
    const fake = new FakeD1()
    const db = asD1(fake)

    await repo.setOneTimeVoiceCallSchedule(db, 1, {
      slotKey: "2027-01-05T15:00",
      reason: "原本預約"
    })

    // 過期 slotKey 不得誤刪已改期的新預約。
    expect(await repo.consumeOneTimeVoiceCallSchedule(db, 1, "2027-01-05T14:00")).toBeNull()
    expect((await repo.getOneTimeVoiceCallSchedule(db, 1))?.slotKey).toBe("2027-01-05T15:00")

    // 併發消費最多只能有一方成功。
    const [first, second] = await Promise.all([
      repo.consumeOneTimeVoiceCallSchedule(db, 1, "2027-01-05T15:00"),
      repo.consumeOneTimeVoiceCallSchedule(db, 1, "2027-01-05T15:00")
    ])
    const winners = [first, second].filter((item) => item !== null)
    expect(winners).toHaveLength(1)
    expect(winners[0]?.reason).toBe("原本預約")
    expect(await repo.getOneTimeVoiceCallSchedule(db, 1)).toBeNull()
  })
})
