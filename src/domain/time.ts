// 檔案用途：換算台北時區 (UTC+8) 的日期、整點、分鐘與星期標籤。
// 所在層：src/domain；提供排程、資料查詢與提示詞生成共用之時間純函式。
// 主要關聯：src/index.ts、src/db/repo.ts 與 src/scheduled/。

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000

export type WeekdayLabelZh = "週日" | "週一" | "週二" | "週三" | "週四" | "週五" | "週六"

const WEEKDAY_LABELS_ZH: readonly WeekdayLabelZh[] = [
  "週日",
  "週一",
  "週二",
  "週三",
  "週四",
  "週五",
  "週六"
]

export const weekdayLabelTaipei = (weekday: number): WeekdayLabelZh => {
  const index = ((Math.trunc(weekday) % 7) + 7) % 7
  return WEEKDAY_LABELS_ZH[index]!
}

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

// 供管理員「狀態」指令回報平板最後心跳時間，統一轉為台北時區易讀格式（YYYY-MM-DD HH:mm）。
export const formatTaipeiDateTime = (timestampMs: number): string => {
  const shifted = taipeiShifted(new Date(timestampMs))
  const year = shifted.getUTCFullYear()
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0")
  const day = String(shifted.getUTCDate()).padStart(2, "0")
  const hour = String(shifted.getUTCHours()).padStart(2, "0")
  const minute = String(shifted.getUTCMinutes()).padStart(2, "0")
  return `${year}-${month}-${day} ${hour}:${minute}`
}
