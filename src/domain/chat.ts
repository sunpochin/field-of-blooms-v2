// 檔案用途：負責小花田的對話回覆、語音轉錄、經文陪伴與定時關心訊息生成。
// 所在層：src/domain；集中封裝 Gemini/OpenAI 模型呼叫、每日額度檢查與敏感詞過濾管線。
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
  buildWalkCheckInPrompt,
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
import type { SeasonalOpenerContext } from "./weatherContext"

export { pickRandomQuranVerse, type QuranVerse, pickRandomBibleVerse, type BibleVerse }

// 動態思考的 token 也算在 maxOutputTokens 裡，設寬鬆以防回覆被截在半句。
const CHAT_MAX_OUTPUT_TOKENS = 8192
const TRANSCRIPT_MAX_OUTPUT_TOKENS = 2048
const DEFAULT_DAILY_CAP = 300
const CHUNK_SIZE = 8192

export const CAP_MESSAGE = "今天跟老師聊了好多，我好開心 🌼\n我先去休息，明天再繼續聊好嗎？"

export type ChatMode = "follow_up" | "closing" | "chat"

export interface ChatRequest {
  mode: ChatMode
  momText: string
  question?: string
  householdId?: number
}

interface PersonaCtx {
  options: PromptPersonaOptions
  hasCaregiver: boolean
  caregiverName: string
  placeName: string
}

const pickRandom = <T>(items: readonly T[]): T => items[Math.floor(Math.random() * items.length)]!

// 先移除開頭稱呼再驗證安全性，避免模型只輸出「老師，」時清除後變成空字串送進 LINE 觸發 400。
const sanitizeReply = (
  rawReply: string | null,
  blockedLogType: string,
  maxLength?: number
): string | null => {
  const cleaned = rawReply ? rawReply.replace(/^\s*(?:媽媽|老師)[，、：:\s]+/, "").trim() : null
  if (!isReplySafe(cleaned, maxLength)) {
    if (rawReply) safeLog({ type: blockedLogType })
    return null
  }
  return cleaned
}

const callExplanationModel = (env: Env, prompt: string, logLabel: string) =>
  env.OPENAI_API_KEY
    ? callOpenAi(prompt, env.OPENAI_API_KEY, env.OPENAI_TEXT_MODEL, {
        maxOutputTokens: CHAT_MAX_OUTPUT_TOKENS,
        logLabel
      })
    : callGemini(prompt, env.GEMINI_API_KEY!, env.GEMINI_TEXT_MODEL, undefined, {
        maxOutputTokens: CHAT_MAX_OUTPUT_TOKENS,
        logLabel
      })

// 嚴格隔離每戶人設：只有預設家庭 (1) 才允許退回共用 env 設定，第 2 戶以上退回中性預設。
export const loadHouseholdPersonaOptions = async (
  env: Env,
  db: D1Database,
  householdId: number
): Promise<PromptPersonaOptions> => {
  const s = await repo.getHouseholdSettings(db, householdId)
  const isDefault = householdId === repo.DEFAULT_HOUSEHOLD_ID
  return {
    caregiverName: s.caregiverName ?? (isDefault ? env.CAREGIVER_NAME : undefined),
    gatheringPlaceName: s.gatheringPlaceName ?? (isDefault ? env.GATHERING_PLACE_NAME : undefined),
    elderProfileHint: s.elderProfileHint ?? (isDefault ? env.ELDER_PROFILE_HINT : undefined),
    hasCaregiver: s.hasCaregiver,
    // 僅在該戶有設定避開主題時帶入，避免空陣列改變既有 prompt 結構。
    ...(s.avoidTopics.length > 0 ? { avoidTopics: s.avoidTopics } : {})
  }
}

const loadPersona = async (env: Env, db: D1Database, householdId: number): Promise<PersonaCtx> => {
  const options = await loadHouseholdPersonaOptions(env, db, householdId)
  return {
    options,
    hasCaregiver: options.hasCaregiver !== false,
    caregiverName: resolveCaregiverName(options.caregiverName),
    placeName: resolveGatheringPlaceName(options.gatheringPlaceName)
  }
}

const isCapReached = async (db: D1Database, householdId: number, logType: string) => {
  const [configuredCap, turnsToday] = await Promise.all([
    repo.getHouseholdChatDailyCap(db, householdId),
    repo.countMomTurnsToday(db, householdId)
  ])
  if (turnsToday >= (configuredCap ?? DEFAULT_DAILY_CAP)) {
    safeLog({ type: logType, status: turnsToday })
    return true
  }
  return false
}

