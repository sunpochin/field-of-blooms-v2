// 檔案用途：提供記憶體版 D1 替身（FakeD1）以支援 domain／scheduled／routes 單元測試。
// 所在層：test/testUtils；模擬 repo.ts 使用的 SQLite 樣式與寫入變更數（meta.changes）。
// 主要關聯：src/db/repo.ts 與各 test/ 測試檔。

// 輕量假 D1：只實作 repo.ts 實際用到的那幾種 SQL 樣式，backed by in-memory
// 陣列／Map，用關鍵字比對取代真正的 SQL parser。不是通用 SQL engine，
// 只求讓 domain 層（adminCommands／dailyFlow）能在不碰真正 D1 的情況下被測試。

export interface FakePromptRow {
  id: number
  category: string
  text_zh: string
  follow_up_zh: string
  active: number
  last_sent_at: string | null
  image_url: string | null
}

export interface FakeSessionRow {
  id: number
  household_id: number
  date: string
  prompt_id: number
  state: string
  answer_channel: string | null
  answer_type: string | null
  answer_duration_sec: number | null
  reminded_at: string | null
  created_at: string
}

export interface FakeChatTurnRow {
  id: number
  household_id: number
  role: string
  content: string
  created_at: string
}

export interface FakeHouseholdRow {
  id: number
  ask_hour: number
  family_facts: string | null
  chat_daily_cap: number
  reminder_enabled: number
  reminder_hour: number
  paused: number
  settings_json: string | null
}

export interface FakeMemberRow {
  id: number
  household_id: number
  role: "elder" | "caregiver" | "family"
  label: string
  line_user_id: string | null
  telegram_chat_id: string | null
  can_admin: number
}

export class FakeD1 {
  prompts: FakePromptRow[] = []
  sessions: FakeSessionRow[] = []
  chatTurns: FakeChatTurnRow[] = []
  households: FakeHouseholdRow[] = []
  members: FakeMemberRow[] = []
  config = new Map<string, string>()
  simulateMissingSettingsColumn = false
  private nextPromptId = 1
  private nextSessionId = 1
  private nextChatTurnId = 1

  nextChatTurnRowId(): number {
    return this.nextChatTurnId++
  }

  addPrompt(partial: Partial<FakePromptRow> & { text_zh: string }): FakePromptRow {
    const row: FakePromptRow = {
      id: this.nextPromptId++,
      category: "choice",
      follow_up_zh: "還想再多說一點嗎？",
      active: 1,
      last_sent_at: null,
      image_url: null,
      ...partial
    }
    this.prompts.push(row)
    return row
  }

  addHousehold(partial: Partial<FakeHouseholdRow> = {}): FakeHouseholdRow {
    const row: FakeHouseholdRow = {
      id: this.households.length + 1,
      ask_hour: 10,
      family_facts: null,
      chat_daily_cap: 300,
      reminder_enabled: 0,
      reminder_hour: 19,
      paused: 0,
      settings_json: null,
      ...partial
    }
    this.households.push(row)
    return row
  }

  addMember(
    partial: Partial<FakeMemberRow> & { household_id: number; role: FakeMemberRow["role"] }
  ): FakeMemberRow {
    const row: FakeMemberRow = {
      id: this.members.length + 1,
      label: partial.role,
      line_user_id: null,
      telegram_chat_id: null,
      can_admin: 0,
      ...partial
    }
    this.members.push(row)
    return row
  }

  prepare(sql: string) {
    const normalized = sql.replace(/\s+/g, " ").trim()
    return new FakeStatement(this, normalized)
  }

  nextSessionRowId(): number {
    return this.nextSessionId++
  }
}

class FakeStatement {
  private args: unknown[] = []

  constructor(
    private db: FakeD1,
    private sql: string
  ) {}

  bind(...args: unknown[]): FakeStatement {
    this.args = args
    return this
  }

  async first<T>(): Promise<T | null> {
    return (this.execute() as T) ?? null
  }

  async run(): Promise<{ meta: { last_row_id: number; changes: number } }> {
    const res = this.execute()
    if (res && typeof res === "object" && "changes" in res) {
      return {
        meta: {
          last_row_id: 0,
          changes: (res as { changes: number }).changes
        }
      }
    }
    const lastRowId = res as number | undefined
    return { meta: { last_row_id: lastRowId ?? 0, changes: 1 } }
  }

