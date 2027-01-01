// 檔案用途：測試每日台北時間 20:10 固定晚間來電排程（去重、opt-in 隔離、天氣容錯與失敗告警）。
// 所在層：test/scheduled；以 FakeD1 與 mock Durable Object 驗證邊界條件。
// 主要關聯：src/scheduled/dailyVoiceCall.ts、src/db/repo.ts 與 src/voice/voiceCallRoom.ts。

import { describe, expect, it, vi, beforeEach } from "vitest"
import { FakeD1 } from "../testUtils/fakeD1"
import * as repo from "../../src/db/repo"
import type { Env } from "../../src/config/env"

const mockWeatherContext = {
  solarTerm: {
    name: "冬至",
    season: "冬" as const,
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

const { sendDailyVoiceCall, sendOneTimeVoiceCall, buildOneTimeVoiceCallGreetingPrompt } =
  await import("../../src/scheduled/dailyVoiceCall")
const weatherContext = await import("../../src/domain/weatherContext")
const opsAlert = await import("../../src/ops/alert")

const asD1 = (fake: FakeD1) => fake as unknown as D1Database

const makeEnvWithDo = (ringFetch: ReturnType<typeof vi.fn>): Env =>
  ({
    VOICE_CALL_ROOM: {
      idFromName: vi.fn((n: string) => n as unknown as DurableObjectId),
      get: vi.fn(() => ({ fetch: ringFetch }))
    } as unknown as DurableObjectNamespace
  }) as unknown as Env

describe("sendDailyVoiceCall", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("rings household 1 at 20:10 with seasonal context and deduplicates by slotKey", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    const ringFetch = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ delivered: 1, callId: "c1" }), { status: 200 })
      )
    const env = makeEnvWithDo(ringFetch)

    await sendDailyVoiceCall(env, asD1(fake), 1, "2026-12-30T20:10")
    await sendDailyVoiceCall(env, asD1(fake), 1, "2026-12-30T20:10")

    expect(ringFetch).toHaveBeenCalledOnce()
    const body = String(ringFetch.mock.calls[0]![1]?.body)
    expect(body).toContain("每日 20:10 晚間聊天來電")
    expect(body).toContain("剛量完血壓")
    expect(body).toContain("不要主動提去睡覺或早點休息")
    expect(body).not.toContain("晚安")
    expect(body).not.toContain("昨晚睡得好不好")
    expect(body).toContain("冬至")
    expect(body).toContain("不可用來催促或提醒做事")
    expect(opsAlert.sendOpsAlert).not.toHaveBeenCalled()
  })

  it("skips paused households, household 2+ without opt-in, and missing VOICE_CALL_ROOM", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 1, paused: 1 })
    fake.addHousehold({ id: 2 })
    const ringFetch = vi.fn()
    const env = makeEnvWithDo(ringFetch)

    await sendDailyVoiceCall(env, asD1(fake), 1, "2026-12-30T20:10")
    await sendDailyVoiceCall(env, asD1(fake), 2, "2026-12-30T20:10")
    await sendDailyVoiceCall({} as Env, asD1(fake), 1, "2026-12-30T20:10")

    expect(ringFetch).not.toHaveBeenCalled()
    expect(await repo.getLastSentSlot(asD1(fake), "daily_voice_call", 2)).toBeNull()
  })

  it("still rings when weather lookup throws", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    vi.mocked(weatherContext.buildSeasonalOpenerContext).mockRejectedValueOnce(new Error("boom"))
    const ringFetch = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ delivered: 1, callId: "c2" }), { status: 200 })
      )
    const env = makeEnvWithDo(ringFetch)

    await expect(
      sendDailyVoiceCall(env, asD1(fake), 1, "2026-12-30T20:10")
    ).resolves.toBeUndefined()
    expect(ringFetch).toHaveBeenCalledOnce()
    expect(opsAlert.sendOpsAlert).not.toHaveBeenCalled()
  })

  it("alerts ops without throwing when ring fails or delivers to zero devices", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    const ringFetch = vi
      .fn()
      .mockRejectedValueOnce(new Error("DO unreachable"))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ delivered: 0, callId: "c-miss" }), { status: 200 })
      )
    const env = makeEnvWithDo(ringFetch)

    await expect(
      sendDailyVoiceCall(env, asD1(fake), 1, "2026-12-30T20:10")
    ).resolves.toBeUndefined()
    expect(opsAlert.sendOpsAlert).toHaveBeenCalledWith(
      expect.stringContaining("每日 20:10 關心來電響鈴觸發失敗"),
      env,
      1
    )

    await expect(
      sendDailyVoiceCall(env, asD1(fake), 1, "2026-12-31T20:10")
    ).resolves.toBeUndefined()
    expect(opsAlert.sendOpsAlert).toHaveBeenCalledWith(
      expect.stringContaining("每日 20:10 關心來電響鈴未送達"),
      env,
      1
    )
  })
})

