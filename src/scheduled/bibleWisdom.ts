// 檔案用途：排程發送聖經智慧安慰訊息至家庭群組。
// 所在層：src/scheduled；由 Queue consumer 觸發，透過 LINE 送達家庭群組。
// 主要關聯：src/domain/chat.ts (generateBibleReply, pickRandomBibleVerse)、src/domain/dailyFlow.ts (pushToMom)、src/db/repo.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { generateBibleReply, pickRandomBibleVerse } from "../domain/chat"
import { pushToMom } from "../domain/dailyFlow"
import { safeLog } from "../privacy/logGuard"

// 這個主動訊息只屬於已確認的家庭群組；沒有群組時不退回個人帳號，避免誤打擾媽媽。
export const sendBibleWisdom = async (
  env: Env,
  db: D1Database,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  if (await repo.isPaused(db, householdId)) return
  if (!(await repo.getLineGroupId(db, householdId))) return

  const reply = await generateBibleReply(env, db, pickRandomBibleVerse(), householdId)
  const results = await pushToMom(env, db, reply, true, undefined, householdId)
  if (!results.some(Boolean)) {
    safeLog({ type: "bible_wisdom_push_failed" })
    throw new Error("bibleWisdom push failed")
  }
  try {
    await repo.addChatTurn(db, "bot", reply, householdId)
  } catch {
    safeLog({ type: "bible_wisdom_post_write_failed" })
  }
  safeLog({ type: "bible_wisdom_sent" })
}
