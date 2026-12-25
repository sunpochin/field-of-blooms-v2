// 檔案用途：負責小花田的對話回覆、語音轉錄、經文陪伴與定時關心訊息生成。
// 所在層：src/domain；協調 Gemini/OpenAI 模型呼叫、每日額度檢查與敏感詞過濾。
// 主要關聯：src/gemini/prompt.ts、src/db/repo.ts、src/domain/dailyFlow.ts 與 src/scheduled/。

import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { callGemini } from "../gemini/client"
import { callOpenAi } from "../openai/client"
import {
  buildChatPrompt,
  buildClosingPrompt,
  buildFollowUpPrompt,
  buildTranscriptionPrompt,
  buildSutraPrompt,
  buildQuranPrompt,
  buildBiblePrompt,
  buildDuolingoCheckInPrompt,
  buildReheGatheringPrompt,
  buildMealCheckInPrompt,
  resolveCaregiverName,
  resolveGatheringPlaceName,
  type ChatTurn,
  type PromptPersonaOptions,
  type WeekdayLabelZh
} from "../gemini/prompt"
import { isReplySafe, SCRIPTURE_MAX_REPLY_LENGTH } from "../privacy/sensitiveFilter"
import { safeLog } from "../privacy/logGuard"
import { pickRandomQuranVerse, type QuranVerse } from "./quranVerses"
import { pickRandomBibleVerse, type BibleVerse } from "./bibleVerses"

export { pickRandomQuranVerse, type QuranVerse }
export { pickRandomBibleVerse, type BibleVerse }

// 動態思考的 token 也算在 maxOutputTokens 裡，設太小會把回覆切在句子中間
// （2026-07-06 實測發生過）。設寬鬆：正常回覆遠用不到，只防極端失控。
const CHAT_MAX_OUTPUT_TOKENS = 8192
const TRANSCRIPT_MAX_OUTPUT_TOKENS = 2048
// 每日句數上限只防 API 失控燒錢，不是用來限制媽媽聊天的——設寬到正常聊不會碰到
const DEFAULT_DAILY_CAP = 300

// 模型偶爾會忽略提示詞；只清掉最前面的稱呼，避免誤傷正文中談到媽媽或老師的內容。
const removeOpeningAddress = (text: string): string =>
  text.replace(/^\s*(?:媽媽|老師)[，、：:\s]+/, "").trim()

// 聊到每日上限後的固定收尾——溫暖但明確，避免無上限燒 API 也避免她熬夜聊天。
export const CAP_MESSAGE = "今天跟老師聊了好多，我好開心 🌼\n我先去休息，明天再繼續聊好嗎？"

const getTextModel = (env: Env): string | undefined => env.GEMINI_TEXT_MODEL
const getAudioModel = (env: Env): string | undefined => env.GEMINI_AUDIO_MODEL

// 經文解釋（心經／古蘭經）專用：有設 OPENAI_API_KEY 就優先用 GPT，沒設就沿用 Gemini。
// Gemini 選項與 key 保留不刪，之後要切回去只要把 OPENAI_API_KEY 清空即可。
const hasExplanationApiKey = (env: Env): boolean =>
  Boolean(env.OPENAI_API_KEY || env.GEMINI_API_KEY)

const callExplanationModel = (
  env: Env,
  prompt: string,
  logLabel: string
): Promise<string | null> =>
  env.OPENAI_API_KEY
    ? callOpenAi(prompt, env.OPENAI_API_KEY, env.OPENAI_TEXT_MODEL, {
        maxOutputTokens: CHAT_MAX_OUTPUT_TOKENS,
        logLabel
      })
    : callGemini(prompt, env.GEMINI_API_KEY!, getTextModel(env), undefined, {
        maxOutputTokens: CHAT_MAX_OUTPUT_TOKENS,
        logLabel
      })

export type ChatMode = "follow_up" | "closing" | "chat"

export interface ChatRequest {
  mode: ChatMode
  momText: string
  question?: string // follow_up 模式：今天的題目
  householdId?: number
}

const toHistory = (rows: repo.ChatTurnRow[]): ChatTurn[] =>
  rows.map((r) => ({ role: r.role, content: r.content }))

