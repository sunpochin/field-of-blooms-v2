// 檔案用途：定義語音通話品質回饋的 4 個純標籤、LINE Quick Reply 按鈕、指令解析與統計文字格式化。
// 所在層：src/domain；純函式與常數層，僅處理純標籤與次數統計，不保存對話原文或個資。
// 主要關聯：src/db/repo.ts、src/domain/adminCommands.ts、src/voice/voiceCallRoom.ts 與 src/line/types.ts。

import type { VoiceCallFeedbackStats, VoiceCallFeedbackTag } from "../db/repo"
import { VOICE_CALL_FEEDBACK_TAGS } from "../db/repo"
import type { LineQuickReplyItem } from "../line/types"

export const VOICE_CALL_FEEDBACK_COMMAND_PREFIX = "通話回饋"
// 使用 /s 讓含有換行的異常輸入仍會被攔截，避免漏回 null 後誤流入長輩對話或家人信箱。
const VOICE_CALL_FEEDBACK_COMMAND_PATTERN = /^通話回饋(?:\s+.*)?$/s

export const VOICE_CALL_FEEDBACK_LABELS: Record<VoiceCallFeedbackTag, string> = {
  natural: "👍 聊得自然",
  interrupting: "⚡ 太快搶話",
  bedtime_push: "😴 催睡收尾",
  missed_continuity: "🔁 沒接話題"
}

export const VOICE_CALL_FEEDBACK_QUICK_REPLIES: LineQuickReplyItem[] = VOICE_CALL_FEEDBACK_TAGS.map(
  (tag) => ({
    type: "action",
    action: {
      type: "message",
      label: VOICE_CALL_FEEDBACK_LABELS[tag],
      text: `${VOICE_CALL_FEEDBACK_COMMAND_PREFIX} ${VOICE_CALL_FEEDBACK_LABELS[tag]}`
    }
  })
)

export type ParsedVoiceCallFeedbackCommand =
  | { action: "record"; tag: VoiceCallFeedbackTag }
  | { action: "stats"; days: 7 | 30 }
  | { action: "invalid" }

// 同時支援英文標籤、含 emoji 按鈕文字與無 emoji 中文短標籤，方便照護者點擊或手動輸入。
const FEEDBACK_INPUT_TO_TAG = new Map<string, VoiceCallFeedbackTag>()
for (const tag of VOICE_CALL_FEEDBACK_TAGS) {
  const fullLabel = VOICE_CALL_FEEDBACK_LABELS[tag]
  const plainLabel = fullLabel.replace(/^[^\s]+\s+/, "").trim()
  FEEDBACK_INPUT_TO_TAG.set(tag, tag)
  FEEDBACK_INPUT_TO_TAG.set(fullLabel, tag)
  FEEDBACK_INPUT_TO_TAG.set(plainLabel, tag)
}

export const isVoiceCallFeedbackCommand = (text: string): boolean =>
  VOICE_CALL_FEEDBACK_COMMAND_PATTERN.test(text.trim())

export const parseVoiceCallFeedbackCommand = (
  text: string
): ParsedVoiceCallFeedbackCommand | null => {
  const trimmed = text.trim()
  if (!VOICE_CALL_FEEDBACK_COMMAND_PATTERN.test(trimmed)) return null

  const arg = trimmed.slice(VOICE_CALL_FEEDBACK_COMMAND_PREFIX.length).trim()
  if (arg === "" || arg === "查詢" || arg === "統計" || arg === "7天" || arg === "最近7天") {
    return { action: "stats", days: 7 }
  }
  if (arg === "30天" || arg === "最近30天") {
    return { action: "stats", days: 30 }
  }

  const matchedTag = FEEDBACK_INPUT_TO_TAG.get(arg) ?? FEEDBACK_INPUT_TO_TAG.get(arg.toLowerCase())
  if (matchedTag) {
    return { action: "record", tag: matchedTag }
  }
  return { action: "invalid" }
}

const formatTagCounts = (stats: VoiceCallFeedbackStats): string =>
  VOICE_CALL_FEEDBACK_TAGS.map((tag) => `${VOICE_CALL_FEEDBACK_LABELS[tag]} ${stats[tag]}`).join(
    "、"
  )

export const formatVoiceCallFeedbackSummary = (
  label: string,
  stats: VoiceCallFeedbackStats
): string => {
  if (stats.total === 0) return `${label}尚無通話回饋紀錄。`
  return `${label}通話回饋（共 ${stats.total} 筆／${stats.daysWithFeedback} 天）：${formatTagCounts(stats)}`
}

// 供「最近7天／最近30天」附加摘要使用；尚無回饋時回 null，維持原本回覆版面不洗版。
export const formatVoiceCallFeedbackInline = (stats: VoiceCallFeedbackStats): string | null => {
  if (stats.total === 0) return null
  return `通話回饋（共 ${stats.total} 筆）：${formatTagCounts(stats)}`
}

export const formatVoiceCallFeedbackRecorded = (tag: VoiceCallFeedbackTag): string =>
  `已記下這次通話回饋：「${VOICE_CALL_FEEDBACK_LABELS[tag]}」，謝謝你的回饋（僅記錄純標籤次數，不含對話內容）。`

export const formatVoiceCallFeedbackHelp = (): string =>
  "請選擇以下通話回饋標籤，或查詢統計：通話回饋 👍 聊得自然｜⚡ 太快搶話｜😴 催睡收尾｜🔁 沒接話題｜查詢｜30天"
