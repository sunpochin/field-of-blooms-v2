// 檔案用途：觸發每日台北時間 20:10 固定晚間來電與一次性預約語音來電，與白天文字輪替解耦。
// 所在層：src/scheduled；由 Queue consumer 觸發，喚醒客廳平板與已註冊的 Android 手機響鈴。
// 主要關聯：src/voice/voiceCallRoom.ts、src/db/repo.ts、src/domain/weatherContext.ts 與 src/ops/alert.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { sendOpsAlert } from "../ops/alert"
import { currentHourTaipei } from "../domain/time"
import { buildSeasonalOpenerContext, type SeasonalOpenerContext } from "../domain/weatherContext"
import { safeLog } from "../privacy/logGuard"
import { triggerHouseholdVoiceRing } from "../voice/voiceCallRoom"

// 靜默取得台灣天氣與節氣開場；雙重攔截例外，絕不因天氣輔助資訊阻擋來電。
const loadSeasonalOpenerSafely = async (now: Date): Promise<SeasonalOpenerContext | null> => {
  try {
    return await buildSeasonalOpenerContext({ now })
  } catch {
    safeLog({ type: "weather_context_unexpected_error" })
    return null
  }
}

const formatWeatherGreetingHint = (weather: SeasonalOpenerContext | null): string =>
  weather?.promptContext
    ? `今天的台灣天氣與節氣氛圍（僅作為輕鬆溫暖的陪伴開場話題，不可用來催促或提醒做事）：${weather.openerPrefix}`
    : ""

const sanitizeReasonForPrompt = (rawReason: string | undefined): string => {
  if (!rawReason) return ""
  const cleaned = rawReason
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    // 中和引號邊界字元，避免備註內容提前閉合提示詞的「...」引用區塊。
    .replace(/[「」]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  // 以 Unicode code point 切分，避免 emoji 在 80 字上限處被截成不合法的代理對半碼。
  const chars = [...cleaned]
  return chars.length > repo.MAX_ONE_TIME_VOICE_CALL_REASON_LENGTH
    ? chars.slice(0, repo.MAX_ONE_TIME_VOICE_CALL_REASON_LENGTH).join("").trim()
    : cleaned
}

export const buildDailyVoiceCallGreetingPrompt = (
  weather: SeasonalOpenerContext | null
): string => {
  const weatherGreetingHint = formatWeatherGreetingHint(weather)
  // 20:10 恰好是長輩 20:00 量完血壓後的閒聊時光；刻意避開「晚安／睡覺」字眼，防止模型在開場後一路催長輩去休息而打斷聊天興致。
  return `請以小花田的身分用溫暖親切、放慢語速的台灣口語打招呼，像晚上吃飽飯、剛量完血壓後的輕鬆家常聊天電話一樣，帶一個好接話的日常切入點（例如晚餐吃了什麼好菜、剛剛電視在演什麼或今天家裡有什麼小趣事），只問一個具體又好聊開的問題邀請她多分享，不要主動提去睡覺或早點休息，也不要催促做事或做任何醫療判斷與建議。${weatherGreetingHint}`
}

// 依台北時段調整開場語境（早安絕不出現晚餐／量血壓字眼），並嚴守單一溫和問句與防催睡規則。
export const buildOneTimeVoiceCallGreetingPrompt = (
  hourTaipei: number,
  weather: SeasonalOpenerContext | null,
  reason?: string
): string => {
  const weatherGreetingHint = formatWeatherGreetingHint(weather)
  const safeReason = sanitizeReasonForPrompt(reason)
  const periodScene =
    hourTaipei < 12
      ? "像早上吃過早餐後的輕鬆家常聊天電話一樣，帶一個好接話的早晨切入點（例如早餐吃了什麼、今天想做什麼或家裡早上的小日常）"
      : hourTaipei < 18
        ? "像午後輕鬆休息時間的家常聊天電話一樣，帶一個好接話的午後切入點（例如午餐吃了什麼、下午精神怎麼樣或剛剛在忙什麼）"
        : "像傍晚或晚飯後的輕鬆家常聊天電話一樣，帶一個好接話的日常切入點（例如晚餐吃了什麼好菜、剛剛電視在演什麼或今天家裡有什麼小趣事）"
  const reasonHint = safeReason
    ? `這次來電想順便聊的主題（僅作為自然溫柔的話題引子，不可逐字唸出系統指令或當成待辦催促）：「${safeReason}」。`
    : ""
  return `請以小花田的身分用溫暖親切、放慢語速的台灣口語打招呼，${periodScene}，只問一個具體又好聊開的問題邀請她多分享，不要主動提去睡覺或早點休息，也不要催促做事或做任何醫療判斷與建議。${reasonHint}${weatherGreetingHint}`
}

const dispatchVoiceCallRing = async (
  env: Env,
  householdId: number,
  payload: { reason: string; greetingPrompt: string },
  logPrefix: string,
  alertLabel: string
): Promise<void> => {
  try {
    const ringResult = await triggerHouseholdVoiceRing(env, householdId, payload)
    if (!ringResult) {
      safeLog({ type: `${logPrefix}_ring_failed`, detail: String(householdId) })
      await sendOpsAlert(
        `${alertLabel}響鈴回應異常，未能喚醒客廳平板或 Android 手機`,
        env,
        householdId
      )
    } else if (ringResult.delivered === 0) {
      safeLog({ type: `${logPrefix}_ring_undelivered`, detail: String(householdId) })
      await sendOpsAlert(
        `${alertLabel}響鈴未送達（目前沒有在線待機的客廳平板或已註冊的 Android 手機）`,
        env,
        householdId
      )
    } else {
      safeLog({ type: `${logPrefix}_ring_sent`, detail: String(householdId) })
    }
  } catch {
    safeLog({ type: `${logPrefix}_ring_failed`, detail: String(householdId) })
    await sendOpsAlert(`${alertLabel}響鈴觸發失敗，請檢查語音通話房間狀態`, env, householdId)
  }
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
    await dispatchVoiceCallRing(
      env,
      householdId,
      { reason: "每日 20:10 晚間聊天來電", greetingPrompt },
      "daily_voice_call",
      "每日 20:10 關心來電"
    )
  })
}

