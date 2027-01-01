// 檔案用途：於語音通話結束後從本通逐字稿安全萃取值得下次延續的個人日常話題，並套用敏感詞、紅旗求救詞與家庭避開主題雙重過濾。
// 所在層：src/domain；由 VoiceCallRoom 在通話掛斷後非同步呼叫，寫入按 (householdId, subjectKey) 隔離的 D1 config 個人記憶。
// 主要關聯：src/db/repo.ts、src/gemini/client.ts、src/privacy/sensitiveFilter.ts 與 src/privacy/logGuard.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { callGemini } from "../gemini/client"
import type { ChatTurn } from "../gemini/prompt"
import { safeLog } from "../privacy/logGuard"
import { containsBlockedWord, detectElderDistressSignal } from "../privacy/sensitiveFilter"

const DEFAULT_EXTRACTION_MODEL = "gemini-2.5-flash-lite"
const MIN_USER_CHARS_FOR_EXTRACTION = 10
const MAX_EXTRACTED_ITEMS_PER_CALL = 4
const MAX_TRANSCRIPT_TURNS_FOR_EXTRACTION = 40
const MAX_EXTRACTION_OUTPUT_TOKENS = 512

// 記憶回寫與下次通話切入點同樣禁止出現考問語氣，避免模型把「還記得嗎」塞進 followUpHook。
const MEMORY_QUIZ_PHRASES = [
  "還記得",
  "記不記得",
  "記得上次",
  "忘了嗎",
  "忘記了嗎",
  "考考你",
  "考考妳",
  "考考您"
] as const

export type PersonalMemoryExtractionStatus =
  | "saved"
  | "no_memories"
  | "skipped_cleared"
  | "skipped_invalid_target"
  | "skipped_no_api_key"
  | "skipped_distress"
  | "skipped_too_short"
  | "extract_failed"

