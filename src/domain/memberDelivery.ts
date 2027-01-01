// 檔案用途：解析長輩與照護者在各通道的通知目標。
// 所在層：src/domain；把多租戶 members 資料與舊環境變數 fallback 集中轉接。
// 主要關聯：src/domain/dailyFlow.ts、src/scheduled/weeklyDigest.ts、src/ops/alert.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"

export interface ElderDeliveryTarget {
  lineTargetId: string | null
}

export const getElderDeliveryTarget = async (
  db: D1Database,
  env: Env,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<ElderDeliveryTarget> => {
  const [elder] = await repo.listMembersByRole(db, householdId, "elder")
  const lineGroupId = await repo.getLineGroupId(db, householdId)
  // 非預設家庭絕不退回全域 env.*，避免把 B 家的長輩訊息誤送到 A 家的群組或帳號。
  const legacyGroupId = householdId === repo.DEFAULT_HOUSEHOLD_ID ? env.LINE_GROUP_ID : undefined
  const legacyMomId = householdId === repo.DEFAULT_HOUSEHOLD_ID ? env.MOM_LINE_USER_ID : undefined
  // 先用 webhook 記住的家庭群組，才不會把多家庭通知誤送到共用的舊環境變數目標。
  return {
    lineTargetId: lineGroupId ?? legacyGroupId ?? elder?.line_user_id ?? legacyMomId ?? null
  }
}

export interface CaregiverLineTargets {
  targetIds: string[]
  isGroupFallback: boolean
}

export const getCaregiverLineTargets = async (
  db: D1Database,
  env: Env,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<CaregiverLineTargets> => {
  // 告警、週摘要與長輩語音備份屬於照護者私密通知，必須優先私訊照護者，避免貼進長輩所在的家庭群組。
  const ids = (await repo.listMembersByRole(db, householdId, "caregiver"))
    .map((member) => member.line_user_id)
    .filter((id): id is string => Boolean(id))
  if (ids.length > 0) return { targetIds: ids, isGroupFallback: false }

  if (householdId === repo.DEFAULT_HOUSEHOLD_ID && env.SON_LINE_USER_ID) {
    return { targetIds: [env.SON_LINE_USER_ID], isGroupFallback: false }
  }

  // 只有在完全找不到任何照護者私聊目標時，才退回家庭群組作為最後保底。
  const lineGroupId = await repo.getLineGroupId(db, householdId)
  if (lineGroupId) return { targetIds: [lineGroupId], isGroupFallback: true }
  if (householdId === repo.DEFAULT_HOUSEHOLD_ID && env.LINE_GROUP_ID) {
    return { targetIds: [env.LINE_GROUP_ID], isGroupFallback: true }
  }
  return { targetIds: [], isGroupFallback: false }
}

export const getCaregiverLineTargetIds = async (
  db: D1Database,
  env: Env,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<string[]> => (await getCaregiverLineTargets(db, env, householdId)).targetIds
