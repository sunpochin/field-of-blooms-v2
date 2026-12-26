// 檔案用途：產生並發送每週照護參與摘要。
// 所在層：src/scheduled；由 Queue consumer 觸發，資料來自 D1。
// 主要關聯：src/domain/participationSummary.ts、src/domain/memberDelivery.ts 與 src/line/client.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { pushText as linePush } from "../line/client"
import { safeLog } from "../privacy/logGuard"
import { daysAgoDateStr } from "../domain/time"
import { formatWeeklyDigestMessage } from "../domain/participationSummary"
import { getCaregiverLineTargetIds } from "../domain/memberDelivery"

// 只呈現參與率，不做任何「認知表現」推論。
export const sendWeeklyDigest = async (
  env: Env,
  db: D1Database,
  householdId = repo.DEFAULT_HOUSEHOLD_ID,
  slotKey?: string
): Promise<void> => {
  const ran = await repo.runWithClaimedSlot(db, "weekly_digest", householdId, slotKey, async () => {
    const stats = await repo.getParticipationStats(db, daysAgoDateStr(7), householdId)
    const text = formatWeeklyDigestMessage(stats)
    const targetIds = await getCaregiverLineTargetIds(db, env, householdId)
    const results = await Promise.all(
      targetIds.map((id) => linePush(id, text, env.LINE_CHANNEL_ACCESS_TOKEN))
    )
    if (targetIds.length > 0 && results.every((ok) => !ok)) {
      safeLog({ type: "weekly_digest_push_failed" })
      throw new Error("weeklyDigest push failed")
    }
  })
  if (ran) safeLog({ type: "weekly_digest_sent" })
}