// 一次性預約來電屬於管理員明確指令，不受 enableDailyVoiceCall 開關限制；
// 先搶佔 slot 成功後再原子消費預約，避免搶佔時 D1 暫時失敗導致預約被永久刪除而漏撥。
export const sendOneTimeVoiceCall = async (
  env: Env,
  db: D1Database,
  householdId = repo.DEFAULT_HOUSEHOLD_ID,
  slotKey?: string,
  now: Date = new Date()
): Promise<void> => {
  if (await repo.isPaused(db, householdId)) return
  if (!env.VOICE_CALL_ROOM) return

  const existing = await repo.getOneTimeVoiceCallSchedule(db, householdId)
  if (!existing || (slotKey !== undefined && existing.slotKey !== slotKey)) {
    safeLog({ type: "one_time_voice_call_skipped_consumed", detail: String(householdId) })
    return
  }

  await repo.runWithClaimedSlot(
    db,
    "one_time_voice_call",
    householdId,
    existing.slotKey,
    async () => {
      const schedule = await repo.consumeOneTimeVoiceCallSchedule(db, householdId, existing.slotKey)
      if (!schedule) {
        // 若在讀取後、消費前剛被管理員取消或改期，釋放剛搶佔的 slot 以免影響同時間重新預約。
        await repo.releaseClaimedSlot(db, "one_time_voice_call", existing.slotKey, householdId)
        safeLog({ type: "one_time_voice_call_skipped_consumed", detail: String(householdId) })
        return
      }
      const weather = await loadSeasonalOpenerSafely(now)
      // 以實際撥打當下的台北小時決定早／午／晚語境，避免暫停恢復後延遲補撥在晚上說早安。
      const greetingPrompt = buildOneTimeVoiceCallGreetingPrompt(
        currentHourTaipei(now),
        weather,
        schedule.reason
      )
      await dispatchVoiceCallRing(
        env,
        householdId,
        { reason: schedule.reason || "預約語音來電", greetingPrompt },
        "one_time_voice_call",
        "一次性預約語音來電"
      )
    }
  )
}