// 嚴格隔離每戶人設：只有預設家庭 (1) 才允許退回共用 env 設定，第 2 戶以上讀不到 D1 設定時退回中性預設。
const resolvePromptPersonaOptions = async (
  env: Env,
  db: D1Database,
  householdId: number
): Promise<PromptPersonaOptions> => {
  const settings = await repo.getHouseholdSettings(db, householdId)
  const isDefault = householdId === repo.DEFAULT_HOUSEHOLD_ID
  return {
    caregiverName: settings.caregiverName ?? (isDefault ? env.CAREGIVER_NAME : undefined),
    gatheringPlaceName:
      settings.gatheringPlaceName ?? (isDefault ? env.GATHERING_PLACE_NAME : undefined),
    elderProfileHint: settings.elderProfileHint ?? (isDefault ? env.ELDER_PROFILE_HINT : undefined),
    hasCaregiver: settings.hasCaregiver
  }
}

// 回傳 null 代表「LLM 不可用或輸出不安全」，呼叫端一律退回罐頭句，媽媽永遠會得到回覆。
export const generateMomReply = async (
  env: Env,
  db: D1Database,
  request: ChatRequest
): Promise<string | null> => {
  if (!env.GEMINI_API_KEY) {
    safeLog({ type: "chat_skipped_no_api_key" })
    return null
  }

  const householdId = request.householdId ?? repo.DEFAULT_HOUSEHOLD_ID
  const cap = (await repo.getHouseholdChatDailyCap(db, householdId)) ?? DEFAULT_DAILY_CAP
  const turnsToday = await repo.countMomTurnsToday(db, householdId)
  if (turnsToday >= cap) {
    safeLog({ type: "chat_daily_cap_reached", status: turnsToday })
    return CAP_MESSAGE
  }

  const [history, familyFacts, personaOptions] = await Promise.all([
    repo.getRecentChatTurns(db, householdId).then(toHistory),
    // 長期記憶跟家庭綁定，避免多租戶後把 A 家故事帶進 B 家 prompt。
    repo.getHouseholdFamilyFacts(db, householdId),
    resolvePromptPersonaOptions(env, db, householdId)
  ])
  const prompt =
    request.mode === "follow_up"
      ? buildFollowUpPrompt(
          request.question ?? "",
          request.momText,
          history,
          familyFacts,
          personaOptions
        )
      : request.mode === "closing"
        ? buildClosingPrompt(request.momText, history, familyFacts, personaOptions)
        : buildChatPrompt(history, request.momText, familyFacts, personaOptions)

  // 聊天不關思考（thinkingBudget 留給模型動態決定），回覆品質比省那一點錢重要
  const reply = await callGemini(prompt, env.GEMINI_API_KEY, getTextModel(env), undefined, {
    maxOutputTokens: CHAT_MAX_OUTPUT_TOKENS,
    logLabel: `chat_${request.mode}`
  })

  // 必須先移除開頭稱呼再驗證安全性，避免模型只輸出「老師，」時清除後變成空字串送進 LINE 400
  const cleaned = reply ? removeOpeningAddress(reply) : null
  if (!isReplySafe(cleaned)) {
    if (reply) safeLog({ type: "chat_reply_blocked" })
    return null
  }

  return cleaned
}

// 把媽媽這句話與 bot 的回覆記進短期記憶（罐頭回覆也記，對話脈絡才連得起來）。
export const recordExchange = async (
  db: D1Database,
  momText: string,
  botReply: string,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  await repo.addChatTurn(db, "mom", momText, householdId)
  await repo.addChatTurn(db, "bot", botReply, householdId)
}

const CHUNK_SIZE = 8192

const arrayBufferToBase64 = (buffer: ArrayBuffer): string => {
  const bytes = new Uint8Array(buffer)
  let binary = ""
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE))
  }
  return btoa(binary)
}