export interface ExtractPersonalMemoriesResult {
  status: PersonalMemoryExtractionStatus
  savedCount: number
  totalCount: number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const cleanMemoryField = (raw: string, maxChars: number): string => {
  // 預先剝除控制字元、Markdown 強調符號與多餘空白，確保後續注入語音系統提示詞時不會污染規則排版。
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/[*`#_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
  if (!cleaned) return ""
  const chars = [...cleaned]
  return chars.length > maxChars ? chars.slice(0, maxChars).join("").trim() : cleaned
}

const normalizeAvoidTopics = (avoidTopics: readonly string[] = []): string[] =>
  avoidTopics
    .map((topic) =>
      topic
        .replace(/[\u0000-\u001f\u007f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase()
    )
    .filter(Boolean)

const matchesAnyAvoidTopic = (text: string, normalizedAvoidTopics: readonly string[]): boolean => {
  if (normalizedAvoidTopics.length === 0) return false
  const lower = text.toLowerCase()
  return normalizedAvoidTopics.some((topic) => lower.includes(topic))
}

const containsMemoryQuizPhrase = (text: string): boolean =>
  MEMORY_QUIZ_PHRASES.some((phrase) => text.includes(phrase))

const violatesMemorySafety = (text: string, normalizedAvoidTopics: readonly string[]): boolean =>
  containsBlockedWord(text) ||
  detectElderDistressSignal(text) !== null ||
  containsMemoryQuizPhrase(text) ||
  matchesAnyAvoidTopic(text, normalizedAvoidTopics)

// 先對完整原始字串做安全檢查、截斷後再驗一次，防止敏感詞剛好落在截斷邊界或重組後才浮現。
export const sanitizePersonalMemoryItem = (
  candidate: unknown,
  options: { avoidTopics?: readonly string[]; nowIso?: string } = {}
): repo.PersonalMemoryItem | null => {
  if (!isRecord(candidate)) return null
  const rawTopic = Reflect.get(candidate, "topic")
  const rawSummary = Reflect.get(candidate, "summary")
  const rawHook = Reflect.get(candidate, "followUpHook")
  const rawUpdatedAt = Reflect.get(candidate, "updatedAt")
  if (typeof rawTopic !== "string" || typeof rawSummary !== "string") return null

  const normalizedAvoid = normalizeAvoidTopics(options.avoidTopics)
  const rawHookStr = typeof rawHook === "string" ? rawHook : ""
  if (
    violatesMemorySafety(rawTopic, normalizedAvoid) ||
    violatesMemorySafety(rawSummary, normalizedAvoid) ||
    (rawHookStr && violatesMemorySafety(rawHookStr, normalizedAvoid))
  ) {
    return null
  }

  const topic = cleanMemoryField(rawTopic, repo.MAX_PERSONAL_MEMORY_TOPIC_LENGTH)
  const summary = cleanMemoryField(rawSummary, repo.MAX_PERSONAL_MEMORY_SUMMARY_LENGTH)
  const followUpHook = rawHookStr
    ? cleanMemoryField(rawHookStr, repo.MAX_PERSONAL_MEMORY_HOOK_LENGTH)
    : ""
  if (!topic || !summary) return null

  if (
    violatesMemorySafety(topic, normalizedAvoid) ||
    violatesMemorySafety(summary, normalizedAvoid) ||
    (followUpHook && violatesMemorySafety(followUpHook, normalizedAvoid))
  ) {
    return null
  }

  const updatedAt =
    typeof rawUpdatedAt === "string" && rawUpdatedAt.trim()
      ? cleanMemoryField(rawUpdatedAt, 40)
      : (options.nowIso ?? new Date().toISOString())

  return followUpHook ? { topic, summary, followUpHook, updatedAt } : { topic, summary, updatedAt }
}

const stripOptionalJsonFence = (raw: string): string => {
  const trimmed = raw.trim()
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)
  return fenceMatch?.[1]?.trim() ?? trimmed
}

export const parseExtractedMemoriesJson = (
  rawText: string | null,
  options: { avoidTopics?: readonly string[]; nowIso?: string } = {}
): repo.PersonalMemoryItem[] => {
  if (!rawText?.trim()) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(stripOptionalJsonFence(rawText))
  } catch {
    return []
  }

  let rawList: unknown[] | null = null
  if (Array.isArray(parsed)) {
    rawList = parsed
  } else if (isRecord(parsed)) {
    const memoriesProp = Reflect.get(parsed, "memories")
    if (Array.isArray(memoriesProp)) rawList = memoriesProp
  }
  if (!rawList) return []

  const valid: repo.PersonalMemoryItem[] = []
  for (const entry of rawList) {
    const item = sanitizePersonalMemoryItem(entry, options)
    if (item) valid.push(item)
    if (valid.length >= MAX_EXTRACTED_ITEMS_PER_CALL) break
  }
  return valid
}

export const buildPersonalMemoryExtractionPrompt = (
  turns: readonly ChatTurn[],
  existingMemories: readonly repo.PersonalMemoryItem[] = [],
  avoidTopics: readonly string[] = []
): string => {
  const existingSection =
    existingMemories.length > 0
      ? `\n目前已知的既有話題（若本通有新進展請用相同 topic 更新摘要；若只是重複寒暄則不必重複輸出）：\n${existingMemories
          .slice(0, 8)
          .map((m) => `- ${m.topic}：${m.summary}`)
          .join("\n")}\n`
      : ""

  const avoidSection =
    avoidTopics.length > 0
      ? `\n這戶家庭設定的避開主題（絕對不可記錄或衍生相關話題）：\n${avoidTopics.map((t) => `- ${t}`).join("\n")}\n`
      : ""

  const transcript = turns
    .slice(-MAX_TRANSCRIPT_TURNS_FOR_EXTRACTION)
    .map((t) => `${t.role === "mom" ? "通話者" : "小花田"}：${t.content}`)
    .join("\n")

  return `你是對話記憶整理助手。請根據下方這通電話的對話紀錄，挑選最多 3 個「通話者親口提到、下次打電話時適合像晚輩一樣溫暖順口延續的具體日常話題」。
${existingSection}${avoidSection}
嚴格規則：
1. 只記錄具體且正面的日常題材（例如料理拿手菜、種植花草、以前教書或旅行往事、喜歡的節目、家人趣事、近期期待的小事）。
2. 若整通電話只有打招呼、道別、聽不清楚或沒有具體生活題材，請回傳 {"memories":[]}。
3. 絕對不可記錄任何疾病診斷、身體病痛、吃藥細節、負面情緒評語，也不可出現「失智、退化、認知、記憶力、測驗、還記得嗎、忘了嗎」等字眼。
4. followUpHook 必須寫成自然順口關心的切入方向（例如「上次聽您說陽台九層塔長得好茂盛，這幾天有摘來煎蛋嗎」），絕不可寫成考問句。
5. 只輸出合法 JSON 物件，不要加 Markdown code block 或任何解釋文字，格式固定如下：
{"memories":[{"topic":"12字內簡短主題","summary":"60字內繁體中文具體脈絡","followUpHook":"45字內自然延續切入點"}]}

本通電話紀錄：
${transcript}`
}

// Fail-safe 背景記憶抽取：任何網路逾時、JSON 異常或敏感過濾命中皆靜默攔截並記錄純數值 safeLog，絕不影響掛斷與照護通知。
export const extractAndSavePersonalMemories = async (params: {
  env: Pick<Env, "GEMINI_API_KEY" | "PIPELINE_LLM_MODEL">
  db: D1Database
  householdId: number
  subjectKey?: string
  turns: readonly ChatTurn[]
  avoidTopics?: readonly string[]
  nowIso?: string
}): Promise<ExtractPersonalMemoriesResult> => {
  const { env, db, householdId, turns } = params
  if (!Number.isInteger(householdId) || householdId < 1) {
    return { status: "skipped_invalid_target", savedCount: 0, totalCount: 0 }
  }
  const subjectKey = repo.normalizeMemorySubjectKey(
    params.subjectKey ?? repo.DEFAULT_MEMORY_SUBJECT_KEY
  )
  if (!subjectKey) {
    return { status: "skipped_invalid_target", savedCount: 0, totalCount: 0 }
  }

  // 一旦本通出現跌倒／胸痛等急迫求救訊號，系統已即時私訊照護者，此處直接跳過以免把緊急狀況存成下次閒聊話題。
  if (turns.some((t) => detectElderDistressSignal(t.content) !== null)) {
    return { status: "skipped_distress", savedCount: 0, totalCount: 0 }
  }

  try {
    const settings =
      params.avoidTopics !== undefined ? null : await repo.getHouseholdSettings(db, householdId)
    const avoidTopics = params.avoidTopics ?? settings?.avoidTopics ?? []
    const normalizedAvoid = normalizeAvoidTopics(avoidTopics)

    // 萃取前先剔除含敏感禁詞或家庭避開主題的單句，避免把不想記的題材送進摘要模型。
    const safeTurns = turns
      .map((t) => ({
        role: t.role,
        content: t.content
          .replace(/[\u0000-\u001f\u007f]+/g, " ")
          .replace(/\s+/g, " ")
          .trim()
      }))
      .filter(
        (t) =>
          t.content.length > 0 &&
          !containsBlockedWord(t.content) &&
          !matchesAnyAvoidTopic(t.content, normalizedAvoid)
      )

    const userCharCount = safeTurns
      .filter((t) => t.role === "mom")
      .reduce((sum, t) => sum + [...t.content.replace(/\s+/g, "")].length, 0)
    if (userCharCount < MIN_USER_CHARS_FOR_EXTRACTION) {
      return { status: "skipped_too_short", savedCount: 0, totalCount: 0 }
    }

    const apiKey = env.GEMINI_API_KEY?.trim()
    if (!apiKey) {
      return { status: "skipped_no_api_key", savedCount: 0, totalCount: 0 }
    }

    const [existing, startClearGen] = await Promise.all([
      repo.getPersonalMemories(db, householdId, subjectKey),
      repo.getPersonalMemoryClearGeneration(db, householdId, subjectKey)
    ])
    const prompt = buildPersonalMemoryExtractionPrompt(safeTurns, existing, avoidTopics)
    const model = env.PIPELINE_LLM_MODEL?.trim() || DEFAULT_EXTRACTION_MODEL
    const rawResponse = await callGemini(prompt, apiKey, model, undefined, {
      maxOutputTokens: MAX_EXTRACTION_OUTPUT_TOKENS,
      thinkingBudget: 0,
      logLabel: "personal_memory_extract"
    })
    if (!rawResponse) {
      safeLog({ type: "personal_memory_extract_empty", detail: String(householdId) })
      return { status: "extract_failed", savedCount: 0, totalCount: existing.length }
    }

    const extracted = parseExtractedMemoriesJson(rawResponse, {
      avoidTopics,
      nowIso: params.nowIso
    })
    if (extracted.length === 0) {
      return { status: "no_memories", savedCount: 0, totalCount: existing.length }
    }

    const merged = await repo.mergeAndSavePersonalMemories(db, householdId, subjectKey, extracted, {
      expectedClearGeneration: startClearGen
    })
    if (merged.length === 0) {
      // 萃取等待期間管理員已執行「清除記憶」，放棄本通舊記憶寫入以確保清除語意絕對可靠。
      return { status: "skipped_cleared", savedCount: 0, totalCount: 0 }
    }
    // 僅記錄家庭編號與記憶筆數，嚴禁將任何對話主題或摘要原文寫入日誌。
    safeLog({
      type: "personal_memory_saved",
      status: merged.length,
      detail: `household=${householdId},extracted=${extracted.length}`
    })
    return { status: "saved", savedCount: extracted.length, totalCount: merged.length }
  } catch {
    safeLog({ type: "personal_memory_extract_error", detail: String(householdId) })
    return { status: "extract_failed", savedCount: 0, totalCount: 0 }
  }
}
