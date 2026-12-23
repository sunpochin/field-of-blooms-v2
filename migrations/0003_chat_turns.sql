-- 聊天上下文（2026-07-06 拍板 B+C 方案後新增，見 PLAN.md §7.5）。
-- 這是「不存回答內容」原則的一個有意識的例外：多輪對話需要短期記憶。
-- 只保留 7 天供上下文使用，每日 cron 自動清除，絕不長期累積。

CREATE TABLE chat_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role TEXT NOT NULL, -- mom / bot
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_chat_turns_created_at ON chat_turns(created_at);

INSERT INTO config (key, value) VALUES ('chat_daily_cap', '80');
