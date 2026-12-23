import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { sendOpsAlert } from "../ops/alert"
import { safeLog } from "../privacy/logGuard"
import { todayDateStr } from "../domain/time"

// Fail loudly（鐵律 4）：出題 cron 若沒發成功，這裡是唯一的防線，
// 絕不能讓「媽媽今天沒收到題目」變成沒人知道的 silent failure。
export const selfCheck = async (
  env: Env,
  db: D1Database,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  if (await repo.isPaused(db, householdId)) {
    safeLog({ type: "self_check_skipped_paused" })
    return
  }

  const session = await repo.getSessionByDate(db, todayDateStr(), householdId)
  if (!session) {
    await sendOpsAlert(
      "10 分鐘過去了，今天完全沒有出題紀錄，出題 cron 可能沒有觸發",
      env,
      householdId
    )
    return
  }

  safeLog({ type: "self_check_ok" })
}
