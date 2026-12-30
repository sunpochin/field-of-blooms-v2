// 檔案用途：測試白天混雜提醒排程邏輯（Duolingo、宗教經典輪替、問候吃什麼、樓下大廳散步與具體作息關心）。
// 所在層：test/scheduled；以 FakeD1 驗證輪替順序、群組綁定檢查與保留快速回覆按鈕。
// 主要關聯：src/scheduled/daytimeCheckIn.ts、src/domain/chat.ts 與 src/domain/dailyFlow.ts。

import { describe, expect, it, vi, beforeEach } from "vitest"
import { FakeD1 } from "../testUtils/fakeD1"
import * as repo from "../../src/db/repo"
import type { Env } from "../../src/config/env"

vi.mock("../../src/domain/chat", () => ({
  generateDuolingoCheckIn: vi.fn().mockResolvedValue("Duolingo 關心 🌼"),
  generateQuranReply: vi.fn().mockResolvedValue("古蘭經陪伴 🌼"),
  generateBibleReply: vi.fn().mockResolvedValue("聖經陪伴 🌼"),
  generateSutraReply: vi.fn().mockResolvedValue("東方智慧陪伴 🌼"),
  generateMealCheckIn: vi.fn().mockResolvedValue("今天跟看護吃什麼呢？ 🌼"),
  generateWalkCheckIn: vi.fn().mockResolvedValue("樓下大廳走走關心 🌼"),
  pickRandomQuranVerse: vi.fn().mockReturnValue({ id: "q1" }),
  pickRandomBibleVerse: vi.fn().mockReturnValue({ id: "b1" }),
  pickRandomSutra: vi.fn().mockReturnValue("心經")
}))
vi.mock("../../src/domain/dailyFlow", () => ({
  pushToMom: vi.fn().mockResolvedValue([true, true])
}))
const mockWeatherContext = {
  solarTerm: {
    name: "冬至",
    season: "冬",
    isExactDay: true,
    daysSince: 0,
    daysUntilNext: 14,
    nextName: "小寒",
    label: "今天正好是冬至",
    vibe: "冬至是一年裡夜最長的日子，屋裡亮著燈、暖暖的特別安心"
  },
  weather: null,
  promptContext: "節氣與季節：今天正好是冬至（冬季）。",
  openerPrefix: "今天正好是冬至，屋裡亮著燈、暖暖的特別安心。"
}
vi.mock("../../src/domain/weatherContext", () => ({
  buildSeasonalOpenerContext: vi.fn().mockResolvedValue(mockWeatherContext)
}))
vi.mock("../../src/ops/alert", () => ({
  sendOpsAlert: vi.fn().mockResolvedValue(undefined)
}))

const { sendDaytimeCheckIn } = await import("../../src/scheduled/daytimeCheckIn")
const dailyFlow = await import("../../src/domain/dailyFlow")
const chat = await import("../../src/domain/chat")
const weatherContext = await import("../../src/domain/weatherContext")
const opsAlert = await import("../../src/ops/alert")

const asD1 = (fake: FakeD1) => fake as unknown as D1Database
const baseEnv = { GEMINI_API_KEY: "key" } as Env