// 統一經文與排程關心的「金鑰檢查 → 每日額度 → 人設與記憶載入 → 模型呼叫 → 敏感詞防線 → 保底退回」管線。
const runGuardedReply = async (
  env: Env,
  db: D1Database,
  householdId: number,
  spec: {
    prefix: string
    callLabel?: string
    blockedLog?: string
    maxLen?: number
    fallbackOnCap?: boolean
    noKeyFallback?: string
    fallback: string | ((p: PersonaCtx) => string)
    buildPrompt: (facts: string | null, p: PersonaCtx) => string
  }
): Promise<string> => {
  let cached: PersonaCtx | undefined
  const getP = async () => (cached ??= await loadPersona(env, db, householdId))
  const resolveFb = async () =>
    typeof spec.fallback === "string" ? spec.fallback : spec.fallback(await getP())

  if (!env.OPENAI_API_KEY && !env.GEMINI_API_KEY) {
    safeLog({ type: `${spec.prefix}_skipped_no_api_key` })
    return spec.noKeyFallback ?? resolveFb()
  }
  if (await isCapReached(db, householdId, `${spec.prefix}_daily_cap_reached`)) {
    return spec.fallbackOnCap ? resolveFb() : CAP_MESSAGE
  }

  const [facts, p] = await Promise.all([repo.getHouseholdFamilyFacts(db, householdId), getP()])
  const reply = await callExplanationModel(
    env,
    spec.buildPrompt(facts, p),
    spec.callLabel ?? spec.prefix
  )
  return (
    sanitizeReply(reply, spec.blockedLog ?? `${spec.prefix}_blocked`, spec.maxLen) ?? resolveFb()
  )
}

const runScriptureReply = (
  env: Env,
  db: D1Database,
  householdId: number,
  prefix: "sutra" | "quran" | "bible",
  topicZh: string,
  fallback: string,
  buildPrompt: (facts: string | null, options: PromptPersonaOptions) => string
) =>
  runGuardedReply(env, db, householdId, {
    prefix,
    callLabel: `${prefix}_explanation`,
    blockedLog: `${prefix}_reply_blocked`,
    maxLen: SCRIPTURE_MAX_REPLY_LENGTH,
    noKeyFallback: `今天想跟媽媽分享${topicZh}，但小花田的腦袋突然有點迷糊，我們晚點再聊好嗎？ 🌼`,
    fallback,
    buildPrompt: (facts, p) => buildPrompt(facts, p.options)
  })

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
  if (await isCapReached(db, householdId, "chat_daily_cap_reached")) return CAP_MESSAGE

  const [history, facts, p] = await Promise.all([
    repo
      .getRecentChatTurns(db, householdId)
      .then((rows): ChatTurn[] => rows.map((r) => ({ role: r.role, content: r.content }))),
    repo.getHouseholdFamilyFacts(db, householdId),
    loadPersona(env, db, householdId)
  ])
  const prompt =
    request.mode === "follow_up"
      ? buildFollowUpPrompt(request.question ?? "", request.momText, history, facts, p.options)
      : request.mode === "closing"
        ? buildClosingPrompt(request.momText, history, facts, p.options)
        : buildChatPrompt(history, request.momText, facts, p.options)

  const reply = await callGemini(prompt, env.GEMINI_API_KEY, env.GEMINI_TEXT_MODEL, undefined, {
    maxOutputTokens: CHAT_MAX_OUTPUT_TOKENS,
    logLabel: `chat_${request.mode}`
  })
  return sanitizeReply(reply, "chat_reply_blocked")
}

export const recordExchange = async (
  db: D1Database,
  momText: string,
  botReply: string,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  await repo.addChatTurn(db, "mom", momText, householdId)
  await repo.addChatTurn(db, "bot", botReply, householdId)
}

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
    env.GEMINI_AUDIO_MODEL,
    { mimeType, base64Data: arrayBufferToBase64(bytes) },
    { maxOutputTokens: TRANSCRIPT_MAX_OUTPUT_TOKENS, logLabel: "transcribe", thinkingBudget: 0 }
  )
  const trimmed = transcript?.trim()
  return !trimmed || trimmed === "（無法辨識）" ? null : trimmed
}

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
] as const

export const pickRandomSutra = (): string => pickRandom(SUTRAS)

