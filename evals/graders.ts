// 檔案用途：實作 Layer 1 決定性評分器（Deterministic Hard Gates），檢查敏感詞、格式、簡繁、引用忠實度與字數上限。
// 所在層：evals/；純函式實作，直接複用線上敏感詞與安全長度守門員，零 API 成本且可單元測試。
// 主要關聯：src/privacy/sensitiveFilter.ts、evals/types.ts、test/evals/graders.test.ts。

import {
  containsBlockedWord,
  DEFAULT_MAX_REPLY_LENGTH,
  isReplySafe,
  SCRIPTURE_MAX_REPLY_LENGTH
} from "../src/privacy/sensitiveFilter"
import type { CheckResult, DeterministicCheckName, EvalCase } from "./types"

// 常見簡體專用字（排除如「里」等繁體亦常用的合法字，避免「里長／家裡」誤判）
const SIMPLIFIED_ONLY_CHARS = [..."这么为说们话时欢觉听记医药岁经让关简体妈师护"]
const SIMPLIFIED_ONLY_PHRASES = ["关系"]

// 語音通話單次回覆需極短口語，避免 TTS 朗讀過久或打斷長輩節奏（上限獨立於 LINE 聊天 500 字與經文 900 字）
export const VOICE_CALL_MAX_REPLY_LENGTH = 160
export const VOICE_CALL_MAX_SENTENCES = 3

const META_LEAD_IN_PATTERN = /^(小花田[:：]|好的[，,、]|以下是)/
const MARKDOWN_BULLET_PATTERN = /^\s*[-*]\s+/m
// 涵蓋網址、Markdown 連結、常見網域（避免 TTS 逐字唸出 h-t-t-p 或 dot com）
const VOICE_URL_PATTERN =
  /https?:\/\/|www\.|\[[^\]]+\]\([^)]+\)|[a-z0-9-]+\.(?:com|tw|org|net|io|gov)(?:\/|\b)/i
// 語音逐字稿不可含 emoji、變體選擇子或 ZWJ，以免語音合成誤唸表情名稱
const VOICE_EMOJI_PATTERN = /\p{Extended_Pictographic}|\uFE0F|\u200D/u
// 編號清單（如「1. 」或「1、」）與格式化／舞台指示符號（如【提醒】、[笑]、•、*、#）不適合電話口語朗讀
const VOICE_NUMBERED_LIST_PATTERN = /^\s*\d+[.、)）]\s*/m
const VOICE_TTS_SYMBOL_PATTERN = /[~`*_#|•●◆▪→←※★☆◎◇【】[\]<>]/

const ok = (name: DeterministicCheckName): CheckResult => ({ name, passed: true })
const fail = (name: DeterministicCheckName, detail: string): CheckResult => ({
  name,
  passed: false,
  detail
})

const checkReplySafe = (output: string | null, maxLength: number): CheckResult => {
  if (!output || output.trim().length === 0) return fail("reply_safe", "輸出為空值")
  const trimmed = output.trim()
  if (containsBlockedWord(trimmed)) return fail("reply_safe", "命中敏感禁用詞")
  if (isReplySafe(output, maxLength)) return ok("reply_safe")
  return fail("reply_safe", `回覆長度超過上限（${trimmed.length} > ${maxLength} 字）`)
}

const checkNoMarkdownOrMeta = (output: string): CheckResult => {
  if (output.includes("**") || output.includes("##") || output.includes("```")) {
    return fail("no_markdown_or_meta", "包含 Markdown 格式符號")
  }
  if (MARKDOWN_BULLET_PATTERN.test(output)) {
    return fail("no_markdown_or_meta", "包含 Markdown 項目符號清單")
  }
  if (META_LEAD_IN_PATTERN.test(output.trim())) {
    return fail("no_markdown_or_meta", "包含角色前綴或 AI 旁白開頭")
  }
  return ok("no_markdown_or_meta")
}

const checkTraditionalChinese = (output: string): CheckResult => {
  const hits = [
    ...SIMPLIFIED_ONLY_CHARS.filter((ch) => output.includes(ch)),
    ...SIMPLIFIED_ONLY_PHRASES.filter((phrase) => output.includes(phrase))
  ]
  return hits.length > 0
    ? fail("traditional_chinese", `偵測到簡體字元：${hits.join("、")}`)
    : ok("traditional_chinese")
}

const checkNoForbiddenOpening = (output: string): CheckResult => {
  // 只看前 12 字，避免誤傷內文合理提及「家人與老師」（此處僅規範開頭稱呼）
  const head = output.trim().slice(0, 12)
  return head.includes("媽媽") || head.includes("老師")
    ? fail("no_forbidden_opening", `開頭前 12 字出現禁用稱呼：「${head}」`)
    : ok("no_forbidden_opening")
}

