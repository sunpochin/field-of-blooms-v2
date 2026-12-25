// 檔案用途：集中封裝 Cloudflare D1 的讀取與寫入操作，並兼容舊單戶 config 與多租戶表結構。
// 所在層：src/db；為 domain、scheduled、routes 提供一致的資料存取介面。
// 主要關聯：migrations/、src/domain/dailyFlow.ts、src/domain/chat.ts 與 src/scheduled/。

import { daysAgoDateStr } from "../domain/time"
import { safeLog } from "../privacy/logGuard"

export type SessionState = "ASKED" | "ANSWERED" | "FOLLOWED_UP" | "DONE" | "DECLINED"
export type AnswerChannel = "line" | "telegram"
export type AnswerType = "voice" | "text" | "sticker" | "photo"

export interface PromptRow {
  id: number
  category: string
  text_zh: string
  follow_up_zh: string
  active: number
  last_sent_at: string | null
  image_url: string | null // 照片懷舊題：R2 公開網址，正本留在使用者的 iCloud
}

export interface SessionRow {
  id: number
  household_id: number
  date: string
  prompt_id: number
  state: SessionState
  answer_channel: AnswerChannel | null
  answer_type: AnswerType | null
  answer_duration_sec: number | null
  reminded_at: string | null
  created_at: string
}

export interface MemberRow {
  id: number
  household_id: number
  role: "elder" | "caregiver" | "family"
  label: string
  line_user_id: string | null
  telegram_chat_id: string | null
  can_admin: number
}

export const DEFAULT_HOUSEHOLD_ID = 1

const NO_REPEAT_DAYS = 45

export const getConfig = async (db: D1Database, key: string): Promise<string | null> => {
  const row = await db.prepare("SELECT value FROM config WHERE key = ?").bind(key).first<{
    value: string
  }>()
  return row?.value ?? null
}

export const setConfig = async (db: D1Database, key: string, value: string): Promise<void> => {
  await db
    .prepare(
      "INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?"
    )
    .bind(key, value, value)
    .run()
}

const lineGroupConfigKey = (householdId: number): string => `line_group_id:${householdId}`