export const generateSutraReply = (
  env: Env,
  db: D1Database,
  sutraName: string,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
) =>
  runScriptureReply(
    env,
    db,
    householdId,
    "sutra",
    "經典的智慧",
    "生命就像四季的變化，春生夏長，秋收冬藏，每一階段都有它的美好與平靜。今天我們放輕鬆，喝口水休息一下喔 🌼",
    (facts, opts) => buildSutraPrompt(sutraName, facts, opts)
  )

export const generateQuranReply = (
  env: Env,
  db: D1Database,
  verse: QuranVerse,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
) =>
  runScriptureReply(
    env,
    db,
    householdId,
    "quran",
    "一段古蘭經的話",
    "不論今天心裡有什麼擔心，您都不是一個人在承受，身邊一直有人陪著您、聽您說話。我們慢慢來，喝口水休息一下喔 🌼",
    (facts, opts) => buildQuranPrompt(verse, facts, opts)
  )

export const generateBibleReply = (
  env: Env,
  db: D1Database,
  verse: BibleVerse,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
) =>
  runScriptureReply(
    env,
    db,
    householdId,
    "bible",
    "聖經裡的一句話",
    "累了、害怕了都可以說出來，您不需要一個人撐著。今天先慢慢休息，身邊一直有人陪著您 🌼",
    (facts, opts) => buildBiblePrompt(verse, facts, opts)
  )

const buildDuolingoHooks = (caregiverName: string, hasCaregiver: boolean): readonly string[] => {
  const langs = hasCaregiver ? "英文或印尼文" : "英文"
  const idTip = hasCaregiver ? "，也提醒除了英文還可以試試印尼文" : ""
  const base = [
    `角色反轉當小老師：請她教小花田或家人一個今天在 Duolingo 看到的${langs}單字，並邀請她直接用語音唸出來`,
    `輕鬆二選一：問她今天打開 Duolingo 時，覺得『聽聲音跟讀』比較好玩，還是『點字卡配對』比較順手${idTip}`,
    "綠色小貓頭鷹趣味故事：問那隻綠色小貓頭鷹今天有沒有來報到、今天過了幾關，還是看兩眼就先休息了",
    `生活日常聯想：問今天 Duolingo 有沒有教到跟『吃東西』或『打招呼』有關的${langs}句子，隨便講一個印象最深的就好`,
    "難易心情分享：問她今天的題目覺得輕鬆簡單，還是有一點小挑戰，邀請她按語音聊聊剛剛學到哪裡"
  ]
  return hasCaregiver
    ? [
        ...base,
        `和${caregiverName}一起學印尼文：提醒她 Duolingo 除了學英文也可以學印尼文，如果不知道怎麼用英文語系介面學印尼文，可以請${caregiverName}幫忙，順便跟${caregiverName}現學現賣一句`,
        `懷舊單字連結：問今天有沒有遇到以前在學校看過、覺得很懷念的英文單字，說一個讓大家猜猜看，也提醒有空可以跟${caregiverName}一起開 Duolingo 學印尼文`
      ]
    : base
}

const pickDuolingoFallback = ({ caregiverName, hasCaregiver }: PersonaCtx): string =>
  pickRandom(
    hasCaregiver
      ? [
          `今天 Duolingo 裡有沒有出現哪個好玩的英文單字？對了，除了英文也可以用 Duolingo 學印尼文喔，如果英文介面不會操作，可以請${caregiverName}幫忙，教我一個字唸給我聽好不好？ 🌼`,
          `Duolingo 那隻綠色小貓頭鷹今天有沒有來找您報到呀？除了英文之外也可以試試學印尼文，不會用英文介面切換的話記得請${caregiverName}幫忙喔，今天玩了幾關呢？ 🌼`,
          `今天玩 Duolingo 的時候，覺得是『聽聲音』比較有趣，還是『點字卡』比較順手呀？也可以請${caregiverName}幫忙用 Duolingo 學幾句印尼文，跟我說說最喜歡哪一個 🌼`,
          `今天 Duolingo 有沒有教到跟吃東西或打招呼有關的句子？除了英文也可以學印尼文喔，若英文介面不熟可以請${caregiverName}協助，挑一句唸給我和${caregiverName}聽聽看 🌼`,
          `今天的 Duolingo 題目覺得順手嗎？學英文之餘也可以用它學印尼文，如果不知道怎麼用英文語系學印尼文，隨時可以請${caregiverName}幫忙喔！按個語音跟我分享一下吧 🌼`
        ]
      : [
          "今天 Duolingo 裡有沒有出現哪個好玩的英文單字？如果方便的話，教我一個字唸給我聽好不好？ 🌼",
          "Duolingo 那隻綠色小貓頭鷹今天有沒有來找您報到呀？今天玩了幾關呢？ 🌼",
          "今天玩 Duolingo 的時候，覺得是『聽聲音』比較有趣，還是『點字卡』比較順手呀？跟我說說最喜歡哪一個 🌼",
          "今天 Duolingo 有沒有教到跟吃東西或打招呼有關的英文句子？挑一句唸給我聽聽看 🌼",
          "今天的 Duolingo 題目覺得順手嗎？就算還沒打開也沒關係，按個語音跟我聊聊吧 🌼"
        ]
  )

