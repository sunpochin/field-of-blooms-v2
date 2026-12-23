-- 只存互動 metadata，不存回答內容本身（PLAN.md §2.2 e）。

CREATE TABLE prompts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL, -- choice / recall / express / reminisce / teach
  text_zh TEXT NOT NULL,
  follow_up_zh TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  last_sent_at TEXT
);

CREATE TABLE sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL, -- YYYY-MM-DD（台北時區）
  prompt_id INTEGER NOT NULL REFERENCES prompts(id),
  state TEXT NOT NULL DEFAULT 'ASKED', -- ASKED/ANSWERED/FOLLOWED_UP/DONE/DECLINED
  answer_channel TEXT, -- line / telegram
  answer_type TEXT, -- voice / text / sticker / photo
  answer_duration_sec INTEGER,
  reminded_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX idx_sessions_date ON sessions(date);

CREATE TABLE config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT INTO config (key, value) VALUES
  ('ask_hour', '10'),
  ('paused', 'false');
