// 檔案用途：測試台北時區 24 節氣純計算、Open-Meteo 免費天氣查詢容錯退回與「永不要求長輩做事」文案護欄。
// 所在層：test/domain；驗證無外部依賴的天文計算、短 timeout 中止與設計鐵律禁詞檢查。
// 主要關聯：src/domain/weatherContext.ts。

import { afterEach, describe, expect, it, vi } from "vitest"
import {
  buildSeasonalOpenerContext,
  buildWeatherAtmosphereLine,
  fetchTaiwanWeatherSummary,
  getSolarTermInfo,
  SOLAR_TERMS
} from "../../src/domain/weatherContext"

// 禁止在天氣／節氣陪伴開場文案中出現要求、催促或提醒長輩做事的詞彙。
const FORBIDDEN_COMMAND_WORDS = [
  "記得",
  "多穿",
  "多喝水",
  "去散步",
  "別忘",
  "帶傘",
  "穿外套",
  "快去",
  "快出門",
  "要多",
  "應該去",
  "注意保暖",
  "小心著涼",
  "必須"
] as const

const expectNoCommandTone = (text: string) => {
  for (const word of FORBIDDEN_COMMAND_WORDS) {
    expect(text, `不應出現提醒／命令詞「${word}」於：「${text}」`).not.toContain(word)
  }
}

describe("getSolarTermInfo", () => {
  it("computes accurate Taipei-timezone dates across multiple years", () => {
    // 2026 年關鍵節氣（台北時間日期）
    expect(getSolarTermInfo(new Date("2026-02-04T02:00:00Z"))).toMatchObject({
      name: "立春",
      season: "春",
      isExactDay: true,
      daysSince: 0
    })
    expect(getSolarTermInfo(new Date("2026-03-20T14:00:00Z"))).toMatchObject({
      name: "春分",
      season: "春",
      isExactDay: true
    })
    expect(getSolarTermInfo(new Date("2026-04-05T02:00:00Z"))).toMatchObject({
      name: "清明",
      season: "春",
      isExactDay: true
    })
    expect(getSolarTermInfo(new Date("2026-06-21T08:00:00Z"))).toMatchObject({
      name: "夏至",
      season: "夏",
      isExactDay: true
    })
    expect(getSolarTermInfo(new Date("2026-09-23T02:00:00Z"))).toMatchObject({
      name: "秋分",
      season: "秋",
      isExactDay: true
    })
    expect(getSolarTermInfo(new Date("2026-12-22T02:00:00Z"))).toMatchObject({
      name: "冬至",
      season: "冬",
      isExactDay: true
    })

    // 跨年份驗證：2025 與 2027 年春分與冬至
    expect(getSolarTermInfo(new Date("2025-03-20T10:00:00Z"))).toMatchObject({
      name: "春分",
      isExactDay: true
    })
    // 2025 年冬至精確落在 2025-12-21 23:03 台北時間（UTC 15:03），跨過 UTC+8 午夜後即為冬至後第 1 天
    expect(getSolarTermInfo(new Date("2025-12-21T15:30:00Z"))).toMatchObject({
      name: "冬至",
      isExactDay: true,
      daysSince: 0
    })
    expect(getSolarTermInfo(new Date("2025-12-21T16:00:00Z"))).toMatchObject({
      name: "冬至",
      isExactDay: false,
      daysSince: 1
    })
    expect(getSolarTermInfo(new Date("2027-03-21T02:00:00Z"))).toMatchObject({
      name: "春分",
      isExactDay: true
    })
  })

  it("handles year-boundary transitions between 冬至 and 小寒 cleanly", () => {
    // 2026-12-31 台北時間位於 2026 冬至之後、2027 小寒之前
    const dec31 = getSolarTermInfo(new Date("2026-12-31T02:00:00Z"))
    expect(dec31.name).toBe("冬至")
    expect(dec31.nextName).toBe("小寒")
    expect(dec31.season).toBe("冬")
    expect(dec31.daysUntilNext).toBe(5)

    // 2026-01-02 台北時間位於 2025 冬至之後、2026 小寒之前
    const jan2 = getSolarTermInfo(new Date("2026-01-02T02:00:00Z"))
    expect(jan2.name).toBe("冬至")
    expect(jan2.nextName).toBe("小寒")
    expect(jan2.daysUntilNext).toBe(3)
  })

  it("labels upcoming solar term 1-2 days ahead using next term vibe", () => {
    const dayBeforeStartOfSpring = getSolarTermInfo(new Date("2026-02-03T02:00:00Z"))
    expect(dayBeforeStartOfSpring.name).toBe("大寒")
    expect(dayBeforeStartOfSpring.nextName).toBe("立春")
    expect(dayBeforeStartOfSpring.daysUntilNext).toBe(1)
    expect(dayBeforeStartOfSpring.label).toBe("明天就是立春")
    expect(dayBeforeStartOfSpring.vibe).toContain("立春")
  })
})

