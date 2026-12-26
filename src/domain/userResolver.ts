// 檔案用途：解析 LINE 傳入訊息的家庭歸屬、角色與管理員權限。
// 所在層：src/domain；提供 LINE webhook 分流前查詢 D1 members 與預設家庭 fallback。
// 主要關聯：src/routes/webhookLine.ts、src/db/repo.ts 與 src/config/env.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"

export type IdentityChannel = "line"
export type ResolvedRole = "elder" | "caregiver" | "family"

export interface ResolvedIdentity {
  householdId: number
  role: ResolvedRole
  label: string
  canAdmin: boolean
  source: "db" | "env"
}

const parseIdList = (value?: string): string[] =>
  (value ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)

export const resolveIdentity = async (
  env: Env,
  db: D1Database,
  channel: IdentityChannel,
  senderId: string
): Promise<ResolvedIdentity | null> => {
  const member = await repo.findMemberByChannel(db, channel, senderId)
  if (member) {
    return {
      householdId: member.household_id,
      role: member.role,
      label: member.label,
      canAdmin: member.can_admin === 1,
      source: "db"
    }
  }

  // fallback 只服務預設家庭：讓 migration 前後都能收訊，但不把新家庭藏在 secrets 裡。
  if ([env.MOM_LINE_USER_ID, ...parseIdList(env.MOM_LINE_USER_IDS)].includes(senderId)) {
    return fallback("elder", "媽媽", false)
  }
  if (senderId === env.SON_LINE_USER_ID) {
    return fallback("caregiver", "兒子", true)
  }

  const familyIds = parseIdList(env.FAMILY_LINE_USER_IDS)
  return familyIds.includes(senderId) ? fallback("family", "家人", false) : null
}

const fallback = (role: ResolvedRole, label: string, canAdmin: boolean): ResolvedIdentity => ({
  householdId: repo.DEFAULT_HOUSEHOLD_ID,
  role,
  label,
  canAdmin,
  source: "env"
})
