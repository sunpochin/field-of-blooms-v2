// 檔案用途：解析長輩與照護者在各通道的通知目標。
// 所在層：src/domain；把多租戶 members 資料與舊環境變數 fallback 集中轉接。
// 主要關聯：src/domain/dailyFlow.ts、src/scheduled/weeklyDigest.ts、src/ops/alert.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"

export interface ElderDeliveryTarget {
  lineTargetId: string | null
}

export const isTelegramNotificationsEnabled = (env: Env): boolean =>
  env.TELEGRAM_NOTIFICATIONS_ENABLED !== "false"

export const getElderDeliveryTarget = async (
  db: D1Database,
  env: Env,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<ElderDeliveryTarget> => {
  const [elder] = await repo.listMembersByRole(db, householdId, "elder")
  const lineGroupId = await repo.getLineGroupId(db, householdId)
  // 先用 webhook 記住的家庭群組，才不會把多家庭通知誤送到共用的舊環境變數目標。
  return {
    // 舊單戶部署仍可用 LINE_GROUP_ID；多租戶只要有資料庫群組就會優先使用正確家庭目標。
    lineTargetId: lineGroupId ?? env.LINE_GROUP_ID ?? elder?.line_user_id ?? env.MOM_LINE_USER_ID
  }
}

export const getCaregiverLineTargetIds = async (
  db: D1Database,
  env: Env,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<string[]> => {
  const lineGroupId = await repo.getLineGroupId(db, householdId)
  // 先讀家庭自己的群組；環境變數只保留給尚未有 D1 群組紀錄的舊單戶部署。
  if (lineGroupId) return [lineGroupId]
  if (env.LINE_GROUP_ID) return [env.LINE_GROUP_ID]

  const ids = (await repo.listMembersByRole(db, householdId, "caregiver"))
    .map((member) => member.line_user_id)
    .filter((id): id is string => Boolean(id))

  // 群組未記錄時才退回照護者 LINE，避免 Telegram 暫停後通知整段消失。
  return ids.length > 0 ? ids : env.SON_LINE_USER_ID ? [env.SON_LINE_USER_ID] : []
}