export const transcribeVoice = async (
  env: Env,
  bytes: ArrayBuffer,
  mimeType: string
): Promise<string | null> => {
  if (!env.GEMINI_API_KEY) return null

  const transcript = await callGemini(
    buildTranscriptionPrompt(),
    env.GEMINI_API_KEY,
    getAudioModel(env),
    { mimeType, base64Data: arrayBufferToBase64(bytes) },
    // 轉逐字稿是機械任務，關思考換速度
    { maxOutputTokens: TRANSCRIPT_MAX_OUTPUT_TOKENS, logLabel: "transcribe", thinkingBudget: 0 }
  )

  if (!transcript) return null
  const trimmed = transcript.trim()
  if (trimmed.length === 0 || trimmed === "（無法辨識）") return null
  return trimmed
}

// 預先定義的佛教與道教經典清單。包含法華三部經、心經、金剛經、道德經等。
// 選擇在此以常數定義，是為了保持架構單純，避免為了一個固定的靜態列表去修改 D1 database schema。
const SUTRAS = [
  "《般若波羅蜜多心經》（心經）",
  "《金剛般若波羅蜜經》（金剛經）",
  "《妙法蓮華經》",
  "《無量義經》",
  "《觀普賢菩薩行法經》",
  "《道德經》",
  "《南華真經》（莊子）",
  "《六祖大師法寶壇經》（六祖壇經）",
  "《太上老君說常清靜經》（清靜經）",
  "《佛說阿彌陀經》（阿彌陀經）"
]

// 隨機抽選一部經典名稱
export const pickRandomSutra = (): string => {
  const index = Math.floor(Math.random() * SUTRAS.length)
  return SUTRAS[index]!
}