// 只在呼叫端提供節氣／天氣開場短句時前綴於保底文案，維持未傳參數時既有回傳與測試不變。
const prependWeatherOpener = (text: string, weather?: SeasonalOpenerContext | null): string => {
  const prefix = weather?.openerPrefix.trim()
  return prefix ? `${prefix}${text}` : text
}

export const generateDuolingoCheckIn = (
  env: Env,
  db: D1Database,
  householdId = repo.DEFAULT_HOUSEHOLD_ID,
  weather?: SeasonalOpenerContext | null
) =>
  runGuardedReply(env, db, householdId, {
    prefix: "duolingo_checkin",
    fallback: (p) => prependWeatherOpener(pickDuolingoFallback(p), weather),
    buildPrompt: (facts, p) =>
      buildDuolingoCheckInPrompt(
        pickRandom(buildDuolingoHooks(p.caregiverName, p.hasCaregiver)),
        facts,
        p.options,
        weather?.promptContext
      )
  })

const REHE_TONE_HINTS = [
  "輕快有朝氣，像早安打招呼一樣順口提醒",
  "溫柔貼心，提醒她慢慢整理出門、記得喝水",
  "像老朋友約見面一樣開心期待今天的聚會",
  "簡短親切，提醒出門穿舒服的衣服和鞋子"
] as const

const pickReheFallback = ({ placeName, caregiverName, hasCaregiver }: PersonaCtx): string =>
  pickRandom([
    `早安！今天早上要去${placeName}參加聚會喔，慢慢準備出門，祝您今天玩得開心 🌼`,
    `早安呀！提醒您今天早上要去${placeName}參加聚會喔，記得帶瓶水、走路慢慢走 🌼`,
    `天氣不錯的早晨！今天早上要去${placeName}參加聚會喔，跟大家見面聊聊天一定很熱鬧 🌼`,
    ...(hasCaregiver
      ? [
          `早安！今天早上要去${placeName}參加聚會喔，跟${caregiverName}一起慢慢出門，祝您有個愉快的一天 🌼`
        ]
      : [])
  ])

export const generateReheGatheringReminder = (
  env: Env,
  db: D1Database,
  weekdayLabel: WeekdayLabelZh,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
) =>
  runGuardedReply(env, db, householdId, {
    prefix: "rehe_gathering",
    callLabel: "rehe_gathering_reminder",
    // 據點聚會屬重要行程提醒，達對話上限時仍改用保底句送出，只略過模型呼叫。
    fallbackOnCap: true,
    fallback: pickReheFallback,
    buildPrompt: (facts, p) =>
      buildReheGatheringPrompt(weekdayLabel, pickRandom(REHE_TONE_HINTS), facts, p.options)
  })

const MEAL_TONE_HINTS = [
  "輕鬆好奇，像家人聊天一樣問問今天吃了什麼",
  "溫暖親切，關心今天胃口好不好",
  "活潑家常，順便聊聊有沒有喜歡的小菜"
] as const

const mealTimeHint = (h: number) =>
  h < 11
    ? "早上，適合問早餐"
    : h < 15
      ? "中午，適合問午餐"
      : h < 18
        ? "下午，適合問中午吃了什麼或晚餐想吃什麼"
        : "晚上，適合問晚餐"

const mealFallback = (h: number, { caregiverName, hasCaregiver }: PersonaCtx): string => {
  const who = hasCaregiver ? `跟${caregiverName}` : ""
  if (h < 11) return `早安！今天早上${who}準備吃什麼早餐呢？慢慢吃喔 🌼`
  if (h < 15) return `中午到囉！今天${who || "準備"}吃什麼好料呀？ 🌼`
  if (h < 18) return `下午好！今天中午${who}吃了什麼，還是晚上有想吃的菜色嗎？ 🌼`
  return `晚餐時間到囉！今天晚上${who}吃什麼呢？祝${hasCaregiver ? "您們" : "您"}吃得開心 🌼`
}

