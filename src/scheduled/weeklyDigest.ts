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

// 只呈現參與率，不做任何「認知表現」推論（PLAN.md §2.2 f）。
export const sendWeeklyDigest = async (
  env: Env,
  db: D1Database,
  householdId = repo.DEFAULT_HOUSEHOLD_ID,
  slotKey?: string
): Promise<void> => {
  if (slotKey) {
    const claimed = await repo.tryClaimSlot(db, "weekly_digest", slotKey, householdId)
    if (!claimed) {
      safeLog({ type: "weekly_digest_skipped_duplicate_slot", detail: slotKey })
      return
    }
  }

  try {
    const stats = await repo.getParticipationStats(db, daysAgoDateStr(7), householdId)
    const text = formatWeeklyDigestMessage(stats)
    const targetIds = await getCaregiverLineTargetIds(db, env, householdId)

    // 暫停 Telegram 主動通知，週摘要先送到 LINE 群組讓家人共同確認。
    const results = await Promise.all(
      targetIds.map((targetId) => linePush(targetId, text, env.LINE_CHANNEL_ACCESS_TOKEN))
    )
    if (targetIds.length > 0 && results.every((ok) => !ok)) {
      safeLog({ type: "weekly_digest_push_failed" })
      throw new Error("weeklyDigest push failed")
    }
  } catch (error) {
    if (slotKey) {
      await repo.releaseClaimedSlot(db, "weekly_digest", slotKey, householdId)
    }
    throw error
  }

  safeLog({ type: "weekly_digest_sent" })
}
