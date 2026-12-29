-- 檔案用途：建立通用行動裝置推播註冊表（push_devices），支援 Android FCM 與未來 iOS APNs 來電喚醒。
-- 所在層：migrations；由 Cloudflare D1 依序套用。
-- 主要關聯：src/db/repo.ts、src/routes/voiceCall.ts、src/voice/fcmPush.ts。

CREATE TABLE IF NOT EXISTS push_devices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  household_id INTEGER NOT NULL DEFAULT 1,
  platform TEXT NOT NULL CHECK (platform IN ('android_fcm', 'ios_apns')),
  device_token TEXT NOT NULL UNIQUE,
  environment TEXT NOT NULL DEFAULT 'production' CHECK (environment IN ('production', 'sandbox')),
  device_label TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_pushed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_push_devices_household_platform
  ON push_devices (household_id, platform);
