import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { pushToMom } from "../domain/dailyFlow"
import { safeLog } from "../privacy/logGuard"
import { todayDateStr } from "../domain/time"

// VIP 單次提醒只由 household queue 觸發；一般家庭不會建立任務，避免舊全域開關誤吵所有人。
export const remindVipIfUnanswered = async (
  env: Env,
  db: D1Database,
  householdId: number
): Promise<void> => {
  if (await repo.isPaused(db, householdId)) return

  const session = await repo.getSessionByDate(db, todayDateStr(), householdId)
  if (!session) return // 今天沒出題，沒什麼好提醒的
  if (session.state !== "ASKED") return // 已經回答或婉拒了
  if (session.reminded_at) return // 已經提醒過一次

  const prompt = await repo.getPromptById(db, session.prompt_id)
  if (!prompt) return

  await repo.markReminded(db, session.id)
  await pushToMom(
    env,
    db,
    `提醒一下：今天的題目還在等妳喔\n「${prompt.text_zh}」`,
    true,
    undefined,
    householdId
  )
  safeLog({ type: "remind_sent" })
}
