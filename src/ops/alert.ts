// 檔案用途：集中發送 Worker 錯誤與照護流程告警。
// 所在層：src/ops；讓排程、webhook 與語音流程使用同一套告警入口。
// 主要關聯：src/line/client.ts、src/domain/memberDelivery.ts 與 src/privacy/logGuard.ts。

import type { Env } from "../config/env"
import { pushText as linePush } from "../line/client"
import { safeLog } from "../privacy/logGuard"
import * as repo from "../db/repo"
import { getCaregiverLineTargetIds } from "../domain/memberDelivery"

// 退回環境變數目標時優先私訊照護者，避免技術告警貼到長輩群組。
const getFallbackTargetIds = (env: Env): string[] =>
  env.SON_LINE_USER_ID ? [env.SON_LINE_USER_ID] : env.LINE_GROUP_ID ? [env.LINE_GROUP_ID] : []

// Fail loudly（鐵律 4）：告警一律優先私訊該家庭照護者；
// 失敗本身也要被記錄，不能悄悄吞掉。
export const sendOpsAlert = async (
  summary: string,
  env: Env,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  const text = `⚠️ 小花田告警\n${summary}`
  let targetIds: string[] = []
  if (env.DB) {
    try {
      targetIds = await getCaregiverLineTargetIds(env.DB, env, householdId)
    } catch {
      // D1 故障本身就是最需要告警的情境，查目標失敗時立刻退回 env 目標，避免告警自己先炸掉。
      safeLog({ type: "ops_alert_target_lookup_failed" })
      targetIds = getFallbackTargetIds(env)
    }
  } else {
    targetIds = getFallbackTargetIds(env)
  }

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
