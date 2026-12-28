// 檔案用途：以 Node 內建 node:sqlite 載入真實 migrations/*.sql，提供高保真記憶體版 D1 測試替身。
// 所在層：test/testUtils；取代手寫 regex SQL 模擬器，確保單元測試直接驗證真實 SQLite 語法與約束。
// 主要關聯：migrations/*.sql、src/db/repo.ts 與各 test/ 測試檔。

import { readdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite"
import { fileURLToPath } from "node:url"

// Vitest 2 內建的 Vite 5 靜態模組解析清單尚未收錄 node:sqlite，改由 createRequire 動態載入 Node 原生模組。
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: typeof DatabaseSyncType
}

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

// 模組載入時一次性讀取並快取真實 migration SQL，避免每個測試案例重複磁碟 I/O。
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations")
const MIGRATION_SQLS = readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => readFileSync(join(MIGRATIONS_DIR, name), "utf8"))

const toSqliteParams = (params: unknown[]): unknown[] =>
  params.map((v) => (v === undefined ? null : v))

export class FakeD1 {
  private readonly db = new DatabaseSync(":memory:")

  constructor() {
    for (const sql of MIGRATION_SQLS) this.db.exec(sql)
    // 套用真實 schema 後清空 seed，維持單元測試「從空白資料庫開始」的隔離前提。
    this.db.exec(
      "DELETE FROM prompts; DELETE FROM households; DELETE FROM config; DELETE FROM sqlite_sequence;"
    )
  }

  get sessions(): FakeSessionRow[] {
    return this.db.prepare("SELECT * FROM sessions ORDER BY id").all() as FakeSessionRow[]
  }

  get households(): FakeHouseholdRow[] {
    return this.db.prepare("SELECT * FROM households ORDER BY id").all() as FakeHouseholdRow[]
  }

  get chatTurns(): FakeChatTurnRow[] {
    return this.db.prepare("SELECT * FROM chat_turns ORDER BY id").all() as FakeChatTurnRow[]
  }

  get config(): Map<string, string> {
    const rows = this.db.prepare("SELECT key, value FROM config").all() as {
      key: string
      value: string
    }[]
    return new Map(rows.map((r) => [r.key, r.value]))
  }

  addPrompt(partial: Partial<FakePromptRow> & { text_zh: string }): FakePromptRow {
    const res = this.db
      .prepare(
        "INSERT INTO prompts (id, category, text_zh, follow_up_zh, active, last_sent_at, image_url) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        partial.id ?? null,
        partial.category ?? "choice",
        partial.text_zh,
        partial.follow_up_zh ?? "還想再多說一點嗎？",
        partial.active ?? 1,
        partial.last_sent_at ?? null,
        partial.image_url ?? null
      )
    return this.db
      .prepare("SELECT * FROM prompts WHERE id = ?")
      .get(Number(res.lastInsertRowid)) as FakePromptRow
  }

  addHousehold(partial: Partial<FakeHouseholdRow> = {}): FakeHouseholdRow {
    const res = this.db
      .prepare(
        "INSERT INTO households (id, name, elder_display_name, ask_hour, family_facts, chat_daily_cap, reminder_enabled, reminder_hour, paused, settings_json) VALUES (?, '測試家庭', '長輩', ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        partial.id ?? null,
        partial.ask_hour ?? 10,
        partial.family_facts ?? null,
        partial.chat_daily_cap ?? 300,
        partial.reminder_enabled ?? 0,
        partial.reminder_hour ?? 19,
        partial.paused ?? 0,
        partial.settings_json ?? null
      )
    return this.db
      .prepare("SELECT * FROM households WHERE id = ?")
      .get(Number(res.lastInsertRowid)) as FakeHouseholdRow
  }

  addMember(
    partial: Partial<FakeMemberRow> & { household_id: number; role: FakeMemberRow["role"] }
  ): FakeMemberRow {
    const res = this.db
      .prepare(
        "INSERT INTO members (id, household_id, role, label, line_user_id, telegram_chat_id, can_admin) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        partial.id ?? null,
        partial.household_id,
        partial.role,
        partial.label ?? partial.role,
        partial.line_user_id ?? null,
        partial.telegram_chat_id ?? null,
        partial.can_admin ?? 0
      )
    return this.db
      .prepare("SELECT * FROM members WHERE id = ?")
      .get(Number(res.lastInsertRowid)) as FakeMemberRow
  }

  prepare(sql: string) {
    let bound: unknown[] = []
    const stmt = {
      bind: (...params: unknown[]) => {
        bound = toSqliteParams(params)
        return stmt
      },
      first: async <T = Record<string, unknown>>(): Promise<T | null> =>
        (this.db.prepare(sql).get(...bound) as T | undefined) ?? null,
      all: async <T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean }> => ({
        results: this.db.prepare(sql).all(...bound) as T[],
        success: true
      }),
      run: async (): Promise<{
        success: boolean
        meta: { changes: number; last_row_id: number }
      }> => {
        const res = this.db.prepare(sql).run(...bound)
        return {
          success: true,
          meta: { changes: Number(res.changes), last_row_id: Number(res.lastInsertRowid) }
        }
      }
    }
    return stmt
  }

  // 對齊 Cloudflare D1 batch 交易語意：任何一句失敗即整體 ROLLBACK，確保 last_insert_rowid() 與原子寫入在測試中真實生效。
  async batch<T = Record<string, unknown>>(
    statements: Array<{
      run: () => Promise<{ success: boolean; meta: { changes: number; last_row_id: number } }>
    }>
  ): Promise<
    Array<{ success: boolean; results: T[]; meta: { changes: number; last_row_id: number } }>
  > {
    this.db.exec("BEGIN")
    try {
      const results: Array<{
        success: boolean
        results: T[]
        meta: { changes: number; last_row_id: number }
      }> = []
      for (const stmt of statements) {
        const res = await stmt.run()
        results.push({ success: res.success, results: [], meta: res.meta })
      }
      this.db.exec("COMMIT")
      return results
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }
}
