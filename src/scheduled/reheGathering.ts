// 檔案用途：週三、週四早上 8:30 排程發送「社區據點參加聚會」提醒至家庭群組。
// 所在層：src/scheduled；由 Queue consumer 觸發，透過 LINE 送達家庭群組。
// 主要關聯：src/domain/chat.ts (generateReheGatheringReminder)、src/domain/dailyFlow.ts (pushToMom)、src/db/repo.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { generateReheGatheringReminder } from "../domain/chat"
import { pushToMom } from "../domain/dailyFlow"
import { currentWeekdayTaipei } from "../domain/time"
import { safeLog } from "../privacy/logGuard"

// 主動推送只針對已由 webhook 記錄綁定的家庭群組發送；
// 若群組尚未記錄或家庭被暫停，則靜默跳過，絕不退回個人私聊。
export const sendReheGatheringReminder = async (
  env: Env,
  db: D1Database,
  householdId = repo.DEFAULT_HOUSEHOLD_ID,
  weekday = currentWeekdayTaipei(),
  slotKey?: string
): Promise<void> => {
  if (await repo.isPaused(db, householdId)) return
  if (!(await repo.getLineGroupId(db, householdId))) return

  if (slotKey && (await repo.getLastSentSlot(db, "rehe_gathering", householdId)) === slotKey) {
    safeLog({ type: "rehe_gathering_skipped_duplicate_slot", detail: slotKey })
    return
  }

  const weekdayLabel: "週三" | "週四" = weekday === 4 ? "週四" : "週三"
  const message = await generateReheGatheringReminder(env, db, weekdayLabel, householdId)
  // 第四個參數為 true，保留訊息下方的經文與聊天快速回覆按鈕。
  const results = await pushToMom(env, db, message, true, undefined, householdId)
  if (!results.some(Boolean)) {
    safeLog({ type: "rehe_gathering_push_failed", detail: weekdayLabel })
    throw new Error(`reheGathering push failed: ${weekdayLabel}`)
  }

  try {
    if (slotKey) {
      await repo.setLastSentSlot(db, "rehe_gathering", slotKey, householdId)
    }
    await repo.addChatTurn(db, "bot", message, householdId)
  } catch {
    safeLog({ type: "rehe_gathering_post_write_failed", detail: weekdayLabel })
  }

  safeLog({ type: "rehe_gathering_sent", detail: weekdayLabel })
}
