// 檔案用途：於設定的週間早上 8:30 排程發送「社區據點參加聚會」提醒至家庭群組。
// 所在層：src/scheduled；由 Queue consumer 觸發，透過 LINE 送達家庭群組。
// 主要關聯：src/domain/chat.ts (generateReheGatheringReminder)、src/domain/dailyFlow.ts (pushToMom)、src/db/repo.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { generateReheGatheringReminder } from "../domain/chat"
import { pushToMom } from "../domain/dailyFlow"
import { currentWeekdayTaipei, weekdayLabelTaipei } from "../domain/time"
import { safeLog } from "../privacy/logGuard"

// 主動推送只針對已綁定的家庭群組發送；未綁定、暫停或該戶停用聚會提醒時靜默跳過。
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

  const weekdayLabel = weekdayLabelTaipei(weekday)
  let sentMessage = ""
  const ran = await repo.runWithClaimedSlot(
    db,
    "rehe_gathering",
    householdId,
    slotKey,
    async () => {
      sentMessage = await generateReheGatheringReminder(env, db, weekdayLabel, householdId)
      const results = await pushToMom(env, db, sentMessage, true, undefined, householdId)
      if (!results.some(Boolean)) {
        safeLog({ type: "rehe_gathering_push_failed", detail: weekdayLabel })
        throw new Error(`reheGathering push failed: ${weekdayLabel}`)
      }
    }
  )
  if (!ran) return

  try {
    await repo.addChatTurn(db, "bot", sentMessage, householdId)
  } catch {
    safeLog({ type: "rehe_gathering_post_write_failed", detail: weekdayLabel })
  }
  safeLog({ type: "rehe_gathering_sent", detail: weekdayLabel })
}
