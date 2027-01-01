// 檔案用途：集中封裝 Cloudflare D1 的讀取與寫入操作，提供多租戶隔離與預設家庭 config 相容退回。
// 所在層：src/db；為 domain、scheduled、routes 提供一致的資料存取介面。
// 主要關聯：migrations/0001..0009、src/domain/dailyFlow.ts、src/domain/chat.ts 與 src/scheduled/。

import { daysAgoDateStr } from "../domain/time"
import { safeLog } from "../privacy/logGuard"

export type SessionState = "ASKED" | "ANSWERED" | "FOLLOWED_UP" | "DONE" | "DECLINED"
export type AnswerChannel = "line"
export type AnswerType = "voice" | "text" | "sticker" | "photo"
export type WisdomTradition = "quran" | "bible" | "sutra"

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

export interface ChatTurnRow {
  id: number
  household_id: number
  role: "mom" | "bot"
  content: string
  created_at: string
}

export interface VoiceCallDailyStats {
  answeredCalls: number
  missedCalls: number
  totalDurationSec: number
  totalTurns: number
}

export interface ParticipationStats {
  answeredDays: number
  declinedDays: number
  totalDays: number
  avgVoiceDurationSec: number | null
  voiceCallCount?: number
  voiceCallMissedCount?: number
  voiceCallTotalDurationSec?: number
  voiceCallTurnCount?: number
}

type OptionalPersonaSettings = {
  caregiverName?: string
  gatheringPlaceName?: string
  elderProfileHint?: string
}

export interface ResolvedHouseholdSettings extends OptionalPersonaSettings {
  hasCaregiver: boolean
  enableDuolingo: boolean
  enableMealCheckIn: boolean
  enableWalkCheckIn: boolean
  enableDailyVoiceCall: boolean
  enableGatheringReminder: boolean
  gatheringWeekdays: number[]
  enabledWisdomTraditions: WisdomTradition[]
  daytimeCheckInHours: number[]
  avoidTopics: string[]
}

export type HouseholdSettings = OptionalPersonaSettings &
  Partial<Omit<ResolvedHouseholdSettings, keyof OptionalPersonaSettings>>

export interface ActiveHouseholdSettings {
  householdId: number
  settings: ResolvedHouseholdSettings
}

export interface AddAvoidTopicResult {
  status: "added" | "duplicate" | "empty" | "too_long" | "limit_reached"
  topic: string
  avoidTopics: string[]
}

export interface RemoveAvoidTopicResult {
  status: "removed" | "empty" | "not_found"
  topic: string
  avoidTopics: string[]
}

export const DEFAULT_HOUSEHOLD_ID = 1
export const ALL_WISDOM_TRADITIONS: readonly WisdomTradition[] = ["quran", "bible", "sutra"]
export const MAX_AVOID_TOPICS = 20
export const MAX_AVOID_TOPIC_LENGTH = 24
const NO_REPEAT_DAYS = 45
const VALID_WISDOM_TRADITIONS = new Set<WisdomTradition>(ALL_WISDOM_TRADITIONS)

export const getConfig = async (db: D1Database, key: string): Promise<string | null> =>
  (await db.prepare("SELECT value FROM config WHERE key = ?").bind(key).first<{ value: string }>())
    ?.value ?? null

export const setConfig = async (db: D1Database, key: string, value: string): Promise<void> => {
  await db
    .prepare(
      "INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    )
    .bind(key, value)
    .run()
}

// 統一封裝以 householdId 分桶的 config key 讀寫，消除重複的字串拼接樣板。
const hk = (prefix: string, householdId: number): string => `${prefix}:${householdId}`

export const getLineGroupId = (db: D1Database, householdId = DEFAULT_HOUSEHOLD_ID) =>
  getConfig(db, hk("line_group_id", householdId))

export const setLineGroupId = (
  db: D1Database,
  groupId: string,
  householdId = DEFAULT_HOUSEHOLD_ID
) => setConfig(db, hk("line_group_id", householdId), groupId)

export const getLastDaytimeReminder = (db: D1Database, householdId = DEFAULT_HOUSEHOLD_ID) =>
  getConfig(db, hk("last_daytime_reminder", householdId))

export const setLastDaytimeReminder = (
  db: D1Database,
  reminderType: string,
  householdId = DEFAULT_HOUSEHOLD_ID
) => setConfig(db, hk("last_daytime_reminder", householdId), reminderType)

export const getLastWisdomTradition = (db: D1Database, householdId = DEFAULT_HOUSEHOLD_ID) =>
  getConfig(db, hk("last_wisdom_tradition", householdId))

export const setLastWisdomTradition = (
  db: D1Database,
  tradition: string,
  householdId = DEFAULT_HOUSEHOLD_ID
) => setConfig(db, hk("last_wisdom_tradition", householdId), tradition)

const slotConfigKey = (jobKey: string, householdId: number): string =>
  `last_sent_slot:${jobKey}:${householdId}`

// 沿用 config 表記錄最後成功送出的排程時段（slotKey），免建新表即可防止 at-least-once 重試重複推播。
export const getLastSentSlot = (
  db: D1Database,
  jobKey: string,
  householdId = DEFAULT_HOUSEHOLD_ID
) => getConfig(db, slotConfigKey(jobKey, householdId))

// 用單一 SQLite UPSERT 原子搶佔排程 slot（只有原本值不同時才算搶佔成功），防止併發 Queue 任務重複推播。
export const tryClaimSlot = async (
  db: D1Database,
  jobKey: string,
  slotKey: string,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<boolean> => {
  const res = await db
    .prepare(
      "INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE config.value != excluded.value"
    )
    .bind(slotConfigKey(jobKey, householdId), slotKey)
    .run()
  return (res.meta?.changes ?? 0) > 0
}

// 推播失敗時釋放 slot，讓後續 Queue 重試能重新接手；釋放失敗只記日誌不覆蓋原例外。
export const releaseClaimedSlot = async (
  db: D1Database,
  jobKey: string,
  slotKey: string,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  try {
    await db
      .prepare("DELETE FROM config WHERE key = ? AND value = ?")
      .bind(slotConfigKey(jobKey, householdId), slotKey)
      .run()
  } catch {
    safeLog({ type: "slot_release_failed", detail: `${jobKey}:${slotKey}` })
  }
}

// 統一封裝排程任務的 slot 原子搶佔與失敗自動釋放，消除各排程檔重複的 try/catch 樣板。
export const runWithClaimedSlot = async (
  db: D1Database,
  jobKey: string,
  householdId: number,
  slotKey: string | undefined,
  work: () => Promise<void>
): Promise<boolean> => {
  if (slotKey && !(await tryClaimSlot(db, jobKey, slotKey, householdId))) {
    safeLog({ type: `${jobKey}_skipped_duplicate_slot`, detail: slotKey })
    return false
  }
  try {
    await work()
    return true
  } catch (error) {
    if (slotKey) await releaseClaimedSlot(db, jobKey, slotKey, householdId)
    throw error
  }
}

const sanitizeBoundedInts = (value: unknown, min: number, max: number): number[] | undefined =>
  Array.isArray(value)
    ? [
        ...new Set(
          value.filter(
            (v): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max
          )
        )
      ]
    : undefined

// 清除控制字元並折疊空白（含換行），避免照護者輸入的主題字串破壞提示詞結構或誤判重複。
export const normalizeAvoidTopic = (raw: string): string =>
  raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()

const sanitizeAvoidTopics = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined
  const unique: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== "string") continue
    const normalized = normalizeAvoidTopic(item)
    // 以 Unicode code point 計算長度，避免含 emoji 或擴充漢字的主題被 UTF-16 length 誤判超長。
    if (!normalized || [...normalized].length > MAX_AVOID_TOPIC_LENGTH || seen.has(normalized)) {
      continue
    }
    seen.add(normalized)
    unique.push(normalized)
    if (unique.length >= MAX_AVOID_TOPICS) break
  }
  return unique
}

