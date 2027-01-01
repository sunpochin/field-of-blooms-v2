// 檔案用途：每日台北時間 20:10 固定觸發家庭語音通話響鈴，與白天文字輪替解耦以免時間漂移或撞到洗澡／吃飯／量血壓。
// 所在層：src/scheduled；由 Queue consumer 觸發，喚醒客廳平板與已註冊的 Android 手機響鈴。
// 主要關聯：src/voice/voiceCallRoom.ts、src/db/repo.ts、src/domain/weatherContext.ts 與 src/ops/alert.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { sendOpsAlert } from "../ops/alert"
import { buildSeasonalOpenerContext, type SeasonalOpenerContext } from "../domain/weatherContext"
import { safeLog } from "../privacy/logGuard"
import { triggerHouseholdVoiceRing } from "../voice/voiceCallRoom"

// 靜默取得台灣天氣與節氣開場；雙重攔截例外，絕不因天氣輔助資訊阻擋固定來電。
const loadSeasonalOpenerSafely = async (now: Date): Promise<SeasonalOpenerContext | null> => {
  try {
    return await buildSeasonalOpenerContext({ now })
  } catch {
    safeLog({ type: "weather_context_unexpected_error" })
    return null
  }
}

export const buildDailyVoiceCallGreetingPrompt = (
  weather: SeasonalOpenerContext | null
): string => {
  const weatherGreetingHint = weather?.promptContext
    ? `今天的台灣天氣與節氣氛圍（僅作為輕鬆溫暖的陪伴開場話題，不可用來催促或提醒做事）：${weather.openerPrefix}`
    : ""
  // 20:10 恰好是長輩 20:00 量完血壓後的閒聊時光；刻意避開「晚安／睡覺」字眼，防止模型在開場後一路催長輩去休息而打斷聊天興致。
  return `請以小花田的身分用溫暖親切、放慢語速的台灣口語打招呼，像晚上吃飽飯、剛量完血壓後的輕鬆家常聊天電話一樣，帶一個好接話的日常切入點（例如晚餐吃了什麼好菜、剛剛電視在演什麼或今天家裡有什麼小趣事），只問一個具體又好聊開的問題邀請她多分享，不要主動提去睡覺或早點休息，也不要催促做事或做任何醫療判斷與建議。${weatherGreetingHint}`
}

// 固定時段來電採獨立 slot 去重且 fail-loudly 告警（響鈴失敗不重拋，避免 Queue 重試造成連環響鈴擾民）。
export const sendDailyVoiceCall = async (
  env: Env,
  db: D1Database,
  householdId = repo.DEFAULT_HOUSEHOLD_ID,
  slotKey?: string,
  now: Date = new Date()
): Promise<void> => {
  if (await repo.isPaused(db, householdId)) return
  if (!env.VOICE_CALL_ROOM) return

  const settings = await repo.getHouseholdSettings(db, householdId)
  if (!settings.enableDailyVoiceCall) {
    safeLog({ type: "daily_voice_call_skipped_disabled", detail: String(householdId) })
    return
  }

  await repo.runWithClaimedSlot(db, "daily_voice_call", householdId, slotKey, async () => {
    const weather = await loadSeasonalOpenerSafely(now)
    const greetingPrompt = buildDailyVoiceCallGreetingPrompt(weather)

    try {
      const ringResult = await triggerHouseholdVoiceRing(env, householdId, {
        reason: "每日 20:10 晚間聊天來電",
        greetingPrompt
      })
      if (!ringResult) {
        safeLog({ type: "daily_voice_call_ring_failed", detail: String(householdId) })
        await sendOpsAlert(
          "每日 20:10 關心來電響鈴回應異常，未能喚醒客廳平板或 Android 手機",
          env,
          householdId
        )
      } else if (ringResult.delivered === 0) {
        safeLog({ type: "daily_voice_call_ring_undelivered", detail: String(householdId) })
        await sendOpsAlert(
          "每日 20:10 關心來電響鈴未送達（目前沒有在線待機的客廳平板或已註冊的 Android 手機）",
          env,
          householdId
        )
      } else {
        safeLog({ type: "daily_voice_call_ring_sent", detail: String(householdId) })
      }
    } catch {
      safeLog({ type: "daily_voice_call_ring_failed", detail: String(householdId) })
      await sendOpsAlert(
        "每日 20:10 關心來電響鈴觸發失敗，請檢查語音通話房間狀態",
        env,
        householdId
      )
    }
  })
}
