// 檔案用途：於設定的週間早上 8:30 排程發送「社區據點參加聚會」提醒至家庭群組。
// 所在層：src/scheduled；由 Queue consumer 觸發，透過 LINE 送達家庭群組。
// 主要關聯：src/domain/chat.ts (generateReheGatheringReminder)、src/domain/dailyFlow.ts (pushToMom)、src/db/repo.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { generateReheGatheringReminder } from "../domain/chat"
import { pushToMom } from "../domain/dailyFlow"
import { currentWeekdayTaipei, weekdayLabelTaipei } from "../domain/time"
import { safeLog } from "../privacy/logGuard"

// 主動推送只針對已由 webhook 記錄綁定的家庭群組發送；
// 若群組尚未記錄、家庭被暫停或該戶已停用據點聚會提醒，則靜默跳過，絕不退回個人私聊。
export const sendReheGatheringReminder = async (
  env: Env,
  db: D1Database,
  householdId = repo.DEFAULT_HOUSEHOLD_ID,
  weekday = currentWeekdayTaipei(),
  slotKey?: string
): Promise<void> => {
  if (await repo.isPaused(db, householdId)) return
  if (!(await repo.getLineGroupId(db, householdId))) return

  const settings = await repo.getHouseholdSettings(db, householdId)
  if (!settings.enableGatheringReminder) {
    safeLog({ type: "rehe_gathering_skipped_disabled", detail: String(householdId) })
    return
  }

  if (slotKey) {
    const claimed = await repo.tryClaimSlot(db, "rehe_gathering", slotKey, householdId)
    if (!claimed) {
      safeLog({ type: "rehe_gathering_skipped_duplicate_slot", detail: slotKey })
      return
    }
  }

  const weekdayLabel = weekdayLabelTaipei(weekday)
  let message: string
  try {
    message = await generateReheGatheringReminder(env, db, weekdayLabel, householdId)
    // 第四個參數為 true，保留訊息下方的經文與聊天快速回覆按鈕。
    const results = await pushToMom(env, db, message, true, undefined, householdId)
    if (!results.some(Boolean)) {
      safeLog({ type: "rehe_gathering_push_failed", detail: weekdayLabel })
      throw new Error(`reheGathering push failed: ${weekdayLabel}`)
    }
  } catch (error) {
    if (slotKey) {
      await repo.releaseClaimedSlot(db, "rehe_gathering", slotKey, householdId)
    }
    throw error
  }

  try {
    await repo.addChatTurn(db, "bot", message, householdId)
  } catch {
    safeLog({ type: "rehe_gathering_post_write_failed", detail: weekdayLabel })
  }

  safeLog({ type: "rehe_gathering_sent", detail: weekdayLabel })
}