const sanitizeHouseholdSettingsObject = (obj: {
  [K in keyof HouseholdSettings]?: unknown
}): HouseholdSettings => {
  const res: HouseholdSettings = {}
  for (const k of ["caregiverName", "gatheringPlaceName", "elderProfileHint"] as const) {
    if (typeof obj[k] === "string" && obj[k].trim()) res[k] = obj[k].trim()
  }
  for (const k of [
    "hasCaregiver",
    "enableDuolingo",
    "enableMealCheckIn",
    "enableWalkCheckIn",
    "enableDailyVoiceCall",
    "enableGatheringReminder"
  ] as const) {
    if (typeof obj[k] === "boolean") res[k] = obj[k]
  }
  const weekdays = sanitizeBoundedInts(obj.gatheringWeekdays, 0, 6)
  if (weekdays !== undefined) res.gatheringWeekdays = weekdays
  if (Array.isArray(obj.enabledWisdomTraditions)) {
    res.enabledWisdomTraditions = [
      ...new Set(
        obj.enabledWisdomTraditions.filter(
          (v): v is WisdomTradition =>
            typeof v === "string" && VALID_WISDOM_TRADITIONS.has(v as WisdomTradition)
        )
      )
    ]
  }
  const hours = sanitizeBoundedInts(obj.daytimeCheckInHours, 0, 23)
  if (hours !== undefined) res.daytimeCheckInHours = hours
  const avoidTopics = sanitizeAvoidTopics(obj.avoidTopics)
  if (avoidTopics !== undefined) res.avoidTopics = avoidTopics
  return res
}

export const parseHouseholdSettings = (rawJson: string | null | undefined): HouseholdSettings => {
  if (!rawJson?.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(rawJson)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      safeLog({ type: "household_settings_parse_failed", detail: "non_object" })
      return {}
    }
    return sanitizeHouseholdSettingsObject(parsed as Record<string, unknown>)
  } catch {
    safeLog({ type: "household_settings_parse_failed", detail: "invalid_json" })
    return {}
  }
}

export const resolveHouseholdSettings = (
  householdId: number,
  raw?: HouseholdSettings | null
): ResolvedHouseholdSettings => {
  // 只有預設家庭 (1) 保留既有照護習慣預設值（含每日樓下大廳散步文字關心與 20:10 固定晚間來電）；第 2 戶起採中性保守預設（opt-in），避免誤推看護、特定宗教或夜間自動響鈴。
  const defaults: ResolvedHouseholdSettings =
    householdId === DEFAULT_HOUSEHOLD_ID
      ? {
          hasCaregiver: true,
          enableDuolingo: true,
          enableMealCheckIn: true,
          enableWalkCheckIn: true,
          enableDailyVoiceCall: true,
          enableGatheringReminder: true,
          gatheringWeekdays: [3, 4],
          enabledWisdomTraditions: ["quran", "bible", "sutra"],
          // 移除 19:00 時段，避免與 20:00 量血壓與 20:10 固定語音來電打架。
          daytimeCheckInHours: [8, 13, 16],
          avoidTopics: []
        }
      : {
          hasCaregiver: false,
          enableDuolingo: false,
          enableMealCheckIn: true,
          enableWalkCheckIn: false,
          enableDailyVoiceCall: false,
          enableGatheringReminder: false,
          gatheringWeekdays: [],
          enabledWisdomTraditions: [],
          daytimeCheckInHours: [13, 19],
          avoidTopics: []
        }
  if (!raw) return defaults
  const sanitized = sanitizeHouseholdSettingsObject(raw as Record<string, unknown>)
  return { ...defaults, ...sanitized }
}

const selectHousehold = <T>(db: D1Database, cols: string, householdId: number) =>
  db.prepare(`SELECT ${cols} FROM households WHERE id = ?`).bind(householdId).first<T>()

// 用單一 SQLite SELECT 快照同時讀取 households.settings_json 與 config fallback，
// 避免併發搬遷在兩次查詢之間刪除 config key，讓無異動早退誤判為預設值。
const readHouseholdSettingsSnapshot = async (
  db: D1Database,
  householdId: number,
  configKey: string
): Promise<{
  rowExists: boolean
  rowSettings: string | null
  configRaw: string | null
}> => {
  const snapshot = await db
    .prepare(
      `SELECT
        (SELECT settings_json FROM households WHERE id = ?) AS settings_json,
        (SELECT 1 FROM households WHERE id = ?) AS row_exists,
        (SELECT value FROM config WHERE key = ?) AS config_value`
    )
    .bind(householdId, householdId, configKey)
    .first<{
      settings_json: string | null
      row_exists: number | null
      config_value: string | null
    }>()
  return {
    rowExists: snapshot?.row_exists === 1,
    rowSettings: snapshot?.settings_json ?? null,
    configRaw: snapshot?.config_value ?? null
  }
}

// 遠端 D1 0001..0009 已全數套用；仍保留欄位值為 NULL 或列尚未建立時的 config 退回，兼容既有設定資料。
const readRawHouseholdSettings = async (
  db: D1Database,
  householdId: number
): Promise<HouseholdSettings> => {
  const snapshot = await readHouseholdSettingsSnapshot(
    db,
    householdId,
    hk("household_settings", householdId)
  )
  const raw = snapshot.rowSettings?.trim() ? snapshot.rowSettings : snapshot.configRaw
  return parseHouseholdSettings(raw)
}

