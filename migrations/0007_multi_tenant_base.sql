-- 多租戶基礎資料模型（Mode C / TODO 2）。
-- 這版只建立租戶邊界，不改現有 repo 查詢；流程改造留給 TODO 3/4，避免一次改太多造成照護流程中斷。

CREATE TABLE households (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  elder_display_name TEXT NOT NULL,
  persona TEXT,
  family_facts TEXT,
  ask_hour INTEGER NOT NULL DEFAULT 10,
  reminder_enabled INTEGER NOT NULL DEFAULT 0,
  reminder_hour INTEGER NOT NULL DEFAULT 19,
  billing_tier TEXT NOT NULL DEFAULT 'standard',
  paused INTEGER NOT NULL DEFAULT 0,
  chat_daily_cap INTEGER NOT NULL DEFAULT 300,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 先建立預設家庭承接既有單戶資料；不從 env 寫入個資，避免 migration 把秘密或真人識別資訊固化進 schema history。
INSERT INTO households (id, name, elder_display_name, ask_hour, reminder_enabled, reminder_hour, billing_tier, paused, chat_daily_cap)
VALUES (1, '預設家庭', '長輩', 10, 0, 19, 'standard', 0, 300);

CREATE TABLE members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  household_id INTEGER NOT NULL REFERENCES households(id),
  role TEXT NOT NULL,
  label TEXT NOT NULL,
  line_user_id TEXT,
  telegram_chat_id TEXT,
  can_admin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 同一個外部帳號只在同一家庭內唯一；跨家庭重複的防呆會等身份解析重構時依商業規則處理。
CREATE UNIQUE INDEX idx_members_hh_line
  ON members(household_id, line_user_id)
  WHERE line_user_id IS NOT NULL;

CREATE UNIQUE INDEX idx_members_hh_telegram
  ON members(household_id, telegram_chat_id)
  WHERE telegram_chat_id IS NOT NULL;

CREATE INDEX idx_members_line_user_id
  ON members(line_user_id)
  WHERE line_user_id IS NOT NULL;

CREATE INDEX idx_members_telegram_chat_id
  ON members(telegram_chat_id)
  WHERE telegram_chat_id IS NOT NULL;

CREATE TABLE api_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  household_id INTEGER NOT NULL REFERENCES households(id),
  call_type TEXT NOT NULL,
  model TEXT NOT NULL,
  total_tokens INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_api_usage_household_created_at
  ON api_usage(household_id, created_at);

-- SQLite/D1 對 ALTER TABLE + REFERENCES + 非 NULL default 有限制；這裡先用 default 1 保住舊資料，正式 FK 約束留到重建表的階段。
ALTER TABLE sessions ADD COLUMN household_id INTEGER NOT NULL DEFAULT 1;

-- 舊版唯一索引只允許「全系統一天一題」；多租戶後要改成「每戶一天一題」。
DROP INDEX idx_sessions_date;
CREATE UNIQUE INDEX idx_sessions_household_date ON sessions(household_id, date);
CREATE INDEX idx_sessions_household_state ON sessions(household_id, state);

-- 聊天上下文必須跟著家庭隔離；預設 1 是為了讓既有短期聊天記憶在 migration 後仍可讀取。
ALTER TABLE chat_turns ADD COLUMN household_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX idx_chat_turns_household_created_at ON chat_turns(household_id, created_at);
