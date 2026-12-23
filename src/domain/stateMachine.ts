import type { SessionState } from "../db/repo"

export type IncomingIntent =
  "DECLINE" | "SKIP" | "ANSWER" | "MUSIC" | "CHAT" | "SUTRA" | "QURAN" | "BIBLE"

export const DECLINE_LABEL = "今天不想回答"
export const SKIP_LABEL = "換一題"
// 新增點歌與聊天按鈕的固定文字標籤，精確匹配時才視為該意圖
export const MUSIC_LABEL = "點歌"
export const CHAT_LABEL = "聊天"
// 「聽經」按鈕固定標籤，用來觸發隨機佛道經典解說病痛智慧
export const SUTRA_LABEL = "🌿 東方智慧"
// 「古蘭經的安慰」按鈕固定標籤，觸發古蘭經經文陪伴（intent 名稱維持 QURAN，不沿用 SUTRA 以區分內容來源）
export const QURAN_LABEL = "🌙 古蘭經的安慰"
// 固定文字讓 LINE 與 Telegram 的快速回覆都能走同一條聖經陪伴流程。
export const BIBLE_LABEL = "✝️ 聖經智慧"

// 分類完全不看內容對不對——語音、貼圖、兩個字都算「有回答」（PLAN.md §4.3）。
// 只有精確符合固定按鈕文字才算婉拒／換題／點歌／聊天／經典陪伴，其餘一律視為回答。
export const classifyIntent = (text: string | undefined): IncomingIntent => {
  // LINE rich menu / quick reply 偶爾會帶前後空白；先 trim，避免按鈕文字掉進一般聊天。
  const normalized = text?.trim()
  if (normalized === DECLINE_LABEL) return "DECLINE"
  if (normalized === SKIP_LABEL) return "SKIP"
  if (normalized === MUSIC_LABEL) return "MUSIC"
  if (normalized === CHAT_LABEL) return "CHAT"
  if (normalized === SUTRA_LABEL) return "SUTRA"
  if (normalized === QURAN_LABEL) return "QURAN"
  if (normalized === BIBLE_LABEL) return "BIBLE"
  return "ANSWER"
}

// 群組裡按鈕可能由家人代按；這些是 bot 功能入口，不是家人信箱轉話。
export const isSharedFeatureIntent = (intent: IncomingIntent): boolean =>
  intent === "MUSIC" ||
  intent === "CHAT" ||
  intent === "SUTRA" ||
  intent === "QURAN" ||
  intent === "BIBLE"

// 純函式，不碰 DB／網路，方便單元測試涵蓋 PLAN.md §5 要求的
// 「出題→回答→追問→完成／婉拒／隔日重置」contract test。
export const nextStateForIncoming = (
  current: SessionState,
  intent: IncomingIntent
): SessionState => {
  // 換題、點歌、聊天、聽經、古蘭經陪伴皆為自主功能，不影響當天每日出題 Session 的進行狀態
  // 這裡需要回傳原本的 state，避免中途去聽經時把今天還沒回答的題目狀態洗掉
  if (
    intent === "SKIP" ||
    intent === "MUSIC" ||
    intent === "CHAT" ||
    intent === "SUTRA" ||
    intent === "QURAN" ||
    intent === "BIBLE"
  )
    return current

  if (intent === "DECLINE") {
    return current === "ASKED" ? "DECLINED" : current
  }

  // intent === "ANSWER"
  switch (current) {
    case "ASKED":
      return "FOLLOWED_UP" // 記錄答案＋送出盲追問是同一步
    case "ANSWERED":
    case "FOLLOWED_UP":
      return "DONE"
    default:
      return current // DONE/DECLINED 之後的訊息不再改變狀態
  }
}
