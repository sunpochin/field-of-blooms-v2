import { describe, expect, it } from "vitest"
import { currentHourTaipei, daysAgoDateStr, todayDateStr } from "../../src/domain/time"

describe("todayDateStr", () => {
  it("converts a UTC instant to the Taipei calendar date (UTC+8)", () => {
    // 2026-07-06T16:30:00Z -> 2026-07-07 00:30 台北時間，跨過午夜
    const date = new Date("2026-07-06T16:30:00Z")
    expect(todayDateStr(date)).toBe("2026-07-07")
  })

  it("stays on the same day for a Taipei-morning UTC instant", () => {
    // 2026-07-06T02:00:00Z -> 2026-07-06 10:00 台北時間
    const date = new Date("2026-07-06T02:00:00Z")
    expect(todayDateStr(date)).toBe("2026-07-06")
  })
})

describe("currentHourTaipei", () => {
  it("returns the Taipei hour, not the UTC hour", () => {
    const date = new Date("2026-07-06T02:00:00Z")
    expect(currentHourTaipei(date)).toBe(10)
  })
})

describe("daysAgoDateStr", () => {
  it("subtracts whole days before converting to Taipei date", () => {
    const date = new Date("2026-07-06T02:00:00Z") // 2026-07-06 10:00 台北
    expect(daysAgoDateStr(7, date)).toBe("2026-06-29")
  })
})