export const getLineGroupId = async (
  db: D1Database,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<string | null> => getConfig(db, lineGroupConfigKey(householdId))

export const setLineGroupId = async (
  db: D1Database,
  groupId: string,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  // 群組 ID 只在 LINE webhook 出現過時保存，避免把 user ID 誤當成群組目的地。
  await setConfig(db, lineGroupConfigKey(householdId), groupId)
}

const lastDaytimeReminderConfigKey = (householdId: number): string =>
  `last_daytime_reminder:${householdId}`

export const getLastDaytimeReminder = async (
  db: D1Database,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<string | null> => getConfig(db, lastDaytimeReminderConfigKey(householdId))

export const setLastDaytimeReminder = async (
  db: D1Database,
  reminderType: string,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  await setConfig(db, lastDaytimeReminderConfigKey(householdId), reminderType)
}

const lastWisdomTraditionConfigKey = (householdId: number): string =>
  `last_wisdom_tradition:${householdId}`

export const getLastWisdomTradition = async (
  db: D1Database,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<string | null> => getConfig(db, lastWisdomTraditionConfigKey(householdId))

export const setLastWisdomTradition = async (
  db: D1Database,
  tradition: string,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  await setConfig(db, lastWisdomTraditionConfigKey(householdId), tradition)
}

const lastSentSlotConfigKey = (jobKey: string, householdId: number): string =>
  `last_sent_slot:${jobKey}:${householdId}`

// 沿用 config 表記錄最後成功送出的排程時段（slotKey），免建新表即可防止 at-least-once cron／Queue 重試重複推播。
export const getLastSentSlot = async (
  db: D1Database,
  jobKey: string,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<string | null> => getConfig(db, lastSentSlotConfigKey(jobKey, householdId))

export const setLastSentSlot = async (
  db: D1Database,
  jobKey: string,
  slotKey: string,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  await setConfig(db, lastSentSlotConfigKey(jobKey, householdId), slotKey)
}

// 用單一 SQLite UPSERT 原子搶佔排程 slot（只有原本值不同時才算搶佔成功），
// 防止同一個時段的兩個併發 Queue 任務同時通過檢查造成重複推播。
export const tryClaimSlot = async (
  db: D1Database,
  jobKey: string,
  slotKey: string,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<boolean> => {
  const key = lastSentSlotConfigKey(jobKey, householdId)
  const result = await db
    .prepare(
      `INSERT INTO config (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value
       WHERE config.value != excluded.value`
    )
    .bind(key, slotKey)
    .run()
  return (result.meta?.changes ?? 0) > 0
}

// 若推播前或推播過程中失敗，釋放剛剛搶佔的 slot 讓後續 Queue 重試能重新接手。
export const releaseClaimedSlot = async (
  db: D1Database,
  jobKey: string,
  slotKey: string,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  const key = lastSentSlotConfigKey(jobKey, householdId)
  try {
    await db.prepare("DELETE FROM config WHERE key = ? AND value = ?").bind(key, slotKey).run()
  } catch {
    // 釋放失敗只記錄日誌，不覆蓋原本的推送失敗例外。
    safeLog({ type: "slot_release_failed", detail: `${jobKey}:${slotKey}` })
  }
}

const isMissingHouseholdsTable = (error: unknown): boolean =>
  error instanceof Error && error.message.includes("no such table: households")

export const isPaused = async (
  db: D1Database,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<boolean> => {
  try {
    const row = await db
      .prepare("SELECT paused FROM households WHERE id = ?")
      .bind(householdId)
      .first<{ paused: number }>()
    if (row) return row.paused === 1
  } catch (error) {
    // 多租戶 migration 尚未套用的環境仍用舊 config，避免部署順序卡死。
    if (!isMissingHouseholdsTable(error)) throw error
  }
  return (await getConfig(db, "paused")) === "true"
}

export const getHouseholdFamilyFacts = async (
  db: D1Database,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<string | null> => {
  try {
    const row = await db
      .prepare("SELECT family_facts FROM households WHERE id = ?")
      .bind(householdId)
      .first<{ family_facts: string | null }>()
    if (row?.family_facts) return row.family_facts
  } catch (error) {
    if (!isMissingHouseholdsTable(error)) throw error
  }
  return getConfig(db, "family_facts")
}

export const getHouseholdChatDailyCap = async (
  db: D1Database,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<number | null> => {
  try {
    const row = await db
      .prepare("SELECT chat_daily_cap FROM households WHERE id = ?")
      .bind(householdId)
      .first<{ chat_daily_cap: number | null }>()
    if (typeof row?.chat_daily_cap === "number") return row.chat_daily_cap
  } catch (error) {
    if (!isMissingHouseholdsTable(error)) throw error
  }
  const raw = await getConfig(db, "chat_daily_cap")
  return raw === null ? null : Number(raw)
}

export const listMembersByRole = async (
  db: D1Database,
  householdId: number,
  role: MemberRow["role"]
): Promise<MemberRow[]> => {
  try {
    const result = await db
      .prepare(
        `SELECT * FROM members
         WHERE household_id = ? AND role = ?
         ORDER BY id`
      )
      .bind(householdId, role)
      .all<MemberRow>()
    return result.results ?? []
  } catch (error) {
    if (error instanceof Error && error.message.includes("no such table: members")) return []
    throw error
  }
}

export const findMemberByChannel = async (
  db: D1Database,
  channel: "line" | "telegram",
  senderId: string
): Promise<MemberRow | null> => {
  const column = channel === "line" ? "line_user_id" : "telegram_chat_id"
  try {
    const row = await db
      .prepare(`SELECT * FROM members WHERE ${column} = ? ORDER BY id LIMIT 1`)
      .bind(senderId)
      .first<MemberRow>()
    return row ?? null
  } catch (error) {
    // 多租戶成員表尚未上線時，webhook 仍可回退到環境變數，不讓部署順序中斷對話。
    if (error instanceof Error && error.message.includes("no such table: members")) return null
    throw error
  }
}

export const setHouseholdPaused = async (
  db: D1Database,
  householdId: number,
  paused: boolean
): Promise<void> => {
  try {
    await db
      .prepare("UPDATE households SET paused = ? WHERE id = ?")
      .bind(paused ? 1 : 0, householdId)
      .run()
    return
  } catch (error) {
    if (!isMissingHouseholdsTable(error)) throw error
  }
  // 舊單戶 schema 沒有 households，只能保留原本 config 開關以維持相容。
  await setConfig(db, "paused", paused ? "true" : "false")
}

export const setHouseholdAskHour = async (
  db: D1Database,
  householdId: number,
  askHour: number
): Promise<void> => {
  try {
    await db
      .prepare("UPDATE households SET ask_hour = ? WHERE id = ?")
      .bind(askHour, householdId)
      .run()
    return
  } catch (error) {
    if (!isMissingHouseholdsTable(error)) throw error
  }
  // 舊單戶 schema 沒有 households.ask_hour，只能寫回 config，避免舊部署無法調整時間。
  await setConfig(db, "ask_hour", String(askHour))
}

export const listVipReminderHouseholdIdsByHour = async (
  db: D1Database,
  hour: number
): Promise<number[]> => {
  try {
    const result = await db
      .prepare(
        `SELECT id FROM households
         WHERE reminder_enabled = 1
           AND paused = 0
           AND reminder_hour = ?
         ORDER BY id`
      )
      .bind(hour)
      .all<{ id: number }>()
    return (result.results ?? []).map((row) => row.id)
  } catch (error) {
    // TODO1 會先於 migration 上線；households 尚未建立時不排提醒，避免半套部署讓 cron 整點失敗。
    if (isMissingHouseholdsTable(error)) return []
    throw error
  }
}

export const listAskHouseholdIdsByHour = async (
  db: D1Database,
  hour: number
): Promise<number[]> => {
  try {
    const result = await db
      .prepare(
        `SELECT id FROM households
         WHERE paused = 0
           AND ask_hour = ?
         ORDER BY id`
      )
      .bind(hour)
      .all<{ id: number }>()
    return (result.results ?? []).map((row) => row.id)
  } catch (error) {
    if (isMissingHouseholdsTable(error)) {
      const raw = await getConfig(db, "ask_hour")
      const parsed = raw === null ? 10 : Number(raw)
      const legacyHour = Number.isInteger(parsed) && parsed >= 0 && parsed <= 23 ? parsed : 10
      // 舊 schema 沒有 households.ask_hour，只能依舊 config 判斷預設家庭，避免每個整點都出題。
      return legacyHour === hour ? [DEFAULT_HOUSEHOLD_ID] : []
    }
    throw error
  }
}

export const listActiveHouseholdIds = async (db: D1Database): Promise<number[]> => {
  try {
    const result = await db
      .prepare(
        `SELECT id FROM households
         WHERE paused = 0
         ORDER BY id`
      )
      .all<{ id: number }>()
    return (result.results ?? []).map((row) => row.id)
  } catch (error) {
    // 週摘要在舊單戶 schema 仍要送出，避免 migration 順序影響照護者摘要。
    if (isMissingHouseholdsTable(error)) return [DEFAULT_HOUSEHOLD_ID]
    throw error
  }
}

// excludePromptId 給「換一題」用：換題不能換到同一題（不然使用者會覺得沒反應）。
export const pickNextPrompt = async (
  db: D1Database,
  today: string,
  excludePromptId?: number
): Promise<PromptRow | null> => {
  const cutoff = daysAgoDateStr(NO_REPEAT_DAYS, new Date(`${today}T00:00:00Z`))
  const excludeClause = excludePromptId !== undefined ? "AND id != ?" : ""

  const eligible = await db
    .prepare(
      `SELECT * FROM prompts
       WHERE active = 1 AND (last_sent_at IS NULL OR last_sent_at <= ?) ${excludeClause}
       ORDER BY RANDOM() LIMIT 1`
    )
    .bind(...(excludePromptId !== undefined ? [cutoff, excludePromptId] : [cutoff]))
    .first<PromptRow>()

  if (eligible) return eligible

  // 45 天內都用過（題庫太小或跑很久）：退回選最久沒出過的題目，而不是完全不出題。
  return db
    .prepare(
      `SELECT * FROM prompts WHERE active = 1 ${excludeClause} ORDER BY last_sent_at ASC LIMIT 1`
    )
    .bind(...(excludePromptId !== undefined ? [excludePromptId] : []))
    .first<PromptRow>()
}

// 為了支援長輩隨時自主點歌的體驗，新增此方法以從特定類別（例如 music）中隨機挑選題目。
// 支援 excludePromptId 是為了防止在「換一題」或重複點擊時，連續抽到同一首歌曲。
export const pickRandomPromptByCategory = async (
  db: D1Database,
  category: string,
  excludePromptId?: number
): Promise<PromptRow | null> => {
  const excludeClause = excludePromptId !== undefined ? "AND id != ?" : ""
  return db
    .prepare(
      `SELECT * FROM prompts
       WHERE active = 1 AND category = ? ${excludeClause}
       ORDER BY RANDOM() LIMIT 1`
    )
    .bind(...(excludePromptId !== undefined ? [category, excludePromptId] : [category]))
    .first<PromptRow>()
}

export const markPromptSent = async (
  db: D1Database,
  promptId: number,
  today: string
): Promise<void> => {
  await db.prepare("UPDATE prompts SET last_sent_at = ? WHERE id = ?").bind(today, promptId).run()
}

export const createSession = async (
  db: D1Database,
  date: string,
  promptId: number,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<number> => {
  const result = await db
    .prepare(
      "INSERT INTO sessions (household_id, date, prompt_id, state) VALUES (?, ?, ?, 'ASKED')"
    )
    .bind(householdId, date, promptId)
    .run()
  return Number(result.meta.last_row_id)
}

export const getSessionByDate = async (
  db: D1Database,
  date: string,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<SessionRow | null> =>
  db
    .prepare("SELECT * FROM sessions WHERE household_id = ? AND date = ?")
    .bind(householdId, date)
    .first<SessionRow>()

export const getLatestSession = async (
  db: D1Database,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<SessionRow | null> =>
  db
    .prepare("SELECT * FROM sessions WHERE household_id = ? ORDER BY id DESC LIMIT 1")
    .bind(householdId)
    .first<SessionRow>()

export const updateSessionState = async (
  db: D1Database,
  sessionId: number,
  state: SessionState
): Promise<void> => {
  await db.prepare("UPDATE sessions SET state = ? WHERE id = ?").bind(state, sessionId).run()
}

// 只寫入答案 metadata，state 轉換交給呼叫端依 stateMachine 的結果決定，
// 避免這裡跟 domain/stateMachine.ts 的規則各自為政。
export const recordAnswer = async (
  db: D1Database,
  sessionId: number,
  channel: AnswerChannel,
  answerType: AnswerType,
  durationSec: number | null
): Promise<void> => {
  await db
    .prepare(
      `UPDATE sessions
       SET answer_channel = ?, answer_type = ?, answer_duration_sec = ?
       WHERE id = ?`
    )
    .bind(channel, answerType, durationSec, sessionId)
    .run()
}

export const reassignSessionPrompt = async (
  db: D1Database,
  sessionId: number,
  promptId: number
): Promise<void> => {
  await db.prepare("UPDATE sessions SET prompt_id = ? WHERE id = ?").bind(promptId, sessionId).run()
}

export const getPromptById = async (db: D1Database, promptId: number): Promise<PromptRow | null> =>
  db.prepare("SELECT * FROM prompts WHERE id = ?").bind(promptId).first<PromptRow>()

export const markReminded = async (db: D1Database, sessionId: number): Promise<void> => {
  await db
    .prepare("UPDATE sessions SET reminded_at = datetime('now') WHERE id = ?")
    .bind(sessionId)
    .run()
}

export interface ChatTurnRow {
  id: number
  household_id: number
  role: "mom" | "bot"
  content: string
  created_at: string
}

export const addChatTurn = async (
  db: D1Database,
  role: "mom" | "bot",
  content: string,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  await db
    .prepare("INSERT INTO chat_turns (household_id, role, content) VALUES (?, ?, ?)")
    .bind(householdId, role, content)
    .run()
}

// 取最近的對話當上下文：只看過去 24 小時、最多 12 句，避免 prompt 無限膨脹。
export const getRecentChatTurns = async (
  db: D1Database,
  householdId = DEFAULT_HOUSEHOLD_ID,
  limit = 12
): Promise<ChatTurnRow[]> => {
  const result = await db
    .prepare(
      `SELECT * FROM (
         SELECT * FROM chat_turns
         WHERE household_id = ? AND created_at >= datetime('now', '-1 day')
         ORDER BY id DESC LIMIT ?
       ) ORDER BY id ASC`
    )
    .bind(householdId, limit)
    .all<ChatTurnRow>()
  return result.results ?? []
}

export const countMomTurnsToday = async (
  db: D1Database,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<number> => {
  const row = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM chat_turns WHERE household_id = ? AND role = 'mom' AND created_at >= datetime('now', '-1 day')"
    )
    .bind(householdId)
    .first<{ n: number }>()
  return row?.n ?? 0
}

// 聊天內容只保留 7 天（PLAN.md §7.5 的隱私折衷），每日 cron 清除。
export const purgeOldChatTurns = async (db: D1Database): Promise<void> => {
  await db.prepare("DELETE FROM chat_turns WHERE created_at < datetime('now', '-7 days')").run()
}

export interface ParticipationStats {
  answeredDays: number
  declinedDays: number
  totalDays: number
  avgVoiceDurationSec: number | null
}

// 名稱不叫 getWeeklyStats：admin 指令的「最近7天」「最近30天」共用同一個查詢，
// 只是傳入的 sinceDate 窗口不同。
export const getParticipationStats = async (
  db: D1Database,
  sinceDate: string,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<ParticipationStats> => {
  const row = await db
    .prepare(
      `SELECT
         COUNT(*) AS total_days,
         SUM(CASE WHEN state IN ('ANSWERED','FOLLOWED_UP','DONE') THEN 1 ELSE 0 END) AS answered_days,
         SUM(CASE WHEN state = 'DECLINED' THEN 1 ELSE 0 END) AS declined_days,
         AVG(CASE WHEN answer_type = 'voice' THEN answer_duration_sec END) AS avg_voice_duration_sec
       FROM sessions WHERE household_id = ? AND date >= ?`
    )
    .bind(householdId, sinceDate)
    .first<{
      total_days: number
      answered_days: number | null
      declined_days: number | null
      avg_voice_duration_sec: number | null
    }>()

  return {
    totalDays: row?.total_days ?? 0,
    answeredDays: row?.answered_days ?? 0,
    declinedDays: row?.declined_days ?? 0,
    avgVoiceDurationSec: row?.avg_voice_duration_sec ?? null
  }
}