describe("fetchTaiwanWeatherSummary", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("parses valid Open-Meteo response and passes Taiwan coordinates with Asia/Taipei timezone", async () => {
    const fetchSpy = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          current: {
            temperature_2m: 17.4,
            apparent_temperature: 16.2,
            weather_code: 51
          }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    )

    const summary = await fetchTaiwanWeatherSummary({ fetchImpl: fetchSpy })

    expect(summary).toEqual({
      temperatureC: 17,
      apparentTemperatureC: 16,
      weatherCode: 51,
      conditionLabel: "下著毛毛雨",
      feelLabel: "涼涼的",
      atmosphereLine: "外面下著毛毛雨，待在家裡喝杯熱茶很舒服"
    })
    const calledUrl = String(fetchSpy.mock.calls[0]![0])
    expect(calledUrl).toContain("api.open-meteo.com/v1/forecast")
    expect(calledUrl).toContain("latitude=25.033")
    expect(calledUrl).toContain("longitude=121.5654")
    expect(calledUrl).toContain("timezone=Asia%2FTaipei")
  })

  it("silently returns null on timeout, HTTP error, network error, or malformed JSON", async () => {
    const slowFetch = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted")
            err.name = "AbortError"
            reject(err)
          })
        })
    )
    expect(await fetchTaiwanWeatherSummary({ timeoutMs: 15, fetchImpl: slowFetch })).toBeNull()

    const httpErrorFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("err", { status: 503 }))
    expect(await fetchTaiwanWeatherSummary({ fetchImpl: httpErrorFetch })).toBeNull()

    const networkErrorFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"))
    expect(await fetchTaiwanWeatherSummary({ fetchImpl: networkErrorFetch })).toBeNull()

    const malformedFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ current: { temperature_2m: "bad" } })))
    expect(await fetchTaiwanWeatherSummary({ fetchImpl: malformedFetch })).toBeNull()
  })
})

describe("buildSeasonalOpenerContext", () => {
  it("combines solar term and Taiwan weather when API succeeds", async () => {
    const fetchOk = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          current: {
            temperature_2m: 22.2,
            apparent_temperature: 22.0,
            weather_code: 0
          }
        })
      )
    )

    const ctx = await buildSeasonalOpenerContext({
      now: new Date("2026-03-20T02:00:00Z"),
      fetchImpl: fetchOk
    })

    expect(ctx.solarTerm.name).toBe("春分")
    expect(ctx.weather?.conditionLabel).toBe("晴朗")
    expect(ctx.promptContext).toContain("今天正好是春分")
    expect(ctx.promptContext).toContain("約 22°C")
    expectNoCommandTone(ctx.promptContext)
    expectNoCommandTone(ctx.openerPrefix)
  })

  it("falls back seamlessly to solar-term-only opener when weather fetch fails", async () => {
    const fetchFail = vi.fn<typeof fetch>().mockRejectedValue(new Error("network down"))

    const ctx = await buildSeasonalOpenerContext({
      now: new Date("2026-12-22T02:00:00Z"),
      fetchImpl: fetchFail
    })

    expect(ctx.weather).toBeNull()
    expect(ctx.solarTerm.name).toBe("冬至")
    expect(ctx.promptContext).toContain("今天正好是冬至")
    expect(ctx.openerPrefix).toContain("冬至")
    expectNoCommandTone(ctx.promptContext)
    expectNoCommandTone(ctx.openerPrefix)
  })
})

describe("design rule: zero commanding or reminding language", () => {
  it("ensures all 24 solar terms and weather atmosphere lines stay strictly observational and warm", () => {
    expect(SOLAR_TERMS).toHaveLength(24)
    for (const term of SOLAR_TERMS) {
      expectNoCommandTone(term.vibe)
    }

    const sampleCodes = [0, 1, 2, 3, 45, 48, 51, 55, 61, 65, 80, 82, 95, 999]
    const sampleTemps = [10, 16, 22, 27, 32, 36]
    for (const code of sampleCodes) {
      for (const temp of sampleTemps) {
        expectNoCommandTone(buildWeatherAtmosphereLine(code, temp))
      }
    }
  })
})