describe("sendOneTimeVoiceCall", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("adapts greeting prompt by Taipei time of day without morning blood-pressure or bedtime push", () => {
    const morning = buildOneTimeVoiceCallGreetingPrompt(9, mockWeatherContext, "問候早餐")
    expect(morning).toContain("早上")
    expect(morning).toContain("問候早餐")
    expect(morning).not.toContain("血壓")
    expect(morning).not.toContain("晚餐")
    expect(morning).toContain("不要主動提去睡覺或早點休息")
    expect(morning).toContain("只問一個")

    const afternoon = buildOneTimeVoiceCallGreetingPrompt(14, null)
    expect(afternoon).toContain("午後")
    expect(afternoon).not.toContain("血壓")
    expect(afternoon).toContain("不要主動提去睡覺或早點休息")

    const evening = buildOneTimeVoiceCallGreetingPrompt(19, null, "聊聊晚餐")
    expect(evening).toContain("晚飯後")
    expect(evening).toContain("聊聊晚餐")
    expect(evening).toContain("不要主動提去睡覺或早點休息")

    // 備註中的引號會被中和，且以 Unicode code point 切分避免切斷 emoji 代理對。
    const sanitized = buildOneTimeVoiceCallGreetingPrompt(10, null, "說「早安」" + "🌼".repeat(80))
    expect(sanitized).toContain("：「說 早安")
    expect(sanitized).not.toContain("「早安」")
    expect(sanitized).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
    expect(sanitized).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
  })

  it("uses actual current Taipei hour when a morning booking executes delayed in the evening", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    const db = asD1(fake)
    await repo.setOneTimeVoiceCallSchedule(db, 1, {
      slotKey: "2027-01-05T09:00",
      reason: "延遲問候"
    })
    const ringFetch = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ delivered: 1, callId: "delayed-1" }), { status: 200 })
      )
    const env = makeEnvWithDo(ringFetch)

    // 實際撥打時間為台北 21:30（UTC 13:30），應使用晚間語境而非原訂早上 09:00。
    await sendOneTimeVoiceCall(env, db, 1, "2027-01-05T09:00", new Date("2027-01-05T13:30:00Z"))

    expect(ringFetch).toHaveBeenCalledOnce()
    const body = String(ringFetch.mock.calls[0]![1]?.body)
    expect(body).toContain("晚飯後")
    expect(body).not.toContain("早餐")
  })

  it("preserves booking when pre-dispatch slot claim fails in D1", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    const db = asD1(fake)
    await repo.setOneTimeVoiceCallSchedule(db, 1, {
      slotKey: "2027-01-05T14:00",
      reason: "不能因 D1 抖動漏掉"
    })
    let failNextClaim = true
    const flakyDb = {
      prepare: (sql: string) => {
        if (failNextClaim && sql.includes("ON CONFLICT(key) DO UPDATE")) {
          failNextClaim = false
          throw new Error("D1 transient error")
        }
        return db.prepare(sql)
      }
    } as unknown as D1Database
    const ringFetch = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ delivered: 1, callId: "retry-ok" }), { status: 200 })
      )
    const env = makeEnvWithDo(ringFetch)

    await expect(
      sendOneTimeVoiceCall(env, flakyDb, 1, "2027-01-05T14:00", new Date("2027-01-05T06:00:00Z"))
    ).rejects.toThrow("D1 transient error")
    expect(ringFetch).not.toHaveBeenCalled()
    // 尚未進入撥號階段，預約必須完整保留供 Queue 重試。
    expect((await repo.getOneTimeVoiceCallSchedule(db, 1))?.slotKey).toBe("2027-01-05T14:00")

    // 重試恢復後應成功消費並撥號一次。
    await sendOneTimeVoiceCall(
      env,
      flakyDb,
      1,
      "2027-01-05T14:00",
      new Date("2027-01-05T06:00:00Z")
    )
    expect(ringFetch).toHaveBeenCalledOnce()
    expect(await repo.getOneTimeVoiceCallSchedule(db, 1)).toBeNull()
  })

  it("rings even when enableDailyVoiceCall is false and consumes schedule once", async () => {
    const fake = new FakeD1()
    // 第 2 戶預設 enableDailyVoiceCall = false，但明確的一次性預約仍要撥打。
    fake.addHousehold({ id: 2 })
    const db = asD1(fake)
    await repo.setOneTimeVoiceCallSchedule(db, 2, {
      slotKey: "2027-01-05T09:30",
      reason: "早安問候"
    })
    const ringFetch = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ delivered: 1, callId: "once-1" }), { status: 200 })
      )
    const env = makeEnvWithDo(ringFetch)
    const morningNow = new Date("2027-01-05T01:30:00Z") // 台北 09:30

    await sendOneTimeVoiceCall(env, db, 2, "2027-01-05T09:30", morningNow)
    await sendOneTimeVoiceCall(env, db, 2, "2027-01-05T09:30", morningNow)

    expect(ringFetch).toHaveBeenCalledOnce()
    const body = String(ringFetch.mock.calls[0]![1]?.body)
    expect(body).toContain("早安問候")
    expect(body).toContain("早上")
    expect(body).not.toContain("血壓")
    expect(await repo.getOneTimeVoiceCallSchedule(db, 2)).toBeNull()
    expect(opsAlert.sendOpsAlert).not.toHaveBeenCalled()
  })

  it("skips stale slotKey without consuming rescheduled booking and skips paused household", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    fake.addHousehold({ id: 2, paused: 1 })
    const db = asD1(fake)
    await repo.setOneTimeVoiceCallSchedule(db, 1, {
      slotKey: "2027-01-05T15:00",
      reason: "改期後"
    })
    await repo.setOneTimeVoiceCallSchedule(db, 2, {
      slotKey: "2027-01-05T14:00",
      reason: "暫停戶"
    })
    const ringFetch = vi.fn()
    const env = makeEnvWithDo(ringFetch)

    await sendOneTimeVoiceCall(env, db, 1, "2027-01-05T14:00")
    await sendOneTimeVoiceCall(env, db, 2, "2027-01-05T14:00")

    expect(ringFetch).not.toHaveBeenCalled()
    expect((await repo.getOneTimeVoiceCallSchedule(db, 1))?.slotKey).toBe("2027-01-05T15:00")
    expect((await repo.getOneTimeVoiceCallSchedule(db, 2))?.slotKey).toBe("2027-01-05T14:00")
  })

  it("alerts ops without throwing on undelivered or failed one-time ring", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    const db = asD1(fake)
    await repo.setOneTimeVoiceCallSchedule(db, 1, {
      slotKey: "2027-01-05T14:00",
      reason: "測試未送達"
    })
    const ringFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ delivered: 0, callId: "once-miss" }), { status: 200 })
      )
      .mockRejectedValueOnce(new Error("DO down"))
    const env = makeEnvWithDo(ringFetch)

    await expect(sendOneTimeVoiceCall(env, db, 1, "2027-01-05T14:00")).resolves.toBeUndefined()
    expect(opsAlert.sendOpsAlert).toHaveBeenCalledWith(
      expect.stringContaining("一次性預約語音來電響鈴未送達"),
      env,
      1
    )

    await repo.setOneTimeVoiceCallSchedule(db, 1, {
      slotKey: "2027-01-05T14:10",
      reason: "測試失敗"
    })
    await expect(sendOneTimeVoiceCall(env, db, 1, "2027-01-05T14:10")).resolves.toBeUndefined()
    expect(opsAlert.sendOpsAlert).toHaveBeenCalledWith(
      expect.stringContaining("一次性預約語音來電響鈴觸發失敗"),
      env,
      1
    )
  })
})
