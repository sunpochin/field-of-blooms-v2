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

// 只擋真正失控的長篇（模型出錯時的胡言亂語），不干涉正常聊天的長度。
// 2026-07-06 使用者要求放寬：不要讓媽媽的對話一直被打斷。
const MAX_REPLY_LENGTH = 500

export const isReplySafe = (text: string | null): text is string => {
  if (!text) return false
  const trimmed = text.trim()
  if (trimmed.length === 0) return false
  if (trimmed.length > MAX_REPLY_LENGTH) return false
  return !containsBlockedWord(trimmed)
}
