const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000

// Cloudflare Workers 的執行環境是 UTC；用「加 8 小時再讀 UTC 欄位」
// 的慣例換算台北時間（沿用 blood-pressure-tracker/worker 的作法）。
const taipeiShifted = (date: Date = new Date()): Date => new Date(date.getTime() + TAIPEI_OFFSET_MS)

export const todayDateStr = (date: Date = new Date()): string => {
  const shifted = taipeiShifted(date)
  const year = shifted.getUTCFullYear()
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0")
  const day = String(shifted.getUTCDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

export const currentHourTaipei = (date: Date = new Date()): number =>
  taipeiShifted(date).getUTCHours()

export const currentMinuteTaipei = (date: Date = new Date()): number =>
  taipeiShifted(date).getUTCMinutes()

export const currentWeekdayTaipei = (date: Date = new Date()): number =>
  taipeiShifted(date).getUTCDay()

export const daysAgoDateStr = (days: number, date: Date = new Date()): string =>
  todayDateStr(new Date(date.getTime() - days * 24 * 60 * 60 * 1000))