  async all<T>(): Promise<{ results: T[] }> {
    return { results: (this.execute() as T[]) ?? [] }
  }

  private execute(): unknown {
    const sql = this.sql
    const db = this.db
    const args = this.args

    if (sql.startsWith("SELECT value FROM config")) {
      const value = db.config.get(args[0] as string)
      return value === undefined ? null : { value }
    }

    if (sql.startsWith("SELECT key, value FROM config WHERE key LIKE ?")) {
      const pattern = String(args[0] ?? "")
      const prefix = pattern.endsWith("%") ? pattern.slice(0, -1) : pattern
      const results: Array<{ key: string; value: string }> = []
      for (const [key, value] of db.config.entries()) {
        if (key.startsWith(prefix)) {
          results.push({ key, value })
        }
      }
      return results
    }

    if (
      sql.startsWith("INSERT INTO config") &&
      sql.includes("WHERE config.value != excluded.value")
    ) {
      const key = args[0] as string
      const value = args[1] as string
      if (db.config.get(key) === value) return { changes: 0 }
      db.config.set(key, value)
      return { changes: 1 }
    }

    if (sql.startsWith("INSERT INTO config")) {
      db.config.set(args[0] as string, args[1] as string)
      return undefined
    }

    if (sql.startsWith("DELETE FROM config WHERE key = ? AND value = ?")) {
      const key = args[0] as string
      const value = args[1] as string
      if (db.config.get(key) === value) {
        db.config.delete(key)
        return { changes: 1 }
      }
      return { changes: 0 }
    }

    if (sql.startsWith("DELETE FROM config WHERE key = ?")) {
      const key = args[0] as string
      const existed = db.config.delete(key)
      return { changes: existed ? 1 : 0 }
    }

    if (sql.startsWith("SELECT settings_json FROM households WHERE id = ?")) {
      if (db.simulateMissingSettingsColumn) {
        throw new Error("no such column: settings_json")
      }
      const householdId = args[0] as number
      const household = db.households.find((h) => h.id === householdId)
      return household ? { settings_json: household.settings_json } : null
    }

    if (sql.startsWith("SELECT id, settings_json FROM households WHERE paused = 0")) {
      if (db.simulateMissingSettingsColumn) {
        throw new Error("no such column: settings_json")
      }
      return db.households
        .filter((h) => h.paused === 0)
        .sort((a, b) => a.id - b.id)
        .map((h) => ({ id: h.id, settings_json: h.settings_json }))
    }

    if (sql.startsWith("UPDATE households SET settings_json = ? WHERE id = ?")) {
      if (db.simulateMissingSettingsColumn) {
        throw new Error("no such column: settings_json")
      }
      const [settingsJson, householdId] = args as [string, number]
      const household = db.households.find((h) => h.id === householdId)
      if (!household) return { changes: 0 }
      household.settings_json = settingsJson
      return { changes: 1 }
    }

    if (sql.includes("FROM households") && sql.includes("reminder_enabled = 1")) {
      const hour = args[0] as number
      return db.households
        .filter((h) => h.reminder_enabled === 1 && h.paused === 0 && h.reminder_hour === hour)
        .sort((a, b) => a.id - b.id)
        .map((h) => ({ id: h.id }))
    }

    if (sql.includes("FROM households") && sql.includes("ask_hour = ?")) {
      const hour = args[0] as number
      return db.households
        .filter((h) => h.paused === 0 && h.ask_hour === hour)
        .sort((a, b) => a.id - b.id)
        .map((h) => ({ id: h.id }))
    }

    if (sql.includes("FROM households") && sql.includes("WHERE paused = 0")) {
      return db.households
        .filter((h) => h.paused === 0)
        .sort((a, b) => a.id - b.id)
        .map((h) => ({ id: h.id }))
    }

    if (sql.startsWith("SELECT paused FROM households")) {
      const householdId = args[0] as number
      const household = db.households.find((h) => h.id === householdId)
      return household ? { paused: household.paused } : null
    }

    if (sql.startsWith("SELECT family_facts FROM households")) {
      const householdId = args[0] as number
      const household = db.households.find((h) => h.id === householdId)
      return household ? { family_facts: household.family_facts } : null
    }

    if (sql.startsWith("SELECT chat_daily_cap FROM households")) {
      const householdId = args[0] as number
      const household = db.households.find((h) => h.id === householdId)
      return household ? { chat_daily_cap: household.chat_daily_cap } : null
    }

    if (sql.includes("FROM members") && sql.includes("WHERE household_id = ? AND role = ?")) {
      const [householdId, role] = args as [number, string]
      return db.members.filter((m) => m.household_id === householdId && m.role === role)
    }

    if (sql.includes("FROM members") && sql.includes("WHERE line_user_id = ?")) {
      const senderId = args[0] as string
      return db.members.find((m) => m.line_user_id === senderId) ?? null
    }

    if (sql.includes("FROM members") && sql.includes("WHERE telegram_chat_id = ?")) {
      const senderId = args[0] as string
      return db.members.find((m) => m.telegram_chat_id === senderId) ?? null
    }

    if (sql.startsWith("UPDATE households SET paused")) {
      const [paused, householdId] = args as [number, number]
      const household = db.households.find((h) => h.id === householdId)
      if (household) household.paused = paused
      else db.config.set("paused", paused === 1 ? "true" : "false")
      return undefined
    }

    if (sql.startsWith("UPDATE households SET ask_hour")) {
      const [askHour, householdId] = args as [number, number]
      const household = db.households.find((h) => h.id === householdId)
      if (household) household.ask_hour = askHour
      else db.config.set("ask_hour", String(askHour))
      return undefined
    }

    if (sql.includes("FROM prompts") && sql.includes("ORDER BY RANDOM()")) {
      // 支援根據特定類別（如 music）進行隨機篩選
      if (sql.includes("category = ?")) {
        const category = args[0] as string
        const hasExclude = sql.includes("id != ?")
        const excludeId = hasExclude ? (args[1] as number) : undefined
        const eligible = db.prompts.filter(
          (p) =>
            p.active === 1 &&
            p.category === category &&
            (excludeId === undefined || p.id !== excludeId)
        )
        return eligible[0] ?? null
      }

      const hasExclude = sql.includes("id != ?")
      const cutoff = args[0] as string
      const excludeId = hasExclude ? (args[1] as number) : undefined
      const eligible = db.prompts.filter(
        (p) =>
          p.active === 1 &&
          (p.last_sent_at === null || p.last_sent_at <= cutoff) &&
          (excludeId === undefined || p.id !== excludeId)
      )
      return eligible[0] ?? null
    }

    if (sql.includes("FROM prompts") && sql.includes("ORDER BY last_sent_at ASC")) {
      const hasExclude = sql.includes("id != ?")
      const excludeId = hasExclude ? (args[0] as number) : undefined
      const sorted = [...db.prompts]
        .filter((p) => p.active === 1 && (excludeId === undefined || p.id !== excludeId))
        .sort((a, b) => (a.last_sent_at ?? "").localeCompare(b.last_sent_at ?? ""))
      return sorted[0] ?? null
    }

    if (sql.startsWith("UPDATE prompts SET last_sent_at")) {
      const [lastSentAt, id] = args as [string, number]
      const prompt = db.prompts.find((p) => p.id === id)
      if (prompt) prompt.last_sent_at = lastSentAt
      return undefined
    }

    if (sql.startsWith("SELECT * FROM prompts WHERE id = ?")) {
      const id = args[0] as number
      return db.prompts.find((p) => p.id === id) ?? null
    }

    if (sql.startsWith("INSERT INTO sessions")) {
      const [householdId, date, promptId] =
        args.length === 3 ? (args as [number, string, number]) : [1, ...(args as [string, number])]
      const id = db.nextSessionRowId()
      db.sessions.push({
        id,
        household_id: householdId,
        date,
        prompt_id: promptId,
        state: "ASKED",
        answer_channel: null,
        answer_type: null,
        answer_duration_sec: null,
        reminded_at: null,
        created_at: new Date().toISOString()
      })
      return id
    }

    if (sql.startsWith("SELECT * FROM sessions WHERE household_id = ? AND date = ?")) {
      const [householdId, date] = args as [number, string]
      return db.sessions.find((s) => s.household_id === householdId && s.date === date) ?? null
    }

    if (sql.startsWith("SELECT * FROM sessions WHERE date = ?")) {
      const date = args[0] as string
      return db.sessions.find((s) => s.household_id === 1 && s.date === date) ?? null
    }

    if (sql.startsWith("SELECT * FROM sessions WHERE household_id = ? ORDER BY id DESC")) {
      const householdId = args[0] as number
      return (
        [...db.sessions]
          .filter((s) => s.household_id === householdId)
          .sort((a, b) => b.id - a.id)[0] ?? null
      )
    }

    if (sql.startsWith("UPDATE sessions SET state")) {
      const [state, id] = args as [string, number]
      const session = db.sessions.find((s) => s.id === id)
      if (session) session.state = state
      return undefined
    }

    if (sql.startsWith("UPDATE sessions SET answer_channel")) {
      const [channel, type, duration, id] = args as [string, string, number | null, number]
      const session = db.sessions.find((s) => s.id === id)
      if (session) {
        session.answer_channel = channel
        session.answer_type = type
        session.answer_duration_sec = duration
      }
      return undefined
    }

    if (sql.startsWith("UPDATE sessions SET reminded_at")) {
      const id = args[0] as number
      const session = db.sessions.find((s) => s.id === id)
      if (session) session.reminded_at = new Date().toISOString()
      return undefined
    }

    if (sql.startsWith("UPDATE sessions SET prompt_id")) {
      const [promptId, id] = args as [number, number]
      const session = db.sessions.find((s) => s.id === id)
      if (session) session.prompt_id = promptId
      return undefined
    }

    if (sql.startsWith("INSERT INTO chat_turns")) {
      const [householdId, role, content] =
        args.length === 3 ? (args as [number, string, string]) : [1, ...(args as [string, string])]
      const id = db.nextChatTurnRowId()
      db.chatTurns.push({
        id,
        household_id: householdId,
        role,
        content,
        created_at: new Date().toISOString()
      })
      return id
    }

    if (sql.includes("FROM chat_turns") && sql.includes("ORDER BY id ASC")) {
      const [householdId, limit] =
        args.length === 2 ? (args as [number, number]) : [1, args[0] as number]
      const cutoff = Date.now() - 24 * 60 * 60 * 1000
      const recent = db.chatTurns
        .filter((t) => t.household_id === householdId && new Date(t.created_at).getTime() >= cutoff)
        .sort((a, b) => b.id - a.id)
        .slice(0, limit)
        .sort((a, b) => a.id - b.id)
      return recent
    }

    if (sql.includes("COUNT(*) AS n FROM chat_turns")) {
      const householdId = args.length > 0 ? (args[0] as number) : 1
      const cutoff = Date.now() - 24 * 60 * 60 * 1000
      const n = db.chatTurns.filter(
        (t) =>
          t.household_id === householdId &&
          t.role === "mom" &&
          new Date(t.created_at).getTime() >= cutoff
      ).length
      return { n }
    }

    if (sql.startsWith("DELETE FROM chat_turns")) {
      const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000
      db.chatTurns = db.chatTurns.filter((t) => new Date(t.created_at).getTime() >= cutoff)
      return undefined
    }

    if (sql.includes("COUNT(*) AS total_days")) {
      const [householdId, sinceDate] =
        args.length === 2 ? (args as [number, string]) : [1, args[0] as string]
      const inWindow = db.sessions.filter(
        (s) => s.household_id === householdId && s.date >= sinceDate
      )
      const answered = inWindow.filter((s) => ["ANSWERED", "FOLLOWED_UP", "DONE"].includes(s.state))
      const declined = inWindow.filter((s) => s.state === "DECLINED")
      const voiceDurations = inWindow
        .filter((s) => s.answer_type === "voice" && s.answer_duration_sec !== null)
        .map((s) => s.answer_duration_sec as number)
      const avg = voiceDurations.length
        ? voiceDurations.reduce((sum, v) => sum + v, 0) / voiceDurations.length
        : null
      return {
        total_days: inWindow.length,
        answered_days: answered.length,
        declined_days: declined.length,
        avg_voice_duration_sec: avg
      }
    }

    throw new Error(`FakeD1: unrecognized SQL: ${sql}`)
  }
}