describe("sendDaytimeCheckIn", () => {
  beforeEach(() => vi.clearAllMocks())

  it("rotates duolingo -> wisdom (quran/bible/sutra) -> meal -> walk without repeating", async () => {
    const fake = new FakeD1()
    await repo.setLineGroupId(asD1(fake), "GROUP_1")

    // 第 1 次：duolingo
    await sendDaytimeCheckIn(baseEnv, asD1(fake), 1, 13)
    expect(dailyFlow.pushToMom).toHaveBeenLastCalledWith(
      baseEnv,
      asD1(fake),
      "Duolingo 關心 🌼",
      true,
      undefined,
      1
    )

    // 第 2 次：wisdom (quran)
    await sendDaytimeCheckIn(baseEnv, asD1(fake), 1, 16)
    expect(dailyFlow.pushToMom).toHaveBeenLastCalledWith(
      baseEnv,
      asD1(fake),
      "古蘭經陪伴 🌼",
      true,
      undefined,
      1
    )

    // 第 3 次：meal
    await sendDaytimeCheckIn(baseEnv, asD1(fake), 1, 19)
    expect(dailyFlow.pushToMom).toHaveBeenLastCalledWith(
      baseEnv,
      asD1(fake),
      "今天跟看護吃什麼呢？ 🌼",
      true,
      undefined,
      1
    )

    // 第 4 次：walk（每日一次樓下大廳散步與具體作息關心）
    await sendDaytimeCheckIn(baseEnv, asD1(fake), 1, 8)
    expect(dailyFlow.pushToMom).toHaveBeenLastCalledWith(
      baseEnv,
      asD1(fake),
      "樓下大廳走走關心 🌼",
      true,
      undefined,
      1
    )

    // 第 5 次：回到 duolingo
    await sendDaytimeCheckIn(baseEnv, asD1(fake), 1, 13)
    expect(dailyFlow.pushToMom).toHaveBeenLastCalledWith(
      baseEnv,
      asD1(fake),
      "Duolingo 關心 🌼",
      true,
      undefined,
      1
    )

    // 第 6 次：wisdom (輪替到 bible)
    await sendDaytimeCheckIn(baseEnv, asD1(fake), 1, 16)
    expect(dailyFlow.pushToMom).toHaveBeenLastCalledWith(
      baseEnv,
      asD1(fake),
      "聖經陪伴 🌼",
      true,
      undefined,
      1
    )
  })

  it("records bot turn in chat_turns and skips duplicate slotKey", async () => {
    const fake = new FakeD1()
    await repo.setLineGroupId(asD1(fake), "GROUP_1")

    await sendDaytimeCheckIn(baseEnv, asD1(fake), 1, 13, "2026-07-06T13:00")

    expect(fake.chatTurns).toHaveLength(1)
    expect(fake.chatTurns[0]).toMatchObject({
      household_id: 1,
      role: "bot",
      content: "Duolingo 關心 🌼"
    })

    // 同一時段重複派送時應略過，不重複推播
    await sendDaytimeCheckIn(baseEnv, asD1(fake), 1, 13, "2026-07-06T13:00")
    expect(dailyFlow.pushToMom).toHaveBeenCalledOnce()
  })

  it("claims slot atomically under concurrent calls so only one push is sent", async () => {
    const fake = new FakeD1()
    await repo.setLineGroupId(asD1(fake), "GROUP_1")

    await Promise.all([
      sendDaytimeCheckIn(baseEnv, asD1(fake), 1, 13, "2026-07-06T13:00"),
      sendDaytimeCheckIn(baseEnv, asD1(fake), 1, 13, "2026-07-06T13:00")
    ])

    expect(dailyFlow.pushToMom).toHaveBeenCalledOnce()
  })

  it("throws, releases slot claim, and preserves cursors/memory when pushToMom fails", async () => {
    const fake = new FakeD1()
    await repo.setLineGroupId(asD1(fake), "GROUP_1")
    vi.mocked(dailyFlow.pushToMom).mockResolvedValueOnce([false])

    await expect(
      sendDaytimeCheckIn(baseEnv, asD1(fake), 1, 13, "2026-07-06T13:00")
    ).rejects.toThrow("daytimeCheckIn push failed")
    expect(await repo.getLastDaytimeReminder(asD1(fake), 1)).toBeNull()
    expect(await repo.getLastSentSlot(asD1(fake), "daytime_checkin", 1)).toBeNull()
    expect(fake.chatTurns).toHaveLength(0)

    // 失敗釋放 slot 後，同一時段重試應該可以成功發送
    await sendDaytimeCheckIn(baseEnv, asD1(fake), 1, 13, "2026-07-06T13:00")
    expect(dailyFlow.pushToMom).toHaveBeenCalledTimes(2)
    expect(await repo.getLastSentSlot(asD1(fake), "daytime_checkin", 1)).toBe("2026-07-06T13:00")
  })

  it("does nothing when no LINE group is remembered or household is paused", async () => {
    await sendDaytimeCheckIn(baseEnv, asD1(new FakeD1()), 1, 13)
    expect(dailyFlow.pushToMom).not.toHaveBeenCalled()

    const fake = new FakeD1()
    await repo.setLineGroupId(asD1(fake), "GROUP_1")
    await repo.setConfig(asD1(fake), "paused", "true")
    await sendDaytimeCheckIn(baseEnv, asD1(fake), 1, 13)
    expect(dailyFlow.pushToMom).not.toHaveBeenCalled()
  })

  it("skips disabled reminder types and filters wisdom traditions per household", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    fake.addHousehold({ id: 2 })
    await repo.setLineGroupId(asD1(fake), "GROUP_2", 2)
    await repo.setHouseholdSettings(asD1(fake), 2, {
      enableDuolingo: false,
      enabledWisdomTraditions: ["bible"],
      enableMealCheckIn: true
    })

    // 第 1 次：跳過 duolingo，直接進 wisdom:bible
    await sendDaytimeCheckIn(baseEnv, asD1(fake), 2, 13)
    expect(dailyFlow.pushToMom).toHaveBeenLastCalledWith(
      baseEnv,
      asD1(fake),
      "聖經陪伴 🌼",
      true,
      undefined,
      2
    )

    // 第 2 次：進 meal
    await sendDaytimeCheckIn(baseEnv, asD1(fake), 2, 19)
    expect(dailyFlow.pushToMom).toHaveBeenLastCalledWith(
      baseEnv,
      asD1(fake),
      "今天跟看護吃什麼呢？ 🌼",
      true,
      undefined,
      2
    )

    // 第 3 次：再回到 wisdom:bible（不出現 quran/sutra/duolingo）
    await sendDaytimeCheckIn(baseEnv, asD1(fake), 2, 13)
    expect(dailyFlow.pushToMom).toHaveBeenLastCalledWith(
      baseEnv,
      asD1(fake),
      "聖經陪伴 🌼",
      true,
      undefined,
      2
    )
  })

  it("skips without claiming slot when all daytime check-ins are disabled", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 2 })
    await repo.setLineGroupId(asD1(fake), "GROUP_2", 2)
    await repo.setHouseholdSettings(asD1(fake), 2, {
      enableDuolingo: false,
      enabledWisdomTraditions: [],
      enableMealCheckIn: false,
      enableWalkCheckIn: false
    })

    await sendDaytimeCheckIn(baseEnv, asD1(fake), 2, 13, "2026-07-06T13:00")
    expect(dailyFlow.pushToMom).not.toHaveBeenCalled()
    expect(await repo.getLastSentSlot(asD1(fake), "daytime_checkin", 2)).toBeNull()
  })

  it("rings VOICE_CALL_ROOM best-effort after sending a walk check-in and alerts on failure", async () => {
    const fake = new FakeD1()
    await repo.setLineGroupId(asD1(fake), "GROUP_1")
    await repo.setLastDaytimeReminder(asD1(fake), "meal", 1)
    const ringFetch = vi
      .fn()
      .mockRejectedValueOnce(new Error("DO unreachable"))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ delivered: 0, callId: "c-miss" }), { status: 200 })
      )
    const envWithDo = {
      ...baseEnv,
      VOICE_CALL_ROOM: {
        idFromName: vi.fn((n: string) => n as unknown as DurableObjectId),
        get: vi.fn(() => ({ fetch: ringFetch }))
      } as unknown as DurableObjectNamespace
    }

    await expect(
      sendDaytimeCheckIn(envWithDo, asD1(fake), 1, 16, "2026-07-06T16:00")
    ).resolves.toBeUndefined()
    expect(dailyFlow.pushToMom).toHaveBeenCalledOnce()
    expect(ringFetch).toHaveBeenCalledOnce()
    expect(opsAlert.sendOpsAlert).toHaveBeenCalledWith(
      expect.stringContaining("大廳散步來電響鈴觸發失敗"),
      envWithDo,
      1
    )
    expect(await repo.getLastDaytimeReminder(asD1(fake), 1)).toBe("walk")

    // 若響鈴回應 delivered: 0 也應發出 Fail-Loudly 告警
    await repo.setLastDaytimeReminder(asD1(fake), "meal", 1)
    await expect(
      sendDaytimeCheckIn(envWithDo, asD1(fake), 1, 16, "2026-07-07T16:00")
    ).resolves.toBeUndefined()
    expect(opsAlert.sendOpsAlert).toHaveBeenCalledWith(
      expect.stringContaining("大廳散步來電響鈴未送達"),
      envWithDo,
      1
    )
  })

  it("passes seasonal opener to duolingo/meal/walk and skips weather lookup for wisdom", async () => {
    const fake = new FakeD1()
    await repo.setLineGroupId(asD1(fake), "GROUP_1")

    // duolingo
    await sendDaytimeCheckIn(baseEnv, asD1(fake), 1, 13)
    expect(weatherContext.buildSeasonalOpenerContext).toHaveBeenCalledTimes(1)
    expect(chat.generateDuolingoCheckIn).toHaveBeenLastCalledWith(
      baseEnv,
      asD1(fake),
      1,
      mockWeatherContext
    )

    // wisdom：不應呼叫天氣／節氣查詢
    await sendDaytimeCheckIn(baseEnv, asD1(fake), 1, 16)
    expect(weatherContext.buildSeasonalOpenerContext).toHaveBeenCalledTimes(1)

    // meal
    await sendDaytimeCheckIn(baseEnv, asD1(fake), 1, 19)
    expect(weatherContext.buildSeasonalOpenerContext).toHaveBeenCalledTimes(2)
    expect(chat.generateMealCheckIn).toHaveBeenLastCalledWith(
      baseEnv,
      asD1(fake),
      19,
      1,
      mockWeatherContext
    )

    // walk（同時把純氛圍開場提示帶進語音響鈴 greetingPrompt）
    const ringFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ delivered: 1, callId: "walk-c1" }), { status: 200 })
      )
    const envWithDo = {
      ...baseEnv,
      VOICE_CALL_ROOM: {
        idFromName: vi.fn((n: string) => n as unknown as DurableObjectId),
        get: vi.fn(() => ({ fetch: ringFetch }))
      } as unknown as DurableObjectNamespace
    }
    await sendDaytimeCheckIn(envWithDo, asD1(fake), 1, 8)
    expect(weatherContext.buildSeasonalOpenerContext).toHaveBeenCalledTimes(3)
    expect(chat.generateWalkCheckIn).toHaveBeenLastCalledWith(
      envWithDo,
      asD1(fake),
      1,
      mockWeatherContext
    )
    const ringInit = ringFetch.mock.calls[0]![1]
    expect(String(ringInit?.body)).toContain("冬至")
    expect(String(ringInit?.body)).toContain("不可用來催促或提醒做事")
  })

  it("still sends daytime check-in normally if weather lookup unexpectedly throws", async () => {
    const fake = new FakeD1()
    await repo.setLineGroupId(asD1(fake), "GROUP_1")
    vi.mocked(weatherContext.buildSeasonalOpenerContext).mockRejectedValueOnce(new Error("boom"))

    await expect(
      sendDaytimeCheckIn(baseEnv, asD1(fake), 1, 13, "2026-12-22T13:00")
    ).resolves.toBeUndefined()
    expect(chat.generateDuolingoCheckIn).toHaveBeenLastCalledWith(baseEnv, asD1(fake), 1, null)
    expect(dailyFlow.pushToMom).toHaveBeenCalledOnce()
  })
})
