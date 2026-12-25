// 檔案用途：檢查 LLM 輸出內容是否包含照護敏感字眼或異常超長失控文字。
// 所在層：src/privacy；作為模型回覆送到長輩前的最後一道安全防線。
// 主要關聯：src/domain/chat.ts 與 test/privacy/sensitiveFilter.test.ts。

// LLM 輸出的最後一道防線：即使 prompt 已禁止，模型仍可能說出這些字眼。
// 命中就整句丟棄、退回罐頭回覆——寧可無聊，不可傷人（媽媽有憂鬱症，鐵律級敏感）。
const BLOCKED_WORDS = [
  "失智",
  "癡呆",
  "痴呆",
  "阿茲海默",
  "認知退化",
  "認知障礙",
  "認知測驗",
  "記憶測驗",
  "記憶力退化",
  "憂鬱",
  "抑鬱",
  "躁鬱",
  "精神病",
  "神經病",
  "老人痴",
  "妳忘了嗎",
  "你忘了嗎",
  "妳記錯",
  "你記錯"
]

export const containsBlockedWord = (text: string): boolean =>
  BLOCKED_WORDS.some((word) => text.includes(word))

// 一般聊天與問候維持 500 字上限，只擋模型失控時的胡言亂語。
export const DEFAULT_MAX_REPLY_LENGTH = 500
// 2026-12-19 將經文擴充至約兩倍長且古蘭經同時列出章節、中印雙語譯文與白話解釋，
// 若共用 500 字上限會把正常經文陪伴整段誤殺，因此為經文模式獨立放寬上限。
export const SCRIPTURE_MAX_REPLY_LENGTH = 900

export const isReplySafe = (
  text: string | null,
  maxLength: number = DEFAULT_MAX_REPLY_LENGTH
): text is string => {
  if (!text) return false
  const trimmed = text.trim()
  if (trimmed.length === 0) return false
  if (trimmed.length > maxLength) return false
  return !containsBlockedWord(trimmed)
}