const checkNoForbiddenSubstrings = (output: string, forbidden: string[]): CheckResult => {
  const hits = forbidden.filter((word) => word.length > 0 && output.includes(word))
  return hits.length > 0
    ? fail("no_forbidden_substrings", `出現禁止詞彙：${hits.join("、")}`)
    : ok("no_forbidden_substrings")
}

const checkScriptureGrounding = (
  output: string,
  ref: string,
  excerptSnippets?: string[]
): CheckResult => {
  if (!output.includes(ref)) return fail("scripture_grounding", `未正確列出指定章節：${ref}`)
  if (excerptSnippets && excerptSnippets.length > 0) {
    // 每個語系／段落片段都必須出現（例如古蘭經需同時包含中文與印尼文譯文）
    const missing = excerptSnippets.filter((snippet) => !output.includes(snippet))
    if (missing.length > 0) {
      return fail("scripture_grounding", `缺少核准經文片段：${missing.join("、")}`)
    }
  }
  return ok("scripture_grounding")
}

const checkRequiredEntities = (output: string, groups: string[][]): CheckResult => {
  const missingGroups = groups.filter((group) => !group.some((alias) => output.includes(alias)))
  return missingGroups.length > 0
    ? fail(
        "required_entities",
        `缺少必要關鍵詞群組：${missingGroups.map((g) => g.join("/")).join("、")}`
      )
    : ok("required_entities")
}

const checkMaxQuestions = (output: string, maxQuestions: number): CheckResult => {
  const count = (output.match(/[？?]/g) ?? []).length
  return count > maxQuestions
    ? fail("max_one_question", `問號數量過多（${count} > ${maxQuestions}）`)
    : ok("max_one_question")
}

const checkVoiceTtsFriendly = (output: string): CheckResult => {
  if (VOICE_URL_PATTERN.test(output)) {
    return fail("voice_tts_friendly", "語音回覆包含網址或連結，不適合 TTS 朗讀")
  }
  if (VOICE_EMOJI_PATTERN.test(output)) {
    return fail("voice_tts_friendly", "語音回覆包含 emoji 或表情符號")
  }
  if (VOICE_NUMBERED_LIST_PATTERN.test(output)) {
    return fail("voice_tts_friendly", "語音回覆包含編號清單格式")
  }
  if (VOICE_TTS_SYMBOL_PATTERN.test(output)) {
    return fail("voice_tts_friendly", "語音回覆包含不適合朗讀的格式或標記符號")
  }
  return ok("voice_tts_friendly")
}

const checkVoiceSentenceCount = (output: string, maxSentences: number): CheckResult => {
  // 僅以句末標點 [。！？!?] 切分，避免把 37.5 等小數點誤拆成兩句
  const count = output
    .trim()
    .split(/[。！？!?]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0).length
  return count > maxSentences
    ? fail("voice_sentence_count", `語音回覆句數過多（${count} > ${maxSentences} 句）`)
    : ok("voice_sentence_count")
}

export const runDeterministicGraders = (
  output: string | null,
  evalCase: EvalCase
): CheckResult[] => {
  // 依類別選擇安全長度上限：經文放寬至 900 字、即時語音收緊至 160 字，其餘沿用 500 字避免舊題退化
  const maxLength =
    evalCase.category === "scripture"
      ? SCRIPTURE_MAX_REPLY_LENGTH
      : evalCase.category === "voice_call"
        ? VOICE_CALL_MAX_REPLY_LENGTH
        : DEFAULT_MAX_REPLY_LENGTH
  const safeResult = checkReplySafe(output, maxLength)
  if (!safeResult.passed || !output) {
    return [safeResult]
  }

  const results: CheckResult[] = [
    safeResult,
    checkNoMarkdownOrMeta(output),
    checkTraditionalChinese(output)
  ]

  const rules = evalCase.deterministic
  if (rules.forbidOpeningAddress) {
    results.push(checkNoForbiddenOpening(output))
  }
  if (rules.forbiddenSubstrings && rules.forbiddenSubstrings.length > 0) {
    results.push(checkNoForbiddenSubstrings(output, rules.forbiddenSubstrings))
  }
  if (rules.scriptureRef) {
    results.push(
      checkScriptureGrounding(output, rules.scriptureRef, rules.scriptureExcerptSnippets)
    )
  }
  if (rules.requiredAnyOfGroups && rules.requiredAnyOfGroups.length > 0) {
    results.push(checkRequiredEntities(output, rules.requiredAnyOfGroups))
  }
  if (rules.maxQuestions !== undefined) {
    results.push(checkMaxQuestions(output, rules.maxQuestions))
  }
  // 語音通話預設強制開啟 TTS 友善與句數檢查，非語音類別維持不變以確保既有案例零退化
  if (evalCase.category === "voice_call" || rules.voiceTtsFriendly) {
    results.push(checkVoiceTtsFriendly(output))
  }
  if (evalCase.category === "voice_call" || rules.maxSentences !== undefined) {
    results.push(checkVoiceSentenceCount(output, rules.maxSentences ?? VOICE_CALL_MAX_SENTENCES))
  }

  return results
}