export const getHouseholdSettings = async (
  db: D1Database,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<ResolvedHouseholdSettings> =>
  resolveHouseholdSettings(householdId, await readRawHouseholdSettings(db, householdId))

export const setHouseholdSettings = async (
  db: D1Database,
  householdId: number,
  settings: HouseholdSettings
): Promise<void> => {
  const serialized = JSON.stringify(
    sanitizeHouseholdSettingsObject(settings as Record<string, unknown>)
  )
  const configKey = hk("household_settings", householdId)
  const res = await db
    .prepare("UPDATE households SET settings_json = ? WHERE id = ?")
    .bind(serialized, householdId)
    .run()
  if ((res.meta?.changes ?? 0) > 0) {
    // settings_json 寫入成功後清掉舊 config key，維持單一資料來源。
    await db.prepare("DELETE FROM config WHERE key = ?").bind(configKey).run()
    return
  }
  await setConfig(db, configKey, serialized)
}

const MAX_SETTINGS_CAS_ATTEMPTS = 5

export type HouseholdSettingsUpdater = (
  currentRaw: HouseholdSettings,
  currentResolved: ResolvedHouseholdSettings
) => HouseholdSettings | null

type SettingsMutationOutcome<T> =
  { changed: false; result: T } | { changed: true; next: HouseholdSettings; result: T }

// 使用樂觀鎖（CAS）與有限重試保護分戶設定異動，防止多個 Worker 實例併發寫入時互相覆蓋。
// 既有 household 列會條件寫入 settings_json 並清除舊 config key；列尚未建立時則條件寫入 config fallback。
const mutateHouseholdSettings = async <T>(
  db: D1Database,
  householdId: number,
  updater: (
    currentRaw: HouseholdSettings,
    currentResolved: ResolvedHouseholdSettings
  ) => SettingsMutationOutcome<T>
): Promise<T> => {
  const configKey = hk("household_settings", householdId)
  for (let attempt = 0; attempt < MAX_SETTINGS_CAS_ATTEMPTS; attempt++) {
    const snapshot = await readHouseholdSettingsSnapshot(db, householdId, configKey)
    const hasRowSettings = Boolean(snapshot.rowSettings?.trim())
    const configRaw = hasRowSettings ? null : snapshot.configRaw
    const currentRaw = parseHouseholdSettings(hasRowSettings ? snapshot.rowSettings : configRaw)
    const currentResolved = resolveHouseholdSettings(householdId, currentRaw)
    const outcome = updater(currentRaw, currentResolved)
    if (!outcome.changed) return outcome.result

    const serialized = JSON.stringify(sanitizeHouseholdSettingsObject(outcome.next))
    if (snapshot.rowExists) {
      // SQLite `IS ?` 可同時正確比對 NULL 與字串值，確保讀取後未被其他請求修改。
      const res = await db
        .prepare("UPDATE households SET settings_json = ? WHERE id = ? AND settings_json IS ?")
        .bind(serialized, householdId, snapshot.rowSettings)
        .run()
      if ((res.meta?.changes ?? 0) > 0) {
        await db.prepare("DELETE FROM config WHERE key = ?").bind(configKey).run()
        return outcome.result
      }
      continue
    }

    const res =
      configRaw === null
        ? await db
            .prepare("INSERT OR IGNORE INTO config (key, value) VALUES (?, ?)")
            .bind(configKey, serialized)
            .run()
        : await db
            .prepare("UPDATE config SET value = ? WHERE key = ? AND value = ?")
            .bind(serialized, configKey, configRaw)
            .run()
    if ((res.meta?.changes ?? 0) > 0) return outcome.result
  }
  throw new Error(`Concurrent conflict updating household settings for household ${householdId}`)
}

// 局部更新只合併「原始已儲存」設定而非展開預設值，避免誤把 env/預設欄位固化寫進 settings_json。
// 呼叫端可傳入函式以便在 CAS 重試時依據最新狀態重算（例如經文清單增減）。
export const updateHouseholdSettings = async (
  db: D1Database,
  householdId: number,
  patchOrUpdater: HouseholdSettings | HouseholdSettingsUpdater
): Promise<ResolvedHouseholdSettings> =>
  mutateHouseholdSettings(db, householdId, (currentRaw, currentResolved) => {
    const patch =
      typeof patchOrUpdater === "function"
        ? patchOrUpdater(currentRaw, currentResolved)
        : patchOrUpdater
    if (patch === null) return { changed: false, result: currentResolved }
    const sanitizedPatch = sanitizeHouseholdSettingsObject(patch)
    const merged: HouseholdSettings = { ...currentRaw, ...sanitizedPatch }
    return {
      changed: true,
      next: merged,
      result: resolveHouseholdSettings(householdId, merged)
    }
  })

export const addHouseholdAvoidTopic = async (
  db: D1Database,
  householdId: number,
  rawTopic: string
): Promise<AddAvoidTopicResult> => {
  const topic = normalizeAvoidTopic(rawTopic)
  return mutateHouseholdSettings<AddAvoidTopicResult>(db, householdId, (current) => {
    const currentTopics = current.avoidTopics ?? []
    if (!topic)
      return { changed: false, result: { status: "empty", topic, avoidTopics: currentTopics } }
    if ([...topic].length > MAX_AVOID_TOPIC_LENGTH) {
      return { changed: false, result: { status: "too_long", topic, avoidTopics: currentTopics } }
    }
    if (currentTopics.includes(topic)) {
      return { changed: false, result: { status: "duplicate", topic, avoidTopics: currentTopics } }
    }
    if (currentTopics.length >= MAX_AVOID_TOPICS) {
      return {
        changed: false,
        result: { status: "limit_reached", topic, avoidTopics: currentTopics }
      }
    }
    const nextTopics = [...currentTopics, topic]
    return {
      changed: true,
      next: { ...current, avoidTopics: nextTopics },
      result: { status: "added", topic, avoidTopics: nextTopics }
    }
  })
}

export const removeHouseholdAvoidTopic = async (
  db: D1Database,
  householdId: number,
  rawTopic: string
): Promise<RemoveAvoidTopicResult> => {
  const topic = normalizeAvoidTopic(rawTopic)
  return mutateHouseholdSettings<RemoveAvoidTopicResult>(db, householdId, (current) => {
    const currentTopics = current.avoidTopics ?? []
    if (!topic)
      return { changed: false, result: { status: "empty", topic, avoidTopics: currentTopics } }
    if (!currentTopics.includes(topic)) {
      return { changed: false, result: { status: "not_found", topic, avoidTopics: currentTopics } }
    }
    const nextTopics = currentTopics.filter((item) => item !== topic)
    return {
      changed: true,
      next: { ...current, avoidTopics: nextTopics },
      result: { status: "removed", topic, avoidTopics: nextTopics }
    }
  })
}

export const isPaused = async (
  db: D1Database,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<boolean> => {
  const row = await selectHousehold<{ paused: number }>(db, "paused", householdId)
  if (row) return row.paused === 1
  return householdId === DEFAULT_HOUSEHOLD_ID && (await getConfig(db, "paused")) === "true"
}

export const getHouseholdFamilyFacts = async (
  db: D1Database,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<string | null> => {
  const row = await selectHousehold<{ family_facts: string | null }>(
    db,
    "family_facts",
    householdId
  )
  if (row?.family_facts) return row.family_facts
  // 嚴格租戶隔離：只有預設家庭 (1) 才退回舊全域 config.family_facts，避免第 1 戶記憶外洩到第 2+ 戶。
  return householdId === DEFAULT_HOUSEHOLD_ID ? getConfig(db, "family_facts") : null
}

export const getHouseholdChatDailyCap = async (
  db: D1Database,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<number | null> => {
  const row = await selectHousehold<{ chat_daily_cap: number | null }>(
    db,
    "chat_daily_cap",
    householdId
  )
  if (typeof row?.chat_daily_cap === "number") return row.chat_daily_cap
  const raw = await getConfig(db, "chat_daily_cap")
  return raw === null ? null : Number(raw)
}

export const listMembersByRole = async (
  db: D1Database,
  householdId: number,
  role: MemberRow["role"]
): Promise<MemberRow[]> =>
  (
    await db
      .prepare("SELECT * FROM members WHERE household_id = ? AND role = ? ORDER BY id")
      .bind(householdId, role)
      .all<MemberRow>()
  ).results ?? []

export const findMemberByChannel = (db: D1Database, _channel: "line", senderId: string) =>
  db
    .prepare("SELECT * FROM members WHERE line_user_id = ? ORDER BY id LIMIT 1")
    .bind(senderId)
    .first<MemberRow>()

export const setHouseholdPaused = async (
  db: D1Database,
  householdId: number,
  paused: boolean
): Promise<void> => {
  const res = await db
    .prepare("UPDATE households SET paused = ? WHERE id = ?")
    .bind(paused ? 1 : 0, householdId)
    .run()
  if ((res.meta?.changes ?? 0) === 0 && householdId === DEFAULT_HOUSEHOLD_ID) {
    await setConfig(db, "paused", paused ? "true" : "false")
  }
}

export const setHouseholdAskHour = async (
  db: D1Database,
  householdId: number,
  askHour: number
): Promise<void> => {
  const res = await db
    .prepare("UPDATE households SET ask_hour = ? WHERE id = ?")
    .bind(askHour, householdId)
    .run()
  if ((res.meta?.changes ?? 0) === 0 && householdId === DEFAULT_HOUSEHOLD_ID) {
    await setConfig(db, "ask_hour", String(askHour))
  }
}

export const listActiveHouseholdSettings = async (
  db: D1Database
): Promise<ActiveHouseholdSettings[]> => {
  const { results: rows = [] } = await db
    .prepare("SELECT id, settings_json FROM households WHERE paused = 0 ORDER BY id")
    .all<{ id: number; settings_json: string | null }>()
  if (rows.length === 0) return []

  // 若任何家庭尚未寫入 settings_json，一次批次讀取 config 退回值，避免 N+1 查詢。
  const fallbackMap = new Map<number, string>()
  if (rows.some((r) => !r.settings_json?.trim())) {
    const { results = [] } = await db
      .prepare("SELECT key, value FROM config WHERE key LIKE ?")
      .bind("household_settings:%")
      .all<{ key: string; value: string }>()
    for (const entry of results) {
      const id = Number(entry.key.slice("household_settings:".length))
      if (Number.isInteger(id) && id > 0) fallbackMap.set(id, entry.value)
    }
  }

  return rows.map((r) => ({
    householdId: r.id,
    settings: resolveHouseholdSettings(
      r.id,
      parseHouseholdSettings(r.settings_json?.trim() ? r.settings_json : fallbackMap.get(r.id))
    )
  }))
}

const excludeSql = (id?: number) =>
  id !== undefined ? { clause: "AND p.id != ?", params: [id] } : { clause: "", params: [] }

const promptHouseholdConfigKey = (promptId: number): string => `prompt_household:${promptId}`

// 統一控管題庫的多租戶可見性（免改 D1 schema，複用 config 對應 prompt_household:<id> 並搭配 image_url 路徑雙重隔離）：
// 1. 若 image_url 含 /photos/<n>/ 路徑，必須與呼叫端 householdId 相符（採 fail-closed 避免錯配跨戶）。
// 2. 若 config 有 prompt_household:<id>，必須與呼叫端 householdId 相符。
// 3. 若 config 無對應列：非 photo 類題目視為共用題庫；photo 類題目僅限路徑所屬家庭或（舊版扁平路徑）預設家庭 (1)。
const PROMPT_VISIBILITY_SQL = `(
  (p.image_url IS NULL OR LOWER(p.image_url) NOT GLOB '*/photos/[0-9]*/*' OR p.image_url LIKE ('%/photos/' || ? || '/%'))
  AND (
    (c.value IS NOT NULL AND c.value = ?)
    OR (
      c.value IS NULL
      AND (
        p.category != 'photo'
        OR p.image_url LIKE ('%/photos/' || ? || '/%')
        OR (? = 1 AND (p.image_url IS NULL OR LOWER(p.image_url) NOT GLOB '*/photos/[0-9]*/*'))
      )
    )
  )
)`

const promptVisibilityParams = (householdId: number): (string | number)[] => {
  const hhStr = String(householdId)
  return [hhStr, hhStr, hhStr, householdId]
}

export interface CreatePhotoPromptInput {
  householdId: number
  textZh: string
  followUpZh: string
  imageUrl: string
}

// 用單一 D1 batch 交易同時寫入 prompts 與 config 歸屬紀錄，避免寫入中斷留下無主照片題。
export const createPhotoPrompt = async (
  db: D1Database,
  input: CreatePhotoPromptInput
): Promise<number> => {
  if (!Number.isInteger(input.householdId) || input.householdId <= 0) {
    throw new Error(`Invalid householdId for photo prompt: ${input.householdId}`)
  }
  const results = await db.batch([
    db
      .prepare(
        "INSERT INTO prompts (category, text_zh, follow_up_zh, image_url, active) VALUES ('photo', ?, ?, ?, 1)"
      )
      .bind(input.textZh, input.followUpZh, input.imageUrl),
    db
      .prepare(
        "INSERT INTO config (key, value) VALUES ('prompt_household:' || last_insert_rowid(), ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      )
      .bind(String(input.householdId))
  ])
  const insertedId = Number(results[0]?.meta?.last_row_id ?? 0)
  if (!Number.isInteger(insertedId) || insertedId <= 0) {
    throw new Error("Failed to obtain inserted photo prompt id")
  }
  return insertedId
}

export const getPromptOwnerHouseholdId = async (
  db: D1Database,
  promptId: number
): Promise<number | null> => {
  const raw = await getConfig(db, promptHouseholdConfigKey(promptId))
  if (!raw) return null
  const id = Number(raw)
  return Number.isInteger(id) && id > 0 ? id : null
}

// excludePromptId 給「換一題」用：換題不能換到同一題；householdId 確保老照片懷舊題嚴格隔離。
export const pickNextPrompt = async (
  db: D1Database,
  today: string,
  excludePromptId?: number,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<PromptRow | null> => {
  const cutoff = daysAgoDateStr(NO_REPEAT_DAYS, new Date(`${today}T00:00:00Z`))
  const { clause, params } = excludeSql(excludePromptId)
  const visParams = promptVisibilityParams(householdId)
  const eligible = await db
    .prepare(
      `SELECT p.* FROM prompts p LEFT JOIN config c ON c.key = ('prompt_household:' || p.id) WHERE p.active = 1 AND ${PROMPT_VISIBILITY_SQL} AND (p.last_sent_at IS NULL OR p.last_sent_at <= ?) ${clause} ORDER BY RANDOM() LIMIT 1`
    )
    .bind(...visParams, cutoff, ...params)
    .first<PromptRow>()
  if (eligible) return eligible

  // 45 天內都用過時退回選最久沒出過的題目，而不是完全不出題。
  return db
    .prepare(
      `SELECT p.* FROM prompts p LEFT JOIN config c ON c.key = ('prompt_household:' || p.id) WHERE p.active = 1 AND ${PROMPT_VISIBILITY_SQL} ${clause} ORDER BY p.last_sent_at ASC LIMIT 1`
    )
    .bind(...visParams, ...params)
    .first<PromptRow>()
}

export const pickRandomPromptByCategory = (
  db: D1Database,
  category: string,
  excludePromptId?: number,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<PromptRow | null> => {
  const { clause, params } = excludeSql(excludePromptId)
  const visParams = promptVisibilityParams(householdId)
  return db
    .prepare(
      `SELECT p.* FROM prompts p LEFT JOIN config c ON c.key = ('prompt_household:' || p.id) WHERE p.active = 1 AND p.category = ? AND ${PROMPT_VISIBILITY_SQL} ${clause} ORDER BY RANDOM() LIMIT 1`
    )
    .bind(category, ...visParams, ...params)
    .first<PromptRow>()
}

export const markPromptSent = async (db: D1Database, promptId: number, today: string) => {
  await db.prepare("UPDATE prompts SET last_sent_at = ? WHERE id = ?").bind(today, promptId).run()
}

export const createSession = async (
  db: D1Database,
  date: string,
  promptId: number,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<number> => {
  const res = await db
    .prepare(
      "INSERT INTO sessions (household_id, date, prompt_id, state) VALUES (?, ?, ?, 'ASKED')"
    )
    .bind(householdId, date, promptId)
    .run()
  return Number(res.meta.last_row_id)
}

export const getSessionByDate = (
  db: D1Database,
  date: string,
  householdId = DEFAULT_HOUSEHOLD_ID
) =>
  db
    .prepare("SELECT * FROM sessions WHERE household_id = ? AND date = ?")
    .bind(householdId, date)
    .first<SessionRow>()

export const updateSessionState = async (
  db: D1Database,
  sessionId: number,
  state: SessionState
) => {
  await db.prepare("UPDATE sessions SET state = ? WHERE id = ?").bind(state, sessionId).run()
}

// 只寫入答案 metadata，state 轉換交給呼叫端依 stateMachine 決定，避免規則分散。
export const recordAnswer = async (
  db: D1Database,
  sessionId: number,
  channel: AnswerChannel,
  answerType: AnswerType,
  durationSec: number | null
): Promise<void> => {
  await db
    .prepare(
      "UPDATE sessions SET answer_channel = ?, answer_type = ?, answer_duration_sec = ? WHERE id = ?"
    )
    .bind(channel, answerType, durationSec, sessionId)
    .run()
}

export const reassignSessionPrompt = async (
  db: D1Database,
  sessionId: number,
  promptId: number
) => {
  await db.prepare("UPDATE sessions SET prompt_id = ? WHERE id = ?").bind(promptId, sessionId).run()
}

export const getPromptById = (db: D1Database, promptId: number, householdId?: number) =>
  householdId === undefined
    ? db.prepare("SELECT * FROM prompts WHERE id = ?").bind(promptId).first<PromptRow>()
    : db
        .prepare(
          `SELECT p.* FROM prompts p LEFT JOIN config c ON c.key = ('prompt_household:' || p.id) WHERE p.id = ? AND ${PROMPT_VISIBILITY_SQL}`
        )
        .bind(promptId, ...promptVisibilityParams(householdId))
        .first<PromptRow>()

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

// 只取過去 24 小時最多 12 句作上下文，避免 prompt 無限膨脹。
export const getRecentChatTurns = async (
  db: D1Database,
  householdId = DEFAULT_HOUSEHOLD_ID,
  limit = 12
): Promise<ChatTurnRow[]> =>
  (
    await db
      .prepare(
        "SELECT * FROM (SELECT * FROM chat_turns WHERE household_id = ? AND created_at >= datetime('now', '-1 day') ORDER BY id DESC LIMIT ?) ORDER BY id ASC"
      )
      .bind(householdId, limit)
      .all<ChatTurnRow>()
  ).results ?? []

export const countMomTurnsToday = async (
  db: D1Database,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<number> =>
  (
    await db
      .prepare(
        "SELECT COUNT(*) AS n FROM chat_turns WHERE household_id = ? AND role = 'mom' AND created_at >= datetime('now', '-1 day')"
      )
      .bind(householdId)
      .first<{ n: number }>()
  )?.n ?? 0

export const purgeOldChatTurns = async (db: D1Database): Promise<void> => {
  await db.prepare("DELETE FROM chat_turns WHERE created_at < datetime('now', '-7 days')").run()
}

const voiceCallStatsKeyPrefix = (householdId: number): string => `voice_call_stats:${householdId}:`
const voiceCallFeedbackKeyPrefix = (householdId: number): string =>
  `voice_call_feedback:${householdId}:`

export type VoiceCallFeedbackTag = "natural" | "interrupting" | "bedtime_push" | "missed_continuity"

export const VOICE_CALL_FEEDBACK_TAGS: readonly VoiceCallFeedbackTag[] = [
  "natural",
  "interrupting",
  "bedtime_push",
  "missed_continuity"
]

const VALID_VOICE_CALL_FEEDBACK_TAGS = new Set<VoiceCallFeedbackTag>(VOICE_CALL_FEEDBACK_TAGS)
const DATE_KEY_REGEX = /^\d{4}-\d{2}-\d{2}$/

export interface VoiceCallFeedbackCounts {
  natural: number
  interrupting: number
  bedtime_push: number
  missed_continuity: number
}

export interface VoiceCallFeedbackStats extends VoiceCallFeedbackCounts {
  total: number
  daysWithFeedback: number
}

const isValidDateKey = (value: string): boolean => {
  if (!DATE_KEY_REGEX.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

const emptyVoiceCallFeedbackStats = (): VoiceCallFeedbackStats => ({
  natural: 0,
  interrupting: 0,
  bedtime_push: 0,
  missed_continuity: 0,
  total: 0,
  daysWithFeedback: 0
})

// 免新增 D1 migration，複用 config 表保存照護者純標籤回饋次數，以單一 SQLite json_set/json_object UPSERT 原子累加避免併發點擊遺失次數。
export const recordVoiceCallFeedback = async (
  db: D1Database,
  householdId: number,
  dateKey: string,
  tag: VoiceCallFeedbackTag
): Promise<void> => {
  if (!isValidHouseholdId(householdId)) {
    throw new Error(`Invalid householdId for voice call feedback: ${householdId}`)
  }
  if (!isValidDateKey(dateKey)) {
    throw new Error(`Invalid dateKey for voice call feedback: ${dateKey}`)
  }
  if (!VALID_VOICE_CALL_FEEDBACK_TAGS.has(tag)) {
    throw new Error(`Invalid tag for voice call feedback: ${String(tag)}`)
  }

  const key = `${voiceCallFeedbackKeyPrefix(householdId)}${dateKey}`
  const initial = JSON.stringify({
    natural: tag === "natural" ? 1 : 0,
    interrupting: tag === "interrupting" ? 1 : 0,
    bedtime_push: tag === "bedtime_push" ? 1 : 0,
    missed_continuity: tag === "missed_continuity" ? 1 : 0
  })
  const jsonPath = `$.${tag}`

  // 先檢查 json_valid + json_type='object'，確保舊資料損毀時可安全覆寫回合法物件而不炸 SQLITE_ERROR。
  await db
    .prepare(
      `INSERT INTO config (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = CASE
         WHEN json_valid(config.value) AND json_type(config.value) = 'object' THEN json_set(
           json_object(
             'natural', MAX(0, COALESCE(CAST(json_extract(config.value, '$.natural') AS INTEGER), 0)),
             'interrupting', MAX(0, COALESCE(CAST(json_extract(config.value, '$.interrupting') AS INTEGER), 0)),
             'bedtime_push', MAX(0, COALESCE(CAST(json_extract(config.value, '$.bedtime_push') AS INTEGER), 0)),
             'missed_continuity', MAX(0, COALESCE(CAST(json_extract(config.value, '$.missed_continuity') AS INTEGER), 0))
           ),
           ?,
           MAX(0, COALESCE(CAST(json_extract(config.value, ?) AS INTEGER), 0)) + 1
         )
         ELSE excluded.value
       END`
    )
    .bind(key, initial, jsonPath, jsonPath)
    .run()
}

// 以 B-tree 範圍 [prefix+startDateKey, prefix+endDateKey] 查詢；':' (ASCII 58) 大於數字 '0'-'9'，絕不誤撈 household 10+。
export const getVoiceCallFeedbackStats = async (
  db: D1Database,
  householdId: number,
  startDateKey: string,
  endDateKey: string
): Promise<VoiceCallFeedbackStats> => {
  if (
    !isValidHouseholdId(householdId) ||
    !isValidDateKey(startDateKey) ||
    !isValidDateKey(endDateKey) ||
    startDateKey > endDateKey
  ) {
    return emptyVoiceCallFeedbackStats()
  }

  const prefix = voiceCallFeedbackKeyPrefix(householdId)
  const rows =
    (
      await db
        .prepare("SELECT key, value FROM config WHERE key >= ? AND key <= ? ORDER BY key ASC")
        .bind(`${prefix}${startDateKey}`, `${prefix}${endDateKey}`)
        .all<{ key: string; value: string }>()
    ).results ?? []

  const stats = emptyVoiceCallFeedbackStats()
  for (const row of rows) {
    if (!row.key.startsWith(prefix)) continue
    const datePart = row.key.slice(prefix.length)
    if (!isValidDateKey(datePart) || datePart < startDateKey || datePart > endDateKey) continue
    try {
      const parsed: unknown = JSON.parse(row.value)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue
      const natural = readNonNegativeIntProp(parsed, "natural")
      const interrupting = readNonNegativeIntProp(parsed, "interrupting")
      const bedtimePush = readNonNegativeIntProp(parsed, "bedtime_push")
      const missedContinuity = readNonNegativeIntProp(parsed, "missed_continuity")
      const dayTotal = natural + interrupting + bedtimePush + missedContinuity
      if (dayTotal === 0) continue
      stats.natural += natural
      stats.interrupting += interrupting
      stats.bedtime_push += bedtimePush
      stats.missed_continuity += missedContinuity
      stats.total += dayTotal
      stats.daysWithFeedback += 1
    } catch {
      continue
    }
  }
  return stats
}

// 免新增 D1 migration，複用 config 表以家庭＋台北日期分桶並用 SQLite JSON 原子累加，避免併發事件覆寫統計。
export const recordVoiceCallStats = async (
  db: D1Database,
  householdId: number,
  date: string,
  delta: { answeredCalls?: number; missedCalls?: number; durationSec?: number; turns?: number }
): Promise<void> => {
  const answeredCalls = Math.max(0, Math.trunc(delta.answeredCalls ?? 0))
  const missedCalls = Math.max(0, Math.trunc(delta.missedCalls ?? 0))
  const totalDurationSec = Math.max(0, Math.trunc(delta.durationSec ?? 0))
  const totalTurns = Math.max(0, Math.trunc(delta.turns ?? 0))
  if (answeredCalls === 0 && missedCalls === 0 && totalDurationSec === 0 && totalTurns === 0) return

  const key = `${voiceCallStatsKeyPrefix(householdId)}${date}`
  const initial = JSON.stringify({ answeredCalls, missedCalls, totalDurationSec, totalTurns })
  await db
    .prepare(
      `INSERT INTO config (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = json_object(
         'answeredCalls', COALESCE(CAST(json_extract(config.value, '$.answeredCalls') AS INTEGER), 0) + ?,
         'missedCalls', COALESCE(CAST(json_extract(config.value, '$.missedCalls') AS INTEGER), 0) + ?,
         'totalDurationSec', COALESCE(CAST(json_extract(config.value, '$.totalDurationSec') AS INTEGER), 0) + ?,
         'totalTurns', COALESCE(CAST(json_extract(config.value, '$.totalTurns') AS INTEGER), 0) + ?
       )`
    )
    .bind(key, initial, answeredCalls, missedCalls, totalDurationSec, totalTurns)
    .run()
}

const readNonNegativeIntProp = (obj: object, key: string): number => {
  const value = Reflect.get(obj, key)
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

const parseVoiceCallDailyStats = (raw: string): VoiceCallDailyStats | null => {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object") return null
    return {
      answeredCalls: readNonNegativeIntProp(parsed, "answeredCalls"),
      missedCalls: readNonNegativeIntProp(parsed, "missedCalls"),
      totalDurationSec: readNonNegativeIntProp(parsed, "totalDurationSec"),
      totalTurns: readNonNegativeIntProp(parsed, "totalTurns")
    }
  } catch {
    return null
  }
}

export const getParticipationStats = async (
  db: D1Database,
  sinceDate: string,
  householdId = DEFAULT_HOUSEHOLD_ID
): Promise<ParticipationStats> => {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS total_days,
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

  // ':' (ASCII 58) 大於數字 '0'-'9' (48-57)，因此以 prefix 夾住日期範圍不會誤撈到 household 10/11 等前綴相似的家庭。
  const prefix = voiceCallStatsKeyPrefix(householdId)
  const voiceRows =
    (
      await db
        .prepare("SELECT key, value FROM config WHERE key >= ? AND key <= ?")
        .bind(`${prefix}${sinceDate}`, `${prefix}9999-12-31`)
        .all<{ key: string; value: string }>()
    ).results ?? []

  let voiceCallCount = 0
  let voiceCallMissedCount = 0
  let voiceCallTotalDurationSec = 0
  let voiceCallTurnCount = 0
  for (const voiceRow of voiceRows) {
    if (!voiceRow.key.startsWith(prefix)) continue
    const datePart = voiceRow.key.slice(prefix.length)
    if (datePart < sinceDate) continue
    const daily = parseVoiceCallDailyStats(voiceRow.value)
    if (!daily) continue
    voiceCallCount += daily.answeredCalls
    voiceCallMissedCount += daily.missedCalls
    voiceCallTotalDurationSec += daily.totalDurationSec
    voiceCallTurnCount += daily.totalTurns
  }

  return {
    totalDays: row?.total_days ?? 0,
    answeredDays: row?.answered_days ?? 0,
    declinedDays: row?.declined_days ?? 0,
    avgVoiceDurationSec: row?.avg_voice_duration_sec ?? null,
    voiceCallCount,
    voiceCallMissedCount,
    voiceCallTotalDurationSec,
    voiceCallTurnCount
  }
}

export type PushDevicePlatform = "android_fcm" | "ios_apns"
export type PushDeviceEnvironment = "production" | "sandbox"

export interface PushDeviceRecord {
  id: number
  household_id: number
  platform: PushDevicePlatform
  device_token: string
  environment: PushDeviceEnvironment
  device_label: string | null
  created_at: string
  updated_at: string
  last_pushed_at: string | null
}

// 以 device_token 作為唯一鍵覆寫更新：若舊手機轉綁到其他家庭或重新核發標籤，只保留最新歸屬避免誤推播。
export const upsertPushDevice = async (
  db: D1Database,
  input: {
    householdId: number
    platform: PushDevicePlatform
    deviceToken: string
    environment?: PushDeviceEnvironment
    deviceLabel?: string | null
  }
): Promise<void> => {
  await db
    .prepare(
      `INSERT INTO push_devices (household_id, platform, device_token, environment, device_label)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(device_token) DO UPDATE SET
         household_id = excluded.household_id,
         platform = excluded.platform,
         environment = excluded.environment,
         device_label = excluded.device_label,
         updated_at = datetime('now')`
    )
    .bind(
      input.householdId,
      input.platform,
      input.deviceToken,
      input.environment ?? "production",
      input.deviceLabel ?? null
    )
    .run()
}

// 刪除時必須同時比對 household_id，防止其他家庭憑猜測或外洩 token 惡意移除別戶裝置。
export const deletePushDevice = async (
  db: D1Database,
  householdId: number,
  deviceToken: string
): Promise<boolean> => {
  const result = await db
    .prepare("DELETE FROM push_devices WHERE household_id = ? AND device_token = ?")
    .bind(householdId, deviceToken)
    .run()
  return (result.meta?.changes ?? 0) > 0
}

export const listPushDevicesByHousehold = async (
  db: D1Database,
  householdId: number,
  platform?: PushDevicePlatform
): Promise<PushDeviceRecord[]> => {
  if (platform) {
    const res = await db
      .prepare(
        `SELECT id, household_id, platform, device_token, environment, device_label, created_at, updated_at, last_pushed_at
         FROM push_devices
         WHERE household_id = ? AND platform = ?
         ORDER BY updated_at DESC, id DESC`
      )
      .bind(householdId, platform)
      .all<PushDeviceRecord>()
    return res.results ?? []
  }

  const res = await db
    .prepare(
      `SELECT id, household_id, platform, device_token, environment, device_label, created_at, updated_at, last_pushed_at
       FROM push_devices
       WHERE household_id = ?
       ORDER BY updated_at DESC, id DESC`
    )
    .bind(householdId)
    .all<PushDeviceRecord>()
  return res.results ?? []
}

// 僅更新屬於該 household_id 的裝置時間戳，防止推播期間裝置轉綁至他戶造成的窄窗跨戶寫入。
export const markPushDevicePushed = async (
  db: D1Database,
  householdId: number,
  deviceTokens: string[]
): Promise<void> => {
  if (deviceTokens.length === 0) return
  const placeholders = deviceTokens.map(() => "?").join(", ")
  await db
    .prepare(
      `UPDATE push_devices SET last_pushed_at = datetime('now'), updated_at = datetime('now') WHERE household_id = ? AND device_token IN (${placeholders})`
    )
    .bind(householdId, ...deviceTokens)
    .run()
}

export const DEFAULT_MEMORY_SUBJECT_KEY = "elder"
export const MAX_PERSONAL_MEMORIES = 15
export const MAX_PERSONAL_MEMORY_TOPIC_LENGTH = 32
export const MAX_PERSONAL_MEMORY_SUMMARY_LENGTH = 120
export const MAX_PERSONAL_MEMORY_HOOK_LENGTH = 80
const MEMORY_SUBJECT_KEY_REGEX = /^[a-z0-9][a-z0-9_-]{0,31}$/
const MAX_MEMORY_CAS_ATTEMPTS = 4

export interface PersonalMemoryItem {
  topic: string
  summary: string
  followUpHook?: string
  updatedAt: string
}

const isValidHouseholdId = (householdId: number): boolean =>
  Number.isInteger(householdId) && householdId >= 1

// 嚴格白名單驗證個人記憶對象識別鍵，防止以 `:`、萬用字元或路徑字元跨戶／跨人污染 config 主鍵。
export const normalizeMemorySubjectKey = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null
  const normalized = raw.trim().toLowerCase()
  return MEMORY_SUBJECT_KEY_REGEX.test(normalized) ? normalized : null
}

// 未提供或空白時退回預設長輩識別鍵 "elder"；一旦有值但格式不合法則回傳 null 讓路由 fail-closed 拒絕。
export const resolveMemorySubjectKey = (raw: unknown): string | null => {
  if (raw === undefined || raw === null) return DEFAULT_MEMORY_SUBJECT_KEY
  if (typeof raw === "string" && raw.trim() === "") return DEFAULT_MEMORY_SUBJECT_KEY
  return normalizeMemorySubjectKey(raw)
}

const personalMemoriesKeyPrefix = (householdId: number): string =>
  `personal_memories:${householdId}:`

const personalMemoriesConfigKey = (householdId: number, subjectKey: string): string =>
  `${personalMemoriesKeyPrefix(householdId)}${subjectKey}`

const personalMemoriesClearGenKey = (householdId: number, subjectKey: string): string =>
  `personal_memories_clear_gen:${householdId}:${subjectKey}`

// 單調遞增的清除世代號：防止管理員下達「清除記憶」時，上一通尚在等待 Gemini 回應的背景萃取把剛清掉的舊對話重新寫回。
export const getPersonalMemoryClearGeneration = async (
  db: D1Database,
  householdId: number,
  subjectKey = DEFAULT_MEMORY_SUBJECT_KEY
): Promise<number> => {
  if (!isValidHouseholdId(householdId)) return 0
  const normalizedSubject = normalizeMemorySubjectKey(subjectKey)
  if (!normalizedSubject) return 0
  const raw = await getConfig(db, personalMemoriesClearGenKey(householdId, normalizedSubject))
  if (!raw) return 0
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0
}

const cleanSingleLineField = (raw: string, maxChars: number): string => {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (!cleaned) return ""
  const chars = [...cleaned]
  return chars.length > maxChars ? chars.slice(0, maxChars).join("").trim() : cleaned
}

const normalizeMemoryTopicKey = (topic: string): string =>
  topic.trim().toLowerCase().replace(/\s+/g, "")

const parseStoredMemoryEntry = (entry: unknown): PersonalMemoryItem | null => {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null
  const rawTopic = Reflect.get(entry, "topic")
  const rawSummary = Reflect.get(entry, "summary")
  const rawHook = Reflect.get(entry, "followUpHook")
  const rawUpdatedAt = Reflect.get(entry, "updatedAt")
  if (typeof rawTopic !== "string" || typeof rawSummary !== "string") return null

  const topic = cleanSingleLineField(rawTopic, MAX_PERSONAL_MEMORY_TOPIC_LENGTH)
  const summary = cleanSingleLineField(rawSummary, MAX_PERSONAL_MEMORY_SUMMARY_LENGTH)
  if (!topic || !summary) return null

  const followUpHook =
    typeof rawHook === "string"
      ? cleanSingleLineField(rawHook, MAX_PERSONAL_MEMORY_HOOK_LENGTH)
      : ""
  const updatedAt =
    typeof rawUpdatedAt === "string" && rawUpdatedAt.trim()
      ? cleanSingleLineField(rawUpdatedAt, 40)
      : "1970-01-01T00:00:00.000Z"

  return followUpHook ? { topic, summary, followUpHook, updatedAt } : { topic, summary, updatedAt }
}

const parsePersonalMemoriesRaw = (raw: string | null): PersonalMemoryItem[] => {
  if (!raw?.trim()) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const items: PersonalMemoryItem[] = []
    for (const entry of parsed) {
      const valid = parseStoredMemoryEntry(entry)
      if (valid) items.push(valid)
    }
    return items
  } catch {
    return []
  }
}

// 依正規化主題去重（新話題覆蓋舊同主題摘要）並按 updatedAt 由新到舊保留上限，避免長期累積撐爆通話提示詞。
export const mergePersonalMemories = (
  existing: readonly PersonalMemoryItem[],
  incoming: readonly PersonalMemoryItem[],
  maxItems = MAX_PERSONAL_MEMORIES
): PersonalMemoryItem[] => {
  const cap = Math.max(1, Math.min(MAX_PERSONAL_MEMORIES, Math.trunc(maxItems)))
  const byTopic = new Map<string, { item: PersonalMemoryItem; order: number }>()
  let order = 0

  const upsert = (candidate: PersonalMemoryItem, isIncoming: boolean) => {
    const valid = parseStoredMemoryEntry(candidate)
    if (!valid) return
    const key = normalizeMemoryTopicKey(valid.topic)
    if (!key) return
    const prev = byTopic.get(key)
    if (!prev || isIncoming || valid.updatedAt >= prev.item.updatedAt) {
      byTopic.set(key, { item: valid, order: ++order })
    }
  }

  for (const item of existing) upsert(item, false)
  for (const item of incoming) upsert(item, true)

  return [...byTopic.values()]
    .sort((a, b) => {
      if (a.item.updatedAt !== b.item.updatedAt) {
        return b.item.updatedAt.localeCompare(a.item.updatedAt)
      }
      return b.order - a.order
    })
    .slice(0, cap)
    .map((entry) => entry.item)
}

export const getPersonalMemories = async (
  db: D1Database,
  householdId: number,
  subjectKey = DEFAULT_MEMORY_SUBJECT_KEY
): Promise<PersonalMemoryItem[]> => {
  if (!isValidHouseholdId(householdId)) return []
  const normalizedSubject = normalizeMemorySubjectKey(subjectKey)
  if (!normalizedSubject) return []
  const raw = await getConfig(db, personalMemoriesConfigKey(householdId, normalizedSubject))
  return mergePersonalMemories([], parsePersonalMemoriesRaw(raw), MAX_PERSONAL_MEMORIES)
}

export const savePersonalMemories = async (
  db: D1Database,
  householdId: number,
  subjectKey: string,
  items: readonly PersonalMemoryItem[]
): Promise<PersonalMemoryItem[]> => {
  if (!isValidHouseholdId(householdId)) {
    throw new Error(`Invalid householdId for personal memories: ${householdId}`)
  }
  const normalizedSubject = normalizeMemorySubjectKey(subjectKey)
  if (!normalizedSubject) {
    throw new Error(`Invalid subjectKey for personal memories: ${String(subjectKey)}`)
  }
  const key = personalMemoriesConfigKey(householdId, normalizedSubject)
  const merged = mergePersonalMemories([], items, MAX_PERSONAL_MEMORIES)
  if (merged.length === 0) {
    await db.prepare("DELETE FROM config WHERE key = ?").bind(key).run()
    return []
  }
  await setConfig(db, key, JSON.stringify(merged))
  return merged
}

// 以 CAS 迴圈讀取並合併新抽取的個人記憶，並可選綁定 expectedClearGeneration 於同一條 SQL 原子比對，
// 確保背景萃取進行中若管理員執行過「清除記憶」，舊通話萃取結果絕不會復活已清除資料。
export const mergeAndSavePersonalMemories = async (
  db: D1Database,
  householdId: number,
  subjectKey: string,
  incoming: readonly PersonalMemoryItem[],
  options: { expectedClearGeneration?: number } = {}
): Promise<PersonalMemoryItem[]> => {
  if (!isValidHouseholdId(householdId)) {
    throw new Error(`Invalid householdId for personal memories: ${householdId}`)
  }
  const normalizedSubject = normalizeMemorySubjectKey(subjectKey)
  if (!normalizedSubject) {
    throw new Error(`Invalid subjectKey for personal memories: ${String(subjectKey)}`)
  }
  if (incoming.length === 0) {
    return getPersonalMemories(db, householdId, normalizedSubject)
  }

  const key = personalMemoriesConfigKey(householdId, normalizedSubject)
  const clearGenKey = personalMemoriesClearGenKey(householdId, normalizedSubject)
  const expectedGen = options.expectedClearGeneration

  for (let attempt = 0; attempt < MAX_MEMORY_CAS_ATTEMPTS; attempt++) {
    if (expectedGen !== undefined) {
      const currentGen = await getPersonalMemoryClearGeneration(db, householdId, normalizedSubject)
      if (currentGen !== expectedGen) return []
    }
    const currentRaw = await getConfig(db, key)
    const currentItems = parsePersonalMemoriesRaw(currentRaw)
    const merged = mergePersonalMemories(currentItems, incoming, MAX_PERSONAL_MEMORIES)
    if (merged.length === 0) return []
    const serialized = JSON.stringify(merged)
    const res =
      expectedGen !== undefined
        ? currentRaw === null
          ? await db
              .prepare(
                `INSERT INTO config (key, value)
                 SELECT ?, ?
                 WHERE NOT EXISTS (SELECT 1 FROM config WHERE key = ?)
                   AND COALESCE((SELECT CAST(value AS INTEGER) FROM config WHERE key = ?), 0) = ?`
              )
              .bind(key, serialized, key, clearGenKey, expectedGen)
              .run()
          : await db
              .prepare(
                `UPDATE config SET value = ?
                 WHERE key = ? AND value = ?
                   AND COALESCE((SELECT CAST(value AS INTEGER) FROM config WHERE key = ?), 0) = ?`
              )
              .bind(serialized, key, currentRaw, clearGenKey, expectedGen)
              .run()
        : currentRaw === null
          ? await db
              .prepare("INSERT OR IGNORE INTO config (key, value) VALUES (?, ?)")
              .bind(key, serialized)
              .run()
          : await db
              .prepare("UPDATE config SET value = ? WHERE key = ? AND value = ?")
              .bind(serialized, key, currentRaw)
              .run()
    if ((res.meta?.changes ?? 0) > 0) return merged
  }

  if (expectedGen !== undefined) {
    const finalGen = await getPersonalMemoryClearGeneration(db, householdId, normalizedSubject)
    if (finalGen !== expectedGen) return []
  }
  const fallbackExisting = await getPersonalMemories(db, householdId, normalizedSubject)
  return savePersonalMemories(
    db,
    householdId,
    normalizedSubject,
    mergePersonalMemories(fallbackExisting, incoming, MAX_PERSONAL_MEMORIES)
  )
}

export const clearPersonalMemories = async (
  db: D1Database,
  householdId: number,
  subjectKey = DEFAULT_MEMORY_SUBJECT_KEY
): Promise<boolean> => {
  if (!isValidHouseholdId(householdId)) {
    throw new Error(`Invalid householdId for personal memories: ${householdId}`)
  }
  const normalizedSubject = normalizeMemorySubjectKey(subjectKey)
  if (!normalizedSubject) {
    throw new Error(`Invalid subjectKey for personal memories: ${String(subjectKey)}`)
  }
  const clearGenKey = personalMemoriesClearGenKey(householdId, normalizedSubject)
  const memKey = personalMemoriesConfigKey(householdId, normalizedSubject)
  // 同一交易內遞增清除世代號並刪除記憶列：即使當下尚無已落盤記憶（首通仍在背景萃取中），也能使飛行中的舊萃取失效。
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO config (key, value) VALUES (?, '1')
         ON CONFLICT(key) DO UPDATE SET value = CAST(COALESCE(CAST(config.value AS INTEGER), 0) + 1 AS TEXT)`
      )
      .bind(clearGenKey),
    db.prepare("DELETE FROM config WHERE key = ?").bind(memKey)
  ])
  return (results[1]?.meta?.changes ?? 0) > 0
}

// 用 B-tree 範圍 `[personal_memories:<id>:, personal_memories:<id>;)` 取代 LIKE，
// 因 `;` (ASCII 59) 緊接在 `:` (ASCII 58) 之後且大於數字 `0`-`9`，絕不誤撈 household 10+ 或受 `_` 萬用字元干擾。
export const listPersonalMemorySubjects = async (
  db: D1Database,
  householdId: number
): Promise<string[]> => {
  if (!isValidHouseholdId(householdId)) return []
  const prefix = personalMemoriesKeyPrefix(householdId)
  const upperExclusive = `personal_memories:${householdId};`
  const rows =
    (
      await db
        .prepare("SELECT key FROM config WHERE key >= ? AND key < ? ORDER BY key ASC")
        .bind(prefix, upperExclusive)
        .all<{ key: string }>()
    ).results ?? []

  const subjects: string[] = []
  for (const row of rows) {
    if (!row.key.startsWith(prefix)) continue
    const subject = normalizeMemorySubjectKey(row.key.slice(prefix.length))
    if (subject) subjects.push(subject)
  }
  return subjects
}

export const ONE_TIME_VOICE_CALL_KEY_PREFIX = "scheduled_voice_call_once:"
// `;` (ASCII 59) 緊接在 `:` (ASCII 58) 之後，搭配 B-tree 範圍查詢可避開 LIKE 萬用字元誤配。
const ONE_TIME_VOICE_CALL_KEY_UPPER = "scheduled_voice_call_once;"
const ONE_TIME_VOICE_CALL_SLOT_REGEX = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]0)$/
const POSITIVE_INT_REGEX = /^[1-9]\d*$/
export const MAX_ONE_TIME_VOICE_CALL_REASON_LENGTH = 80

export interface OneTimeVoiceCallSchedule {
  slotKey: string
  reason: string
  createdAt: string
}

export interface DueOneTimeVoiceCall extends OneTimeVoiceCallSchedule {
  householdId: number
}

const oneTimeVoiceCallConfigKey = (householdId: number): string =>
  `${ONE_TIME_VOICE_CALL_KEY_PREFIX}${householdId}`

// 同時驗證 10 分鐘步進與真實日曆日期，避免 2027-02-30T09:00 這類無效日期卡在排程裡。
export const isValidOneTimeVoiceCallSlotKey = (slotKey: string): boolean => {
  const match = ONE_TIME_VOICE_CALL_SLOT_REGEX.exec(slotKey)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const check = new Date(Date.UTC(year, month - 1, day))
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  )
}

const parseOneTimeVoiceCallRaw = (raw: string | null): OneTimeVoiceCallSchedule | null => {
  if (!raw) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null
  const slotKey = Reflect.get(parsed, "slotKey")
  if (typeof slotKey !== "string" || !isValidOneTimeVoiceCallSlotKey(slotKey)) return null
  const rawReason = Reflect.get(parsed, "reason")
  const reason =
    typeof rawReason === "string"
      ? cleanSingleLineField(rawReason, MAX_ONE_TIME_VOICE_CALL_REASON_LENGTH)
      : ""
  const rawCreatedAt = Reflect.get(parsed, "createdAt")
  const createdAt = typeof rawCreatedAt === "string" ? rawCreatedAt : ""
  return { slotKey, reason, createdAt }
}

export const getOneTimeVoiceCallSchedule = async (
  db: D1Database,
  householdId: number
): Promise<OneTimeVoiceCallSchedule | null> => {
  if (!isValidHouseholdId(householdId)) return null
  const raw = await getConfig(db, oneTimeVoiceCallConfigKey(householdId))
  return parseOneTimeVoiceCallRaw(raw)
}

export const setOneTimeVoiceCallSchedule = async (
  db: D1Database,
  householdId: number,
  schedule: { slotKey: string; reason?: string; createdAt?: string }
): Promise<OneTimeVoiceCallSchedule> => {
  if (!isValidHouseholdId(householdId)) {
    throw new Error(`Invalid householdId for one-time voice call: ${householdId}`)
  }
  if (!isValidOneTimeVoiceCallSlotKey(schedule.slotKey)) {
    throw new Error(`Invalid slotKey for one-time voice call: ${schedule.slotKey}`)
  }
  const entry: OneTimeVoiceCallSchedule = {
    slotKey: schedule.slotKey,
    reason: cleanSingleLineField(schedule.reason ?? "", MAX_ONE_TIME_VOICE_CALL_REASON_LENGTH),
    createdAt: schedule.createdAt ?? new Date().toISOString()
  }
  await setConfig(db, oneTimeVoiceCallConfigKey(householdId), JSON.stringify(entry))
  return entry
}

export const clearOneTimeVoiceCallSchedule = async (
  db: D1Database,
  householdId: number
): Promise<boolean> => {
  if (!isValidHouseholdId(householdId)) {
    throw new Error(`Invalid householdId for one-time voice call: ${householdId}`)
  }
  const res = await db
    .prepare("DELETE FROM config WHERE key = ?")
    .bind(oneTimeVoiceCallConfigKey(householdId))
    .run()
  return (res.meta?.changes ?? 0) > 0
}

// 讀取後連同原始 JSON value 條件刪除，確保併發 Queue 重試最多只有一方消費成功，且不誤刪剛改期的新預約。
export const consumeOneTimeVoiceCallSchedule = async (
  db: D1Database,
  householdId: number,
  expectedSlotKey?: string
): Promise<OneTimeVoiceCallSchedule | null> => {
  if (!isValidHouseholdId(householdId)) return null
  if (expectedSlotKey !== undefined && !isValidOneTimeVoiceCallSlotKey(expectedSlotKey)) {
    return null
  }
  const key = oneTimeVoiceCallConfigKey(householdId)
  const raw = await getConfig(db, key)
  const parsed = parseOneTimeVoiceCallRaw(raw)
  if (!parsed || raw === null) return null
  if (expectedSlotKey !== undefined && parsed.slotKey !== expectedSlotKey) return null
  const res = await db
    .prepare("DELETE FROM config WHERE key = ? AND value = ?")
    .bind(key, raw)
    .run()
  return (res.meta?.changes ?? 0) > 0 ? parsed : null
}

// 以 B-tree 範圍掃描到期的一次性預約來電，遇到損毀 JSON 直接略過，避免單戶壞資料阻斷全站排程。
export const listDueOneTimeVoiceCalls = async (
  db: D1Database,
  currentSlotKey: string
): Promise<DueOneTimeVoiceCall[]> => {
  if (!isValidOneTimeVoiceCallSlotKey(currentSlotKey)) return []
  const rows =
    (
      await db
        .prepare("SELECT key, value FROM config WHERE key >= ? AND key < ? ORDER BY key ASC")
        .bind(ONE_TIME_VOICE_CALL_KEY_PREFIX, ONE_TIME_VOICE_CALL_KEY_UPPER)
        .all<{ key: string; value: string }>()
    ).results ?? []

  const due: DueOneTimeVoiceCall[] = []
  for (const row of rows) {
    if (!row.key.startsWith(ONE_TIME_VOICE_CALL_KEY_PREFIX)) continue
    const suffix = row.key.slice(ONE_TIME_VOICE_CALL_KEY_PREFIX.length)
    if (!POSITIVE_INT_REGEX.test(suffix)) continue
    const householdId = Number(suffix)
    if (!Number.isSafeInteger(householdId) || !isValidHouseholdId(householdId)) continue
    const parsed = parseOneTimeVoiceCallRaw(row.value)
    if (!parsed) continue
    // YYYY-MM-DDTHH:MM 固定零填補寬度，字典序比較即等同台北時間先後。
    if (parsed.slotKey <= currentSlotKey) {
      due.push({ householdId, ...parsed })
    }
  }
  due.sort((a, b) => a.slotKey.localeCompare(b.slotKey) || a.householdId - b.householdId)
  return due
}
