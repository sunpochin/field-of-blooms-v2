// 檔案用途：排程在白天時段輪替發送 Duolingo 學英文關心、跨宗教經典解釋、問候長輩與看護吃什麼，以及樓下大廳散步與具體作息關心。
// 所在層：src/scheduled；由 Queue consumer 觸發，透過 LINE 送達家庭群組。
// 主要關聯：src/domain/chat.ts、src/domain/dailyFlow.ts (pushToMom)、src/db/repo.ts、src/voice/voiceCallRoom.ts 與 src/ops/alert.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { sendOpsAlert } from "../ops/alert"
import {
  generateDuolingoCheckIn,
  generateQuranReply,
  generateBibleReply,
  generateSutraReply,
  generateMealCheckIn,
  generateWalkCheckIn,
  pickRandomQuranVerse,
  pickRandomBibleVerse,
  pickRandomSutra
} from "../domain/chat"
import { pushToMom } from "../domain/dailyFlow"
import { currentHourTaipei } from "../domain/time"
import { buildSeasonalOpenerContext, type SeasonalOpenerContext } from "../domain/weatherContext"
import { safeLog } from "../privacy/logGuard"
import { triggerHouseholdVoiceRing } from "../voice/voiceCallRoom"

export type DaytimeReminderType = "duolingo" | "wisdom" | "meal" | "walk"
export type WisdomTradition = repo.WisdomTradition

// 4 種日間關心恰好對齊預設家庭每天 4 個時段（8, 13, 16, 19），確保每天都有一次樓下大廳散步與具體是非題關心。
export const DAYTIME_REMINDER_TYPES: readonly DaytimeReminderType[] = [
  "duolingo",
  "wisdom",
  "meal",
  "walk"
]
export const WISDOM_TRADITIONS: readonly WisdomTradition[] = ["quran", "bible", "sutra"]

const pickNextFromCycle = <T extends string>(
  cycle: readonly T[],
  lastValue?: string | null
): T | null => {
  if (cycle.length === 0) return null
  const idx = lastValue ? cycle.indexOf(lastValue as T) : -1
  return cycle[(idx + 1) % cycle.length]!
}

// 依各戶設定篩選啟用的日間關心項目，避免把不適用的關心類型推給沒有該需求的家庭。
export const getEnabledDaytimeReminderTypes = (
  settings: repo.ResolvedHouseholdSettings
): DaytimeReminderType[] => [
  ...(settings.enableDuolingo ? (["duolingo"] as const) : []),
  ...(settings.enabledWisdomTraditions.length > 0 ? (["wisdom"] as const) : []),
  ...(settings.enableMealCheckIn ? (["meal"] as const) : []),
  ...(settings.enableWalkCheckIn ? (["walk"] as const) : [])
]

export const hasEnabledDaytimeCheckIn = (settings: repo.ResolvedHouseholdSettings): boolean =>
  getEnabledDaytimeReminderTypes(settings).length > 0

export const pickNextDaytimeReminderType = (
  lastType?: string | null,
  enabledTypes: readonly DaytimeReminderType[] = DAYTIME_REMINDER_TYPES
): DaytimeReminderType | null => pickNextFromCycle(enabledTypes, lastType)

export const pickNextWisdomTradition = (
  lastTradition?: string | null,
  enabledTraditions: readonly WisdomTradition[] = WISDOM_TRADITIONS
): WisdomTradition | null => pickNextFromCycle(enabledTraditions, lastTradition)

// 靜默取得台灣天氣與節氣開場；雙重攔截任何意外例外，絕不因天氣輔助資訊阻擋或失敗排程推播。
const loadSeasonalOpenerSafely = async (now: Date): Promise<SeasonalOpenerContext | null> => {
  try {
    return await buildSeasonalOpenerContext({ now })
  } catch {
    safeLog({ type: "weather_context_unexpected_error" })
    return null
  }
}

