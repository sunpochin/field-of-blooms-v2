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
export type WisdomTradition = repo.WisdomTradition

export const DAYTIME_REMINDER_TYPES: readonly DaytimeReminderType[] = ["duolingo", "wisdom", "meal"]
export const WISDOM_TRADITIONS: readonly WisdomTradition[] = ["quran", "bible", "sutra"]

const pickNextFromCycle = <T extends string>(
  cycle: readonly T[],
  lastValue?: string | null
): T | null => {
  if (cycle.length === 0) return null
  if (!lastValue) return cycle[0]!
  const idx = cycle.indexOf(lastValue as T)
  if (idx === -1) return cycle[0]!
  return cycle[(idx + 1) % cycle.length]!
}

// 依各戶設定篩選啟用的日間關心項目，避免把 Duolingo 或不適用的關心類型推給沒有該需求的家庭。
export const getEnabledDaytimeReminderTypes = (
  settings: repo.ResolvedHouseholdSettings
): DaytimeReminderType[] => {
  const types: DaytimeReminderType[] = []
  if (settings.enableDuolingo) types.push("duolingo")
  if (settings.enabledWisdomTraditions.length > 0) types.push("wisdom")
  if (settings.enableMealCheckIn) types.push("meal")
  return types
}

export const hasEnabledDaytimeCheckIn = (settings: repo.ResolvedHouseholdSettings): boolean =>
  getEnabledDaytimeReminderTypes(settings).length > 0

// 採固定輪替 (Round-Robin)，避免隨機抽樣連續出現同一種提醒而讓長輩覺得單調或膩。
export const pickNextDaytimeReminderType = (
  lastType?: string | null,
  enabledTypes: readonly DaytimeReminderType[] = DAYTIME_REMINDER_TYPES
): DaytimeReminderType | null => pickNextFromCycle(enabledTypes, lastType)

export const pickNextWisdomTradition = (
  lastTradition?: string | null,
  enabledTraditions: readonly WisdomTradition[] = WISDOM_TRADITIONS
): WisdomTradition | null => pickNextFromCycle(enabledTraditions, lastTradition)

// 主動推送只針對已由 webhook 記錄綁定的家庭群組發送；
// 若群組尚未記錄、家庭被暫停或所有日間關心皆停用，則靜默跳過，絕不退回個人私聊。
export const sendDaytimeCheckIn = async (
  env: Env,
  db: D1Database,
  householdId = repo.DEFAULT_HOUSEHOLD_ID,
  hour = currentHourTaipei(),
  slotKey?: string
): Promise<void> => {
  if (await repo.isPaused(db, householdId)) return
  if (!(await repo.getLineGroupId(db, householdId))) return

  const settings = await repo.getHouseholdSettings(db, householdId)
  const enabledTypes = getEnabledDaytimeReminderTypes(settings)
  if (enabledTypes.length === 0) {
    safeLog({ type: "daytime_checkin_skipped_disabled", detail: String(householdId) })
    return
  }

  if (slotKey) {
    // 必須在生成與推送前先以原子 UPSERT 搶佔 slot，避免同一個時段兩個併發任務同時發送。
    const claimed = await repo.tryClaimSlot(db, "daytime_checkin", slotKey, householdId)
    if (!claimed) {
      safeLog({ type: "daytime_checkin_skipped_duplicate_slot", detail: slotKey })
      return
    }
  }

  let message: string
  let detail: string = "duolingo"
  let reminderType: DaytimeReminderType
  let selectedTradition: WisdomTradition | null = null

  try {
    const lastType = await repo.getLastDaytimeReminder(db, householdId)
    const nextType = pickNextDaytimeReminderType(lastType, enabledTypes)
    if (!nextType) return
    reminderType = nextType
    detail = reminderType

    if (reminderType === "duolingo") {
      message = await generateDuolingoCheckIn(env, db, householdId)
    } else if (reminderType === "wisdom") {
      const lastTradition = await repo.getLastWisdomTradition(db, householdId)
      const tradition = pickNextWisdomTradition(lastTradition, settings.enabledWisdomTraditions)
      if (!tradition) {
        safeLog({ type: "daytime_checkin_skipped_disabled", detail: String(householdId) })
        return
      }
      selectedTradition = tradition
      if (tradition === "quran") {
        message = await generateQuranReply(env, db, pickRandomQuranVerse(), householdId)
      } else if (tradition === "bible") {
        message = await generateBibleReply(env, db, pickRandomBibleVerse(), householdId)
      } else {
        message = await generateSutraReply(env, db, pickRandomSutra(), householdId)
      }
      detail = `wisdom:${tradition}`
    } else {
      message = await generateMealCheckIn(env, db, hour, householdId)
    }

    // 第四個參數為 true，保留訊息下方的各種經文與聊天快速回覆按鈕。
    const results = await pushToMom(env, db, message, true, undefined, householdId)
    if (!results.some(Boolean)) {
      // 推送失敗不可推進輪替游標或保留 slot 佔用，先釋放 slot 再丟錯交由 Queue 重試。
      safeLog({ type: "daytime_checkin_push_failed", detail })
      throw new Error(`daytimeCheckIn push failed: ${detail}`)
    }
  } catch (error) {
    if (slotKey) {
      await repo.releaseClaimedSlot(db, "daytime_checkin", slotKey, householdId)
    }
    throw error
  }

  // 已成功送到 LINE 後才寫入輪替狀態與 bot 記憶；寫庫偶發失敗只記 log，不重送避免洗版。
  try {
    await repo.setLastDaytimeReminder(db, reminderType, householdId)
    if (selectedTradition) {
      await repo.setLastWisdomTradition(db, selectedTradition, householdId)
    }
    await repo.addChatTurn(db, "bot", message, householdId)
  } catch {
    safeLog({ type: "daytime_checkin_post_write_failed", detail })
  }

  safeLog({ type: "daytime_checkin_sent", detail })
}
