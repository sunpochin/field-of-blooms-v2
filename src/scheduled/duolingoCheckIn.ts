// 檔案用途：排程發送 Duolingo 學英文進度關心訊息至家庭群組。
// 所在層：src/scheduled；由 Queue consumer 觸發，透過 LINE 送達家庭群組。
// 主要關聯：src/domain/chat.ts (generateDuolingoCheckIn)、src/domain/dailyFlow.ts (pushToMom)、src/db/repo.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { generateDuolingoCheckIn } from "../domain/chat"
import { pushToMom } from "../domain/dailyFlow"
import { safeLog } from "../privacy/logGuard"

// 主動推送只針對已由 webhook 記錄綁定的家庭群組發送；
// 若群組尚未記錄或家庭被暫停，則靜默跳過，絕不退回個人私聊，避免在未預期時打擾長輩。
export const sendDuolingoCheckIn = async (
  env: Env,
  db: D1Database,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  if (await repo.isPaused(db, householdId)) return
  if (!(await repo.getLineGroupId(db, householdId))) return

  const message = await generateDuolingoCheckIn(env, db, householdId)
  // 第四個參數為 true，保留訊息下方的經文與聊天快速回覆按鈕，讓媽媽隨時可點選聽經。
  const results = await pushToMom(env, db, message, true, undefined, householdId)
  if (!results.some(Boolean)) {
    safeLog({ type: "duolingo_checkin_push_failed" })
    throw new Error("duolingoCheckIn push failed")
  }
  try {
    await repo.addChatTurn(db, "bot", message, householdId)
  } catch {
    safeLog({ type: "duolingo_checkin_post_write_failed" })
  }
  safeLog({ type: "duolingo_checkin_sent" })
}
