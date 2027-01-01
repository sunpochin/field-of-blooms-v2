// 檔案用途：定義 Worker 的環境變數、Cloudflare bindings 與排程任務型別。
// 所在層：src/config；提供入口、domain、外部服務轉接層共同使用。
// 主要關聯：wrangler.toml、src/domain/memberDelivery.ts 與各 webhook／排程流程。

// 支援每週摘要、早上 8:30 聚會提醒、白天混雜關心推送、每日 20:10 晚間語音關心來電與一次性預約語音來電
export type HouseholdTaskAction =
  | "sendWeeklyDigest"
  | "sendReheGatheringReminder"
  | "sendDaytimeCheckIn"
  | "sendDailyVoiceCall"
  | "sendOneTimeVoiceCall"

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
  // 即時語音通話房間 Durable Object（處理平板待機響鈴與 Gemini Live 雙向音訊串流）
  VOICE_CALL_ROOM?: DurableObjectNamespace

  LINE_CHANNEL_SECRET: string
  LINE_CHANNEL_ACCESS_TOKEN: string

  // 聊天夥伴模式：缺 API key 時聊天自動退回罐頭句
  GEMINI_API_KEY?: string
  GEMINI_TEXT_MODEL?: string
  GEMINI_AUDIO_MODEL?: string
  GEMINI_TTS_MODEL?: string
  GEMINI_TTS_VOICE?: string
  GEMINI_LIVE_MODEL?: string

  // 客廳平板語音通話頁與 WebSocket 的密碼驗證（未設定時強制 fail-closed 拒收連線）
  VOICE_CALL_TOKEN?: string
  // 單通即時語音通話最長毫秒數硬上限（預設 1200000 = 20 分鐘；搭配滑動視窗壓縮與斷線續接）
  VOICE_CALL_MAX_DURATION_MS?: string
  // 連續無人說話自動掛斷毫秒數（預設 150000 = 2 分 30 秒，僅依真實語音活動重置）
  VOICE_CALL_SILENCE_TIMEOUT_MS?: string
  // 單句說完後等待幾毫秒靜音才接話（預設 2000 = 2 秒，範圍鎖在 500～5000ms，同時套用於 Live 與 Pipeline 模式）
  VOICE_CALL_TURN_SILENCE_MS?: string
  // 語音通話引擎切換："live"（預設，Gemini Multimodal Live）或 "pipeline"（低延遲串流 STT → LLM → TTS）。
  // 在 Phase 0 台國語盲測、TTS 音色核准與實測 P50/P95 延遲達標前，預設必須維持 "live"。
  VOICE_CALL_ENGINE?: string
  // 非 Live 串流語音管線參數（全數選填；未指定時依可用金鑰自動選擇供應商與安全預設值）
  PIPELINE_LLM_MODEL?: string
  PIPELINE_STT_PROVIDER?: string
  PIPELINE_STT_MODEL?: string
  PIPELINE_STT_LANGUAGE?: string
  PIPELINE_TTS_PROVIDER?: string
  PIPELINE_TTS_VOICE?: string
  PIPELINE_TTS_MODEL?: string
  PIPELINE_ACK_TONE_ENABLED?: string
  // 非 Live 串流語音管線外部供應商憑證（皆為 secret；啟用 pipeline 模式時缺對應金鑰一律 fail-closed）
  DEEPGRAM_API_KEY?: string
  AZURE_SPEECH_KEY?: string
  AZURE_SPEECH_REGION?: string
  ELEVENLABS_API_KEY?: string
  ELEVENLABS_VOICE_ID?: string

  // Android FCM HTTP v1 高優先來電推播憑證（皆為 secret，未齊備時安全跳過推播）
  FCM_PROJECT_ID?: string
  FCM_CLIENT_EMAIL?: string
  FCM_PRIVATE_KEY?: string

  // 線上回覆（含經文解釋與排程關心）已統一使用 Gemini；
  // OPENAI_API_KEY / OPENAI_TEXT_MODEL 僅保留供 evals/ 跨模型評測使用。
  OPENAI_API_KEY?: string
  OPENAI_TEXT_MODEL?: string

  MOM_LINE_USER_ID: string
  // 把媽媽與兒子的照護訊息集中送進這個 LINE 群組。
  LINE_GROUP_ID?: string
  MOM_LINE_USER_IDS?: string
  SON_LINE_USER_ID: string

  // 家人信箱額外白名單：兒子永遠內建允許，其他親戚用逗號分隔加進來。
  FAMILY_LINE_USER_IDS?: string

  // 逗號分隔的白名單，兒子專用 admin 指令
  ADMIN_LINE_USER_IDS?: string

  // R2 公開存取網址前綴，例如 https://voice.field-of-blooms.example.com
  VOICE_PUBLIC_BASE_URL?: string

  // 個人化照護稱呼與行程文案參數；為了讓公開 repo 不暴露真人名字、健康細節或固定外出地點，
  // 實際值放在未進版控的 wrangler.toml / .dev.vars，未設定時由 prompt 層退回通用稱呼。
  CAREGIVER_NAME?: string
  GATHERING_PLACE_NAME?: string
  ELDER_PROFILE_HINT?: string
}
