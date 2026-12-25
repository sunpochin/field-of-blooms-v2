// 檔案用途：排程發送古蘭經安慰與解讀訊息至家庭群組。
// 所在層：src/scheduled；由 Queue consumer 觸發，透過 LINE 送達家庭群組。
// 主要關聯：src/domain/chat.ts (generateQuranReply, pickRandomQuranVerse)、src/domain/dailyFlow.ts (pushToMom)、src/db/repo.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { generateQuranReply, pickRandomQuranVerse } from "../domain/chat"
import { pushToMom } from "../domain/dailyFlow"
import { safeLog } from "../privacy/logGuard"

// 主動推送只針對已由 webhook 記錄綁定的家庭群組發送；
// 若群組尚未記錄或家庭被暫停，則靜默跳過，絕不退回個人私聊，避免在未預期時打擾媽媽。
export const sendQuranWisdom = async (
  env: Env,
  db: D1Database,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  if (await repo.isPaused(db, householdId)) return
  if (!(await repo.getLineGroupId(db, householdId))) return

  // 經文由預先審核的固定經文庫抽取，避免模型自由發揮導致不適當的責備或法律教義語境
  const reply = await generateQuranReply(env, db, pickRandomQuranVerse(), householdId)
  const results = await pushToMom(env, db, reply, true, undefined, householdId)
  if (!results.some(Boolean)) {
    safeLog({ type: "quran_wisdom_push_failed" })
    throw new Error("quranWisdom push failed")
  }
  try {
    await repo.addChatTurn(db, "bot", reply, householdId)
  } catch {
    safeLog({ type: "quran_wisdom_post_write_failed" })
  }
  safeLog({ type: "quran_wisdom_sent" })
}