// 調用 Gemini Flash 生成媽媽看得懂的經典生老病死智慧解釋。
// 設有每日額度上限檢查以控制 API 成本，並提供溫馨保底回覆以防 API 異常。
export const generateSutraReply = async (
  env: Env,
  db: D1Database,
  sutraName: string,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<string> => {
  if (!hasExplanationApiKey(env)) {
    safeLog({ type: "sutra_skipped_no_api_key" })
    return "今天想跟媽媽分享經典的智慧，但小花田的腦袋突然有點迷糊，我們晚點再聊好嗎？ 🌼"
  }

  // 檢查每日對話上限，防止按鈕被連續點擊或失控時導致 API 費用飆高
  const cap = (await repo.getHouseholdChatDailyCap(db, householdId)) ?? DEFAULT_DAILY_CAP
  const turnsToday = await repo.countMomTurnsToday(db, householdId)
  if (turnsToday >= cap) {
    safeLog({ type: "sutra_daily_cap_reached", status: turnsToday })
    return CAP_MESSAGE
  }

  const [familyFacts, personaOptions] = await Promise.all([
    repo.getHouseholdFamilyFacts(db, householdId),
    resolvePromptPersonaOptions(env, db, householdId)
  ])
  const prompt = buildSutraPrompt(sutraName, familyFacts, personaOptions)

  const reply = await callExplanationModel(env, prompt, "sutra_explanation")

  // 先清除開頭稱呼再以經文專用字數上限檢查，避免 2 倍長經文與雙語譯文超過 500 字遭誤殺
  const cleaned = reply ? removeOpeningAddress(reply) : null
  // 如果 Gemini 回傳空值，或是內容被敏感詞過濾器擋下來，則提供保底的暖心安慰話語
  if (!isReplySafe(cleaned, SCRIPTURE_MAX_REPLY_LENGTH)) {
    if (reply) safeLog({ type: "sutra_reply_blocked" })
    // 為避免保底回覆也帶回被移除的開頭稱呼，直接從安慰內容開始。
    return `生命就像四季的變化，春生夏長，秋收冬藏，每一階段都有它的美好與平靜。今天我們放輕鬆，喝口水休息一下喔 🌼`
  }

  return cleaned
}

// 調用 Gemini Flash，用固定經文庫中選出的《古蘭經》經文陪伴媽媽。
// 結構比照 generateSutraReply：一樣有每日額度上限檢查與保底回覆，避免 API 異常時她收不到任何回應。
export const generateQuranReply = async (
  env: Env,
  db: D1Database,
  verse: QuranVerse,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<string> => {
  if (!hasExplanationApiKey(env)) {
    safeLog({ type: "quran_skipped_no_api_key" })
    return "今天想跟媽媽分享一段古蘭經的話，但小花田的腦袋突然有點迷糊，我們晚點再聊好嗎？ 🌼"
  }

  // 檢查每日對話上限，防止按鈕被連續點擊或失控時導致 API 費用飆高
  const cap = (await repo.getHouseholdChatDailyCap(db, householdId)) ?? DEFAULT_DAILY_CAP
  const turnsToday = await repo.countMomTurnsToday(db, householdId)
  if (turnsToday >= cap) {
    safeLog({ type: "quran_daily_cap_reached", status: turnsToday })
    return CAP_MESSAGE
  }

  const [familyFacts, personaOptions] = await Promise.all([
    repo.getHouseholdFamilyFacts(db, householdId),
    resolvePromptPersonaOptions(env, db, householdId)
  ])
  const prompt = buildQuranPrompt(verse, familyFacts, personaOptions)

  const reply = await callExplanationModel(env, prompt, "quran_explanation")

  // 先清除開頭稱呼再以經文專用字數上限檢查，避免章節＋中印譯文＋解釋超過 500 字遭誤殺
  const cleaned = reply ? removeOpeningAddress(reply) : null
  // 如果 Gemini 回傳空值，或是內容被敏感詞過濾器擋下來，則提供保底的暖心安慰話語
  if (!isReplySafe(cleaned, SCRIPTURE_MAX_REPLY_LENGTH)) {
    if (reply) safeLog({ type: "quran_reply_blocked" })
    // 為避免保底回覆也帶回被移除的開頭稱呼，直接從陪伴內容開始。
    return `不論今天心裡有什麼擔心，您都不是一個人在承受，身邊一直有人陪著您、聽您說話。我們慢慢來，喝口水休息一下喔 🌼`
  }

  return cleaned
}

// 結構與其他經文按鈕一致，讓額度、防敏感詞與故障時的照顧品質不因信仰來源而不同。
export const generateBibleReply = async (
  env: Env,
  db: D1Database,
  verse: BibleVerse,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<string> => {
  if (!hasExplanationApiKey(env)) {
    safeLog({ type: "bible_skipped_no_api_key" })
    return "今天想跟媽媽分享聖經裡的一句話，但小花田的腦袋突然有點迷糊，我們晚點再聊好嗎？ 🌼"
  }

  // 兩個查詢互不依賴；並行查完才不會讓長輩多等一次資料庫往返。
  const [configuredCap, turnsToday] = await Promise.all([
    repo.getHouseholdChatDailyCap(db, householdId),
    repo.countMomTurnsToday(db, householdId)
  ])
  const cap = configuredCap ?? DEFAULT_DAILY_CAP
  if (turnsToday >= cap) {
    safeLog({ type: "bible_daily_cap_reached", status: turnsToday })
    return CAP_MESSAGE
  }

  const [familyFacts, personaOptions] = await Promise.all([
    repo.getHouseholdFamilyFacts(db, householdId),
    resolvePromptPersonaOptions(env, db, householdId)
  ])
  const reply = await callExplanationModel(
    env,
    buildBiblePrompt(verse, familyFacts, personaOptions),
    "bible_explanation"
  )

  // 先清除開頭稱呼再以經文專用字數上限檢查，避免 2 倍長聖經經文與解釋超過 500 字遭誤殺
  const cleaned = reply ? removeOpeningAddress(reply) : null
  if (!isReplySafe(cleaned, SCRIPTURE_MAX_REPLY_LENGTH)) {
    if (reply) safeLog({ type: "bible_reply_blocked" })
    // 為避免保底回覆也帶回被移除的開頭稱呼，直接從安慰內容開始。
    return "累了、害怕了都可以說出來，您不需要一個人撐著。今天先慢慢休息，身邊一直有人陪著您 🌼"
  }

  return cleaned
}

// 定時主動關心長輩 Duolingo 學英文進度；有看護的家庭可提醒請看護協助切換印尼文，無看護家庭則聚焦純英文互動。
const buildDuolingoHookHints = (
  caregiverName: string,
  hasCaregiver: boolean
): readonly string[] => {
  if (!hasCaregiver) {
    return [
      "角色反轉當小老師：請她教小花田或家人一個今天在 Duolingo 看到的英文單字，並邀請她直接用語音唸出來",
      "輕鬆二選一：問她今天打開 Duolingo 時，覺得『聽聲音跟讀』比較好玩，還是『點字卡配對』比較順手",
      "綠色小貓頭鷹趣味故事：問那隻綠色小貓頭鷹今天有沒有來報到、今天過了幾關，還是看兩眼就先休息了",
      "生活日常聯想：問今天 Duolingo 有沒有教到跟『吃東西』或『打招呼』有關的英文句子，隨便講一個印象最深的就好",
      "難易心情分享：問她今天的題目覺得輕鬆簡單，還是有一點小挑戰，邀請她按語音聊聊剛剛學到哪裡"
    ]
  }
  return [
    "角色反轉當小老師：請她教小花田或家人一個今天在 Duolingo 看到的英文或印尼文單字，並邀請她直接用語音唸出來",
    "輕鬆二選一：問她今天打開 Duolingo 時，覺得『聽聲音跟讀』比較好玩，還是『點字卡配對』比較順手，也提醒除了英文還可以試試印尼文",
    "綠色小貓頭鷹趣味故事：問那隻綠色小貓頭鷹今天有沒有來報到、今天過了幾關，還是看兩眼就先休息了",
    "生活日常聯想：問今天 Duolingo 有沒有教到跟『吃東西』或『打招呼』有關的英文或印尼文句子，隨便講一個印象最深的就好",
    `和${caregiverName}一起學印尼文：提醒她 Duolingo 除了學英文也可以學印尼文，如果不知道怎麼用英文語系介面學印尼文，可以請${caregiverName}幫忙，順便跟${caregiverName}現學現賣一句`,
    "難易心情分享：問她今天的題目覺得輕鬆簡單，還是有一點小挑戰，邀請她按語音聊聊剛剛學到哪裡",
    `懷舊單字連結：問今天有沒有遇到以前在學校看過、覺得很懷念的英文單字，說一個讓大家猜猜看，也提醒有空可以跟${caregiverName}一起開 Duolingo 學印尼文`
  ]
}

const buildDuolingoFallbackReplies = (
  caregiverName: string,
  hasCaregiver: boolean
): readonly string[] => {
  if (!hasCaregiver) {
    return [
      "今天 Duolingo 裡有沒有出現哪個好玩的英文單字？如果方便的話，教我一個字唸給我聽好不好？ 🌼",
      "Duolingo 那隻綠色小貓頭鷹今天有沒有來找您報到呀？今天玩了幾關呢？ 🌼",
      "今天玩 Duolingo 的時候，覺得是『聽聲音』比較有趣，還是『點字卡』比較順手呀？跟我說說最喜歡哪一個 🌼",
      "今天 Duolingo 有沒有教到跟吃東西或打招呼有關的英文句子？挑一句唸給我聽聽看 🌼",
      "今天的 Duolingo 題目覺得順手嗎？就算還沒打開也沒關係，按個語音跟我聊聊吧 🌼"
    ]
  }
  return [
    `今天 Duolingo 裡有沒有出現哪個好玩的英文單字？對了，除了英文也可以用 Duolingo 學印尼文喔，如果英文介面不會操作，可以請${caregiverName}幫忙，教我一個字唸給我聽好不好？ 🌼`,
    `Duolingo 那隻綠色小貓頭鷹今天有沒有來找您報到呀？除了英文之外也可以試試學印尼文，不會用英文介面切換的話記得請${caregiverName}幫忙喔，今天玩了幾關呢？ 🌼`,
    `今天玩 Duolingo 的時候，覺得是『聽聲音』比較有趣，還是『點字卡』比較順手呀？也可以請${caregiverName}幫忙用 Duolingo 學幾句印尼文，跟我說說最喜歡哪一個 🌼`,
    `今天 Duolingo 有沒有教到跟吃東西或打招呼有關的句子？除了英文也可以學印尼文喔，若英文介面不熟可以請${caregiverName}協助，挑一句唸給我和${caregiverName}聽聽看 🌼`,
    `今天的 Duolingo 題目覺得順手嗎？學英文之餘也可以用它學印尼文，如果不知道怎麼用英文語系學印尼文，隨時可以請${caregiverName}幫忙喔！按個語音跟我分享一下吧 🌼`
  ]
}

export const generateDuolingoCheckIn = async (
  env: Env,
  db: D1Database,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<string> => {
  const personaOptions = await resolvePromptPersonaOptions(env, db, householdId)
  const hasCaregiver = personaOptions.hasCaregiver !== false
  const caregiverName = resolveCaregiverName(personaOptions.caregiverName)
  const fallbackReplies = buildDuolingoFallbackReplies(caregiverName, hasCaregiver)

  if (!hasExplanationApiKey(env)) {
    safeLog({ type: "duolingo_checkin_skipped_no_api_key" })
    return pickRandomItem(fallbackReplies)
  }

  const [configuredCap, turnsToday] = await Promise.all([
    repo.getHouseholdChatDailyCap(db, householdId),
    repo.countMomTurnsToday(db, householdId)
  ])
  const cap = configuredCap ?? DEFAULT_DAILY_CAP
  if (turnsToday >= cap) {
    safeLog({ type: "duolingo_checkin_daily_cap_reached", status: turnsToday })
    return CAP_MESSAGE
  }

  const familyFacts = await repo.getHouseholdFamilyFacts(db, householdId)
  const hookHint = pickRandomItem(buildDuolingoHookHints(caregiverName, hasCaregiver))
  const reply = await callExplanationModel(
    env,
    buildDuolingoCheckInPrompt(hookHint, familyFacts, personaOptions),
    "duolingo_checkin"
  )

  const cleaned = reply ? removeOpeningAddress(reply) : null
  if (!isReplySafe(cleaned)) {
    if (reply) safeLog({ type: "duolingo_checkin_blocked" })
    return pickRandomItem(fallbackReplies)
  }

  return cleaned
}

// 排程早上 8:30 提醒前往社區據點聚會；刻意輪換語氣與保底句，避免每次都像同一句鬧鐘。
const REHE_TONE_HINTS = [
  "輕快有朝氣，像早安打招呼一樣順口提醒",
  "溫柔貼心，提醒她慢慢整理出門、記得喝水",
  "像老朋友約見面一樣開心期待今天的聚會",
  "簡短親切，提醒出門穿舒服的衣服和鞋子"
] as const

const buildReheFallbackReplies = (
  placeName: string,
  caregiverName: string,
  hasCaregiver: boolean
): readonly string[] => {
  const base: readonly string[] = [
    `早安！今天早上要去${placeName}參加聚會喔，慢慢準備出門，祝您今天玩得開心 🌼`,
    `早安呀！提醒您今天早上要去${placeName}參加聚會喔，記得帶瓶水、走路慢慢走 🌼`,
    `天氣不錯的早晨！今天早上要去${placeName}參加聚會喔，跟大家見面聊聊天一定很熱鬧 🌼`
  ]
  if (!hasCaregiver) return base
  return [
    ...base,
    `早安！今天早上要去${placeName}參加聚會喔，跟${caregiverName}一起慢慢出門，祝您有個愉快的一天 🌼`
  ]
}

const pickRandomItem = <T>(items: readonly T[]): T =>
  items[Math.floor(Math.random() * items.length)]!

export const generateReheGatheringReminder = async (
  env: Env,
  db: D1Database,
  weekdayLabel: WeekdayLabelZh,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<string> => {
  const personaOptions = await resolvePromptPersonaOptions(env, db, householdId)
  const hasCaregiver = personaOptions.hasCaregiver !== false
  const caregiverName = resolveCaregiverName(personaOptions.caregiverName)
  const placeName = resolveGatheringPlaceName(personaOptions.gatheringPlaceName)
  const fallbackReplies = buildReheFallbackReplies(placeName, caregiverName, hasCaregiver)

  if (!hasExplanationApiKey(env)) {
    safeLog({ type: "rehe_gathering_skipped_no_api_key" })
    return pickRandomItem(fallbackReplies)
  }

  const [configuredCap, turnsToday] = await Promise.all([
    repo.getHouseholdChatDailyCap(db, householdId),
    repo.countMomTurnsToday(db, householdId)
  ])
  const cap = configuredCap ?? DEFAULT_DAILY_CAP
  if (turnsToday >= cap) {
    safeLog({ type: "rehe_gathering_daily_cap_reached", status: turnsToday })
    // 據點聚會屬於重要行程提醒，達對話額度上限時仍應改用保底句送出提醒，只略過模型呼叫。
    return pickRandomItem(fallbackReplies)
  }

  const familyFacts = await repo.getHouseholdFamilyFacts(db, householdId)
  const toneHint = pickRandomItem(REHE_TONE_HINTS)
  const reply = await callExplanationModel(
    env,
    buildReheGatheringPrompt(weekdayLabel, toneHint, familyFacts, personaOptions),
    "rehe_gathering_reminder"
  )

  const cleaned = reply ? removeOpeningAddress(reply) : null
  if (!isReplySafe(cleaned)) {
    if (reply) safeLog({ type: "rehe_gathering_blocked" })
    return pickRandomItem(fallbackReplies)
  }

  return cleaned
}

// 單純問候今天長輩（與看護）吃什麼；依時段自動調整問法（早餐／午餐／下午點心／晚餐）。
const MEAL_TONE_HINTS = [
  "輕鬆好奇，像家人聊天一樣問問今天吃了什麼",
  "溫暖親切，關心今天胃口好不好",
  "活潑家常，順便聊聊有沒有喜歡的小菜"
] as const

const mealTimeHintForHour = (hour: number): string => {
  if (hour < 11) return "早上，適合問早餐"
  if (hour < 15) return "中午，適合問午餐"
  if (hour < 18) return "下午，適合問中午吃了什麼或晚餐想吃什麼"
  return "晚上，適合問晚餐"
}

const mealFallbackForHour = (
  hour: number,
  caregiverName: string,
  hasCaregiver: boolean
): string => {
  if (!hasCaregiver) {
    if (hour < 11) return "早安！今天早上準備吃什麼早餐呢？慢慢吃喔 🌼"
    if (hour < 15) return "中午到囉！今天準備吃什麼好料呀？ 🌼"
    if (hour < 18) return "下午好！今天中午吃了什麼，還是晚上有想吃的菜色嗎？ 🌼"
    return "晚餐時間到囉！今天晚上吃什麼呢？祝您吃得開心 🌼"
  }
  if (hour < 11) return `早安！今天早上跟${caregiverName}準備吃什麼早餐呢？慢慢吃喔 🌼`
  if (hour < 15) return `中午到囉！今天跟${caregiverName}吃什麼好料呀？ 🌼`
  if (hour < 18) return `下午好！今天中午跟${caregiverName}吃了什麼，還是晚上有想吃的菜色嗎？ 🌼`
  return `晚餐時間到囉！今天晚上跟${caregiverName}吃什麼呢？祝您們吃得開心 🌼`
}

export const generateMealCheckIn = async (
  env: Env,
  db: D1Database,
  hour: number,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<string> => {
  const personaOptions = await resolvePromptPersonaOptions(env, db, householdId)
  const hasCaregiver = personaOptions.hasCaregiver !== false
  const caregiverName = resolveCaregiverName(personaOptions.caregiverName)

  if (!hasExplanationApiKey(env)) {
    safeLog({ type: "meal_checkin_skipped_no_api_key" })
    return mealFallbackForHour(hour, caregiverName, hasCaregiver)
  }

  const [configuredCap, turnsToday] = await Promise.all([
    repo.getHouseholdChatDailyCap(db, householdId),
    repo.countMomTurnsToday(db, householdId)
  ])
  const cap = configuredCap ?? DEFAULT_DAILY_CAP
  if (turnsToday >= cap) {
    safeLog({ type: "meal_checkin_daily_cap_reached", status: turnsToday })
    return CAP_MESSAGE
  }

  const familyFacts = await repo.getHouseholdFamilyFacts(db, householdId)
  const reply = await callExplanationModel(
    env,
    buildMealCheckInPrompt(
      mealTimeHintForHour(hour),
      pickRandomItem(MEAL_TONE_HINTS),
      familyFacts,
      personaOptions
    ),
    "meal_checkin"
  )

  const cleaned = reply ? removeOpeningAddress(reply) : null
  if (!isReplySafe(cleaned)) {
    if (reply) safeLog({ type: "meal_checkin_blocked" })
    return mealFallbackForHour(hour, caregiverName, hasCaregiver)
  }

  return cleaned
}
