// 檔案用途：排程在白天時段輪替發送 Duolingo 學英文關心、跨宗教經典解釋、或問候今天長輩與看護吃什麼。
// 所在層：src/scheduled；由 Queue consumer 觸發，透過 LINE 送達家庭群組。
// 主要關聯：src/domain/chat.ts、src/domain/dailyFlow.ts (pushToMom)、src/db/repo.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"
import {
  generateDuolingoCheckIn,
  generateQuranReply,
  generateBibleReply,
  generateSutraReply,
  generateMealCheckIn,
  pickRandomQuranVerse,
  pickRandomBibleVerse,
  pickRandomSutra
} from "../domain/chat"
import { pushToMom } from "../domain/dailyFlow"
import { currentHourTaipei } from "../domain/time"
import { safeLog } from "../privacy/logGuard"

export type DaytimeReminderType = "duolingo" | "wisdom" | "meal"
export type WisdomTradition = "quran" | "bible" | "sutra"

export const DAYTIME_REMINDER_TYPES: readonly DaytimeReminderType[] = ["duolingo", "wisdom", "meal"]
export const WISDOM_TRADITIONS: readonly WisdomTradition[] = ["quran", "bible", "sutra"]

const pickNextFromCycle = <T extends string>(cycle: readonly T[], lastValue?: string | null): T => {
  if (!lastValue) return cycle[0]!
  const idx = cycle.indexOf(lastValue as T)
  if (idx === -1) return cycle[0]!
  return cycle[(idx + 1) % cycle.length]!
}

// 採固定輪替 (Round-Robin)，避免隨機抽樣連續出現同一種提醒而讓長輩覺得單調或膩。
export const pickNextDaytimeReminderType = (lastType?: string | null): DaytimeReminderType =>
  pickNextFromCycle(DAYTIME_REMINDER_TYPES, lastType)

export const pickNextWisdomTradition = (lastTradition?: string | null): WisdomTradition =>
  pickNextFromCycle(WISDOM_TRADITIONS, lastTradition)

// 主動推送只針對已由 webhook 記錄綁定的家庭群組發送；
// 若群組尚未記錄或家庭被暫停，則靜默跳過，絕不退回個人私聊。
export const sendDaytimeCheckIn = async (
  env: Env,
  db: D1Database,
  householdId = repo.DEFAULT_HOUSEHOLD_ID,
  hour = currentHourTaipei()
): Promise<void> => {
  if (await repo.isPaused(db, householdId)) return
  if (!(await repo.getLineGroupId(db, householdId))) return

  const lastType = await repo.getLastDaytimeReminder(db, householdId)
  const reminderType = pickNextDaytimeReminderType(lastType)

  let message: string
  let detail: string = reminderType

  if (reminderType === "duolingo") {
    message = await generateDuolingoCheckIn(env, db, householdId)
  } else if (reminderType === "wisdom") {
    const lastTradition = await repo.getLastWisdomTradition(db, householdId)
    const tradition = pickNextWisdomTradition(lastTradition)
    if (tradition === "quran") {
      message = await generateQuranReply(env, db, pickRandomQuranVerse(), householdId)
    } else if (tradition === "bible") {
      message = await generateBibleReply(env, db, pickRandomBibleVerse(), householdId)
    } else {
      message = await generateSutraReply(env, db, pickRandomSutra(), householdId)
    }
    await repo.setLastWisdomTradition(db, tradition, householdId)
    detail = `wisdom:${tradition}`
  } else {
    message = await generateMealCheckIn(env, db, hour, householdId)
  }

  // 第四個參數為 true，保留訊息下方的各種經文與聊天快速回覆按鈕。
  await pushToMom(env, db, message, true, undefined, householdId)
  await repo.setLastDaytimeReminder(db, reminderType, householdId)
  safeLog({ type: "daytime_checkin_sent", detail })
}
