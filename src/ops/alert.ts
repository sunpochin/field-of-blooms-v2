// 檔案用途：集中發送 Worker 錯誤與照護流程告警。
// 所在層：src/ops；讓排程、webhook 與語音流程使用同一套告警入口。
// 主要關聯：src/line/client.ts、src/domain/memberDelivery.ts 與 src/privacy/logGuard.ts。

import type { Env } from "../config/env"
import { pushText as linePush } from "../line/client"
import { safeLog } from "../privacy/logGuard"
import * as repo from "../db/repo"
import { getCaregiverLineTargetIds } from "../domain/memberDelivery"

// Fail loudly（鐵律 4）：告警一律推給該家庭照護者 LINE 群組；
// 失敗本身也要被記錄，不能悄悄吞掉。
export const sendOpsAlert = async (
  summary: string,
  env: Env,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  const text = `⚠️ 小乖告警\n${summary}`
  const targetIds = env.DB
    ? await getCaregiverLineTargetIds(env.DB, env, householdId)
    : env.LINE_GROUP_ID
      ? [env.LINE_GROUP_ID]
      : env.SON_LINE_USER_ID
        ? [env.SON_LINE_USER_ID]
        : []

  // 暫停 Telegram 主動通知期間，告警不能跟著消失，改送 LINE 群組。
  for (const targetId of targetIds) {
    try {
      const sent = await linePush(targetId, text, env.LINE_CHANNEL_ACCESS_TOKEN)
      safeLog({ type: "ops_alert_line_sent", status: sent ? 200 : 500 })
    } catch {
      safeLog({ type: "ops_alert_line_failed" })
    }
  }
}