export const generateMealCheckIn = (
  env: Env,
  db: D1Database,
  hour: number,
  householdId = repo.DEFAULT_HOUSEHOLD_ID,
  weather?: SeasonalOpenerContext | null
) =>
  runGuardedReply(env, db, householdId, {
    prefix: "meal_checkin",
    fallback: (p) => prependWeatherOpener(mealFallback(hour, p), weather),
    buildPrompt: (facts, p) =>
      buildMealCheckInPrompt(
        mealTimeHint(hour),
        pickRandom(MEAL_TONE_HINTS),
        facts,
        p.options,
        weather?.promptContext
      )
  })

// 以具體是非題／二選一取代「有沒有不舒服？」並鼓勵先到樓下 lobby 再決定是否出社區大門，
// 降低長輩因怕添麻煩而直接否認或不試就放棄出門的機率。
const buildWalkHooks = (caregiverName: string, hasCaregiver: boolean): readonly string[] => {
  const withWho = hasCaregiver ? `和${caregiverName}` : ""
  return [
    "先穿外套到樓下大廳走 10～15 分鐘再決定要不要出社區大門，並問一個具體膝蓋是非題：『今天走路時膝蓋有沒有比昨天緊，還是跟昨天差不多？』",
    "不管天氣如何先下樓大廳走走再決定要不要出社區大門，並問一個具體睡眠是非題：『昨天睡得還安穩嗎，半夜有沒有起來超過兩次？』",
    "不用先猜外面冷不冷，先下樓大廳感受一下再決定要不要出大門，並問一個二選一：『今天下樓想先穿薄外套，還是加件厚一點的？』",
    "在室內大廳繞圈走 10～15 分鐘也很棒，並問一個具體體力二選一：『今天走起來覺得腳步跟平常一樣輕快，還是稍微有點累？』",
    `每天固定抽 10～15 分鐘${withWho}到樓下大廳走走、到樓下再決定要不要出社區大門，並問一個二選一：『今天是已經${withWho}下去大廳走一圈了，還是打算待會再下去？』`
  ]
}

const pickWalkFallback = ({ caregiverName, hasCaregiver }: PersonaCtx): string =>
  pickRandom(
    hasCaregiver
      ? [
          `今天不管外面天氣如何，都可以先穿好外套請${caregiverName}陪著到樓下大廳走個 10 分鐘，再決定要不要出社區大門喔 🌼 對了，今天走路時膝蓋有沒有比昨天緊呢？`,
          `不用先猜外面會不會冷，先和${caregiverName}搭電梯去樓下大廳繞幾圈也很棒，到樓下再看要不要出社區大門 🌼 昨天晚上睡得好嗎，半夜有沒有起來超過兩次？`,
          `下午找個時間和${caregiverName}穿好外套到樓下大廳活動一下筋骨吧，就算不出大門在室內走走也很好 🌼 今天是已經下去走一圈了，還是打算待會再去？`
        ]
      : [
          "今天不管外面天氣如何，都可以先穿好外套到樓下大廳走個 10 分鐘，再決定要不要出社區大門喔 🌼 對了，今天走路時膝蓋有沒有比昨天緊呢？",
          "不用先猜外面會不會冷，先搭電梯去樓下大廳繞幾圈也很棒，到樓下再看要不要出社區大門 🌼 昨天晚上睡得好嗎，半夜有沒有起來超過兩次？",
          "下午找個時間穿好外套到樓下大廳活動一下筋骨吧，就算不出大門在室內走走也很好 🌼 今天是已經下去走一圈了，還是打算待會再去？"
        ]
  )

export const generateWalkCheckIn = (
  env: Env,
  db: D1Database,
  householdId = repo.DEFAULT_HOUSEHOLD_ID,
  weather?: SeasonalOpenerContext | null
) =>
  runGuardedReply(env, db, householdId, {
    prefix: "walk_checkin",
    fallback: (p) => prependWeatherOpener(pickWalkFallback(p), weather),
    buildPrompt: (facts, p) =>
      buildWalkCheckInPrompt(
        pickRandom(buildWalkHooks(p.caregiverName, p.hasCaregiver)),
        facts,
        p.options,
        weather?.promptContext
      )
  })
