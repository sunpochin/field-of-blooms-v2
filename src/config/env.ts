// 檔案用途：定義 Worker 的環境變數、Cloudflare bindings 與排程任務型別。
// 所在層：src/config；提供入口、domain、外部服務轉接層共同使用。
// 主要關聯：wrangler.toml、src/domain/memberDelivery.ts 與各 webhook／排程流程。

// 支援每週摘要、早上 8:30 聚會提醒、白天混雜關心推送（保留舊動作型別以相容尚未消費的舊隊列任務）
export type HouseholdTaskAction =
  | "sendWeeklyDigest"
  | "sendBibleWisdom"
  | "sendQuranWisdom"
  | "sendDuolingoCheckIn"
  | "sendReheGatheringReminder"
  | "sendDaytimeCheckIn"

export type TaskQueueMessage =
  | {
      action: HouseholdTaskAction
      householdId: number
      hour?: number
      // 以排程時間點標記該次派送（YYYY-MM-DDTHH:MM），供 consumer 做冪等去重，避免重試或 cron 重送時洗版。
      slotKey?: string
    }
  | {
      action: "purgeOldChatTurns"
    }

export interface Env {
  DB: D1Database
  TASK_QUEUE?: Queue<TaskQueueMessage>
  // R2 開通前暫時可缺；缺的時候語音轉送退化成文字通知（見 voice/forward.ts）
  VOICE_BUCKET?: R2Bucket

  LINE_CHANNEL_SECRET: string
  LINE_CHANNEL_ACCESS_TOKEN: string

  TELEGRAM_BOT_TOKEN: string
  TELEGRAM_WEBHOOK_SECRET: string
  // 暫停期間只停發送，不刪除 Telegram 設定，方便驗證 LINE 後一鍵恢復。
  TELEGRAM_NOTIFICATIONS_ENABLED?: string

  // 聊天夥伴模式（PLAN.md §7.5）：缺 API key 時聊天自動退回罐頭句
  GEMINI_API_KEY?: string
  GEMINI_TEXT_MODEL?: string
  GEMINI_AUDIO_MODEL?: string
  GEMINI_TTS_MODEL?: string
  GEMINI_TTS_VOICE?: string

  // 經文解釋（心經／古蘭經按鈕）備援模型。有設定 OPENAI_API_KEY 時優先用 GPT，
  // 沒設定就沿用 Gemini（GEMINI_TEXT_MODEL）——兩個選項都保留，靠是否設 key 切換。
  OPENAI_API_KEY?: string
  OPENAI_TEXT_MODEL?: string

  MOM_LINE_USER_ID: string
  // 暫停 Telegram 主動通知時，改把媽媽與兒子的照護訊息集中送進這個 LINE 群組。
  LINE_GROUP_ID?: string
  MOM_LINE_USER_IDS?: string
  MOM_TELEGRAM_CHAT_ID: string
  SON_LINE_USER_ID: string
  SON_TELEGRAM_CHAT_ID: string

  // 家人信箱額外白名單：兒子永遠內建允許，其他親戚用逗號分隔加進來。
  FAMILY_LINE_USER_IDS?: string
  FAMILY_TELEGRAM_CHAT_IDS?: string

  // 逗號分隔的白名單，兒子專用 admin 指令
  ADMIN_LINE_USER_IDS?: string
  ADMIN_TELEGRAM_CHAT_IDS?: string

  // R2 公開存取網址前綴，例如 https://voice.field-of-blooms.example.com
  VOICE_PUBLIC_BASE_URL?: string

  // 個人化照護稱呼與行程文案參數；為了讓公開 repo 不暴露真人名字、健康細節或固定外出地點，
  // 實際值放在未進版控的 wrangler.toml / .dev.vars，未設定時由 prompt 層退回通用稱呼。
  CAREGIVER_NAME?: string
  GATHERING_PLACE_NAME?: string
  ELDER_PROFILE_HINT?: string

  // 音箱形態 spike（PROGRESS.md 終極型態）的 device API 簽章 secret。
  // 未設定時 /speaker/v1/turn 直接回 404（fail-closed，端點等於不存在）。
  SPEAKER_DEVICE_SECRET?: string
}