// 主動推送只針對已綁定的家庭群組發送；未綁定、暫停或全停用時靜默跳過，絕不退回個人私聊。
export const sendDaytimeCheckIn = async (
  env: Env,
  db: D1Database,
  householdId = repo.DEFAULT_HOUSEHOLD_ID,
  hour = currentHourTaipei(),
  slotKey?: string,
  now: Date = new Date()
): Promise<void> => {
  if (await repo.isPaused(db, householdId)) return
  if (!(await repo.getLineGroupId(db, householdId))) return

  const settings = await repo.getHouseholdSettings(db, householdId)
  const enabledTypes = getEnabledDaytimeReminderTypes(settings)
  if (enabledTypes.length === 0) {
    safeLog({ type: "daytime_checkin_skipped_disabled", detail: String(householdId) })
    return
  }

  // 以物件容器承接閉包內的發送結果，避免 TypeScript 將 let 變數的可空欄位錯誤窄化為 never。
  const state: {
    sent: {
      message: string
      detail: string
      reminderType: DaytimeReminderType
      tradition: WisdomTradition | null
      weather: SeasonalOpenerContext | null
    } | null
  } = { sent: null }

  const ran = await repo.runWithClaimedSlot(
    db,
    "daytime_checkin",
    householdId,
    slotKey,
    async () => {
      const reminderType = pickNextDaytimeReminderType(
        await repo.getLastDaytimeReminder(db, householdId),
        enabledTypes
      )
      if (!reminderType) return

      let detail: string = reminderType
      let tradition: WisdomTradition | null = null
      let weather: SeasonalOpenerContext | null = null
      let message: string

      if (reminderType === "duolingo") {
        weather = await loadSeasonalOpenerSafely(now)
        message = await generateDuolingoCheckIn(env, db, householdId, weather)
      } else if (reminderType === "wisdom") {
        tradition = pickNextWisdomTradition(
          await repo.getLastWisdomTradition(db, householdId),
          settings.enabledWisdomTraditions
        )
        if (!tradition) {
          safeLog({ type: "daytime_checkin_skipped_disabled", detail: String(householdId) })
          return
        }
        // 經文陪伴刻意不混入天氣開場，保留固定經文引用格式與既有字數預算。
        message =
          tradition === "quran"
            ? await generateQuranReply(env, db, pickRandomQuranVerse(), householdId)
            : tradition === "bible"
              ? await generateBibleReply(env, db, pickRandomBibleVerse(), householdId)
              : await generateSutraReply(env, db, pickRandomSutra(), householdId)
        detail = `wisdom:${tradition}`
      } else if (reminderType === "walk") {
        weather = await loadSeasonalOpenerSafely(now)
        message = await generateWalkCheckIn(env, db, householdId, weather)
      } else {
        weather = await loadSeasonalOpenerSafely(now)
        message = await generateMealCheckIn(env, db, hour, householdId, weather)
      }

      const results = await pushToMom(env, db, message, true, undefined, householdId)
      if (!results.some(Boolean)) {
        // 推送失敗不可推進輪替游標或保留 slot，拋錯讓 runWithClaimedSlot 釋放 slot 並交由 Queue 重試。
        safeLog({ type: "daytime_checkin_push_failed", detail })
        throw new Error(`daytimeCheckIn push failed: ${detail}`)
      }
      state.sent = { message, detail, reminderType, tradition, weather }
    }
  )

  if (!ran || !state.sent) return
  const { message, detail, reminderType, tradition, weather } = state.sent

  // 已成功送到 LINE 後才寫入輪替游標與記憶；寫庫偶發失敗只記 log，不重送避免洗版。
  try {
    await repo.setLastDaytimeReminder(db, reminderType, householdId)
    if (tradition) await repo.setLastWisdomTradition(db, tradition, householdId)
    await repo.addChatTurn(db, "bot", message, householdId)
  } catch {
    safeLog({ type: "daytime_checkin_post_write_failed", detail })
  }

  if (reminderType === "walk" && env.VOICE_CALL_ROOM) {
    const weatherGreetingHint = weather?.promptContext
      ? `今天的台灣天氣與節氣氛圍（僅作為輕鬆溫暖的陪伴開場話題，不可用來催促或提醒做事）：${weather.openerPrefix}`
      : ""
    // 大廳散步關心推播後順便喚醒客廳平板響鈴；未送達或異常時發送告警，但絕不影響已送出的 LINE 推播。
    try {
      const ringResult = await triggerHouseholdVoiceRing(env, householdId, {
        reason: "每日大廳散步與關心來電",
        greetingPrompt: `請以小花田的身分用溫暖親切的口語打招呼，提醒她不管天氣如何都可以穿好外套去樓下大廳走 10～15 分鐘再決定要不要出社區大門，並只問一個具體的是非題關心今天膝蓋或昨晚睡眠。${weatherGreetingHint}`
      })
      if (!ringResult) {
        safeLog({ type: "walk_voice_ring_failed", detail: String(householdId) })
        await sendOpsAlert(
          "大廳散步來電響鈴回應異常，未能喚醒客廳平板或 Android 手機",
          env,
          householdId
        )
      } else if (ringResult.delivered === 0) {
        safeLog({ type: "walk_voice_ring_undelivered", detail: String(householdId) })
        await sendOpsAlert(
          "大廳散步來電響鈴未送達（目前沒有在線待機的客廳平板或已註冊的 Android 手機）",
          env,
          householdId
        )
      }
    } catch {
      safeLog({ type: "walk_voice_ring_failed", detail: String(householdId) })
      await sendOpsAlert("大廳散步來電響鈴觸發失敗，請檢查語音通話房間狀態", env, householdId)
    }
  }
  safeLog({ type: "daytime_checkin_sent", detail })
}
