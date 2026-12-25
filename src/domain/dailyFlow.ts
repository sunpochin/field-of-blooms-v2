// 檔案用途：實作每日出題、長輩回覆、聊天與家人通知的核心業務流程。
// 所在層：src/domain；協調 D1、LINE／Telegram 轉接層、語音與模型服務。
// 主要關聯：src/routes/、src/scheduled/、src/db/repo.ts 與 src/domain/memberDelivery.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"
import {
  pushText as linePush,
  replyText as lineReply,
  pushTextWithAudio as linePushWithAudio,
  replyTextWithAudio as lineReplyWithAudio,
  pushImage as linePushImage,
  fetchAudioContent
} from "../line/client"
import { synthesizeToR2 } from "../voice/tts"
import { fetchVoiceContent } from "../telegram/client"
import { sendOpsAlert } from "../ops/alert"
import { safeLog } from "../privacy/logGuard"
import { todayDateStr } from "./time"
import {
  classifyIntent,
  nextStateForIncoming,
  SKIP_LABEL,
  MUSIC_LABEL,
  CHAT_LABEL,
  SUTRA_LABEL,
  QURAN_LABEL,
  BIBLE_LABEL
} from "./stateMachine"
import { forwardVoiceToSon, type PrefetchedVoice } from "../voice/forward"
import {
  generateMomReply,
  recordExchange,
  transcribeVoice,
  pickRandomSutra,
  generateSutraReply,
  pickRandomQuranVerse,
  generateQuranReply,
  pickRandomBibleVerse,
  generateBibleReply
} from "./chat"
import type { LineQuickReplyItem } from "../line/types"
import { getElderDeliveryTarget, getCaregiverLineTargetIds } from "./memberDelivery"
import { detectElderDistressSignal } from "../privacy/sensitiveFilter"

// LINE quick reply 不能控制字級；給長輩看的 label 要短，實際送出的 text 才保留完整指令避免破壞分類。
export const lineQuickReply: LineQuickReplyItem[] = [
  { type: "action", action: { type: "message", label: "東方智慧", text: SUTRA_LABEL } },
  { type: "action", action: { type: "message", label: "古蘭經", text: QURAN_LABEL } },
  { type: "action", action: { type: "message", label: "聖經智慧", text: BIBLE_LABEL } },
  { type: "action", action: { type: "message", label: SKIP_LABEL, text: SKIP_LABEL } },
  { type: "action", action: { type: "message", label: MUSIC_LABEL, text: MUSIC_LABEL } },
  { type: "action", action: { type: "message", label: CHAT_LABEL, text: CHAT_LABEL } }
]
// 罐頭句：LLM 不可用或輸出被過濾時的保底，媽媽永遠會得到回覆。
const CANNED_CHAT_REPLY = "嗯嗯，我在聽 🌼\n想再多說一點嗎？"
// 直接對她說話，避免固定收尾在開頭塞入「媽媽／老師」稱呼。
const CANNED_THANKS = "謝謝您，我把這段話收好了 🌼"
const VOICE_PLACEHOLDER = "（一段語音，聽不清楚內容）"

// lineReplyToken 有值時代表這是「回應媽媽剛傳來的訊息」，改用 LINE 免費的 reply
// API（而非計費的 push），出題與 19:00 提醒這種主動推播才需要用 push。
// 每則給長輩的訊息都先嘗試合成小花田的語音（考量長輩視力，聽比看輕鬆）；
// TTS 任何一步失敗就退回純文字，絕不因為語音壞掉而斷了對話。
// LINE 群組與個人 LINE 共用同一個 R2 語音 URL，避免為不同目標重複合成 TTS。
export const pushToMom = async (
  env: Env,
  db: D1Database,
  text: string,
  withQuickReply: boolean,
  lineReplyToken?: string,
  householdId = repo.DEFAULT_HOUSEHOLD_ID,
  lineFallbackTargetId?: string
): Promise<boolean[]> => {
  const voice = await synthesizeToR2(env, text)
  const quickReply = withQuickReply ? lineQuickReply : undefined
  const elder = await getElderDeliveryTarget(db, env, householdId)

  if (lineReplyToken) {
    const replyOk = voice
      ? await lineReplyWithAudio(
          lineReplyToken,
          text,
          voice,
          env.LINE_CHANNEL_ACCESS_TOKEN,
          quickReply
        )
      : await lineReply(lineReplyToken, text, env.LINE_CHANNEL_ACCESS_TOKEN, quickReply)

    if (replyOk) return [true]

    // 語音轉錄＋思考＋TTS 三段串聯偶爾會超過一次性 replyToken 效期；失敗時退回原聊天室 push，避免靜默或把私聊外洩進群組。
    const fallbackTargetId = lineFallbackTargetId ?? elder.lineTargetId
    if (!fallbackTargetId) return [false]
    safeLog({ type: "line_reply_fallback_to_push" })

    if (voice) {
      const pushAudioOk = await linePushWithAudio(
        fallbackTargetId,
        text,
        voice,
        env.LINE_CHANNEL_ACCESS_TOKEN,
        quickReply
      )
      if (pushAudioOk) return [true]
      safeLog({ type: "line_push_audio_fallback_to_text" })
    }

    const pushOk = await linePush(fallbackTargetId, text, env.LINE_CHANNEL_ACCESS_TOKEN, quickReply)
    return [pushOk]
  }

  if (!elder.lineTargetId) return [true]

  if (voice) {
    const pushAudioOk = await linePushWithAudio(
      elder.lineTargetId,
      text,
      voice,
      env.LINE_CHANNEL_ACCESS_TOKEN,
      quickReply
    )
    if (pushAudioOk) return [true]

    // 若音訊檔被 LINE 拒收，立刻退回純文字推送，確保長輩仍看得到內容。
    safeLog({ type: "line_push_audio_fallback_to_text" })
  }

  const pushOk = await linePush(elder.lineTargetId, text, env.LINE_CHANNEL_ACCESS_TOKEN, quickReply)
  return [pushOk]
}

// 送達長輩失敗時不靜默吞掉，立即發 ops alert 讓照護者知道可能撞到 LINE 額度或 API 異常。
const pushToMomWithAlert = async (
  env: Env,
  db: D1Database,
  text: string,
  withQuickReply: boolean,
  lineReplyToken: string | undefined,
  householdId: number,
  context: string,
  lineFallbackTargetId?: string
): Promise<boolean> => {
  const results = await pushToMom(
    env,
    db,
    text,
    withQuickReply,
    lineReplyToken,
    householdId,
    lineFallbackTargetId
  )
  const delivered = results.some(Boolean)
  if (!delivered) {
    safeLog({ type: "mom_delivery_failed", detail: context })
    await sendOpsAlert(
      `LINE 訊息送達長輩失敗（${context}），請檢查 LINE 額度或 Worker logs`,
      env,
      householdId
    )
  }
  return delivered
}

// 照片懷舊題：先送圖再送文字＋語音，媽媽先看到照片本身，題目接在後面問。
// 任一通道的圖片失敗都不擋文字流程——照片是加分，題目本身要送達優先。
const pushPhotoIfAny = async (
  env: Env,
  db: D1Database,
  imageUrl: string | null,
  householdId: number
): Promise<void> => {
  if (!imageUrl) return
  try {
    const elder = await getElderDeliveryTarget(db, env, householdId)
    // 照片也要先進 LINE 群組，否則文字到了但照片仍留在已暫停的 Telegram。
    if (elder.lineTargetId)
      await linePushImage(elder.lineTargetId, imageUrl, env.LINE_CHANNEL_ACCESS_TOKEN)
  } catch (error) {
    // 照片發送失敗不應阻斷主流程（文字與語音題目要優先送達），在此僅記錄錯誤日誌並繼續執行
    safeLog({
      type: "push_photo_failed",
      detail: error instanceof Error ? error.message : String(error)
    })
  }
}

const pushToCaregivers = async (
  env: Env,
  db: D1Database,
  householdId: number,
  text: string
): Promise<void> => {
  const targetIds = await getCaregiverLineTargetIds(db, env, householdId)
  await Promise.all(
    targetIds.map((targetId) => linePush(targetId, text, env.LINE_CHANNEL_ACCESS_TOKEN))
  )
}

// 出題通知同步發給家屬，取代原本看護的物理觸發角色（PLAN.md §7.2）。
const notifyCaregiversQuestionSent = async (
  env: Env,
  db: D1Database,
  householdId: number,
  promptText: string
): Promise<void> => {
  await pushToCaregivers(
    env,
    db,
    householdId,
    `今天的題目已送出給媽媽：\n「${promptText}」\n如果想提醒她，可以打電話或傳訊息 🌼`
  )
}

export const askToday = async (
  env: Env,
  db: D1Database,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  if (await repo.isPaused(db, householdId)) {
    safeLog({ type: "ask_skipped_paused" })
    return
  }

  const today = todayDateStr()
  const existing = await repo.getSessionByDate(db, today, householdId)
  if (existing) {
    safeLog({ type: "ask_skipped_already_asked", detail: today })
    return
  }

  const prompt = await repo.pickNextPrompt(db, today)
  if (!prompt) {
    safeLog({ type: "ask_failed_no_prompt" })
    await sendOpsAlert("今天沒有可用的題目（題庫可能是空的），出題失敗", env, householdId)
    return
  }

  await repo.createSession(db, today, prompt.id, householdId)
  await repo.markPromptSent(db, prompt.id, today)

  await pushPhotoIfAny(env, db, prompt.image_url, householdId)
  const results = await pushToMom(env, db, prompt.text_zh, true, undefined, householdId)
  const allFailed = results.every((ok) => !ok)
  safeLog({ type: "ask_sent", status: allFailed ? 500 : 200 })

  if (allFailed) {
    await sendOpsAlert("出題訊息 LINE 群組送失敗，媽媽今天可能收不到題目", env, householdId)
    return
  }

  await notifyCaregiversQuestionSent(env, db, householdId, prompt.text_zh)
}

// admin「立即出題」重複執行時，把今天的題目再推一次而不是回公務員式確認文。
export const resendToday = async (
  env: Env,
  db: D1Database,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  const session = await repo.getSessionByDate(db, todayDateStr(), householdId)
  if (!session) {
    await askToday(env, db, householdId)
    return
  }
  const prompt = await repo.getPromptById(db, session.prompt_id)
  if (prompt) {
    await pushPhotoIfAny(env, db, prompt.image_url, householdId)
    await pushToMomWithAlert(env, db, prompt.text_zh, true, undefined, householdId, "resend_today")
  }
}

export interface IncomingMomMessage {
  channel: "line" | "telegram"
  kind: "text" | "voice" | "other"
  text?: string
  voiceRefId?: string
  durationMs?: number
  lineReplyToken?: string
  // 來自 LINE webhook 的原始對話目的地（群組 ID 或私聊 userId），供 replyToken 過期時精準 fallback。
  lineReplyTargetId?: string
}

export const isMomSender = (env: Env, channel: "line" | "telegram", senderId: string): boolean =>
  channel === "line"
    ? [env.MOM_LINE_USER_ID, ...(env.MOM_LINE_USER_IDS ?? "").split(",")].some(
        (id) => id.trim() === senderId
      )
    : senderId === env.MOM_TELEGRAM_CHAT_ID

const isFromMom = (env: Env, msg: IncomingMomMessage, senderId: string): boolean =>
  isMomSender(env, msg.channel, senderId)

interface ResolvedContent {
  momText: string // 聊天上下文用：文字原文或語音逐字稿
  prefetchedVoice: PrefetchedVoice | null
  transcript: string | null
}

// 語音只下載一次：逐字稿（給 LLM 與兒子）和轉送（給兒子）共用同一份 bytes。
const resolveMomContent = async (env: Env, msg: IncomingMomMessage): Promise<ResolvedContent> => {
  if (msg.kind === "text" && msg.text) {
    return { momText: msg.text, prefetchedVoice: null, transcript: null }
  }

  if (msg.kind === "voice" && msg.voiceRefId) {
    const fetched =
      msg.channel === "line"
        ? await fetchAudioContent(msg.voiceRefId, env.LINE_CHANNEL_ACCESS_TOKEN)
        : await fetchVoiceContent(msg.voiceRefId, env.TELEGRAM_BOT_TOKEN)

    if (!fetched) return { momText: VOICE_PLACEHOLDER, prefetchedVoice: null, transcript: null }

    const transcript = await transcribeVoice(env, fetched.bytes, fetched.mimeType)
    return {
      momText: transcript ?? VOICE_PLACEHOLDER,
      prefetchedVoice: fetched,
      transcript
    }
  }

  return { momText: "（傳了一張貼圖或照片）", prefetchedVoice: null, transcript: null }
}

const forwardAnswerToSon = async (
  env: Env,
  db: D1Database,
  householdId: number,
  msg: IncomingMomMessage,
  content: ResolvedContent
): Promise<void> => {
  if (msg.kind === "voice" && msg.voiceRefId && typeof msg.durationMs === "number") {
    await forwardVoiceToSon(
      env,
      db,
      householdId,
      { channel: msg.channel, refId: msg.voiceRefId, durationMs: msg.durationMs },
      content.prefetchedVoice ?? undefined
    )
    if (content.transcript) {
      await pushToCaregivers(env, db, householdId, `💬 媽媽語音逐字：\n${content.transcript}`)
    }
    return
  }

  const text =
    msg.kind === "text" && msg.text
      ? `💬 媽媽回答：\n${msg.text}`
      : "媽媽用貼圖／照片回答了，請開 LINE 群組查看"

  await pushToCaregivers(env, db, householdId, text)
}

// 自由聊天（C 方案）：任何不屬於今日題目流程的訊息都由小花田接住。
// 語音也照樣轉送給兒子——她的原聲永遠是最珍貴的訊號。
const freeChat = async (
  env: Env,
  db: D1Database,
  msg: IncomingMomMessage,
  content: ResolvedContent,
  replyToken: string | undefined,
  householdId: number,
  replyTargetId: string | undefined
): Promise<void> => {
  const reply =
    (await generateMomReply(env, db, {
      mode: "chat",
      momText: content.momText,
      householdId
    })) ?? CANNED_CHAT_REPLY

  await recordExchange(db, content.momText, reply, householdId)
  // 群組看不到 LINE rich menu，所以一般聊天回覆也補 quick reply，讓媽媽隨時能再按聽經/點歌。
  await pushToMomWithAlert(
    env,
    db,
    reply,
    true,
    replyToken,
    householdId,
    "free_chat",
    replyTargetId
  )

  if (msg.kind === "voice" && msg.voiceRefId && typeof msg.durationMs === "number") {
    await forwardAnswerToSon(env, db, householdId, msg, content)
  }
  safeLog({ type: "free_chat_replied" })
}

export const handleMomMessage = async (
  env: Env,
  db: D1Database,
  senderId: string,
  msg: IncomingMomMessage,
  householdId = repo.DEFAULT_HOUSEHOLD_ID,
  identityVerified = false
): Promise<void> => {
  // DB resolver 已確認角色時不要再用 MOM_* secrets 擋掉新家庭；舊直呼路徑才保留環境變數防線。
  if (!identityVerified && !isFromMom(env, msg, senderId)) return

  const replyToken = msg.channel === "line" ? msg.lineReplyToken : undefined
  const replyTargetId = msg.channel === "line" ? msg.lineReplyTargetId : undefined
  const intent = classifyIntent(msg.kind === "text" ? msg.text : undefined)

  // 「暫停」只停自動出題，不停聊天——她主動開口時小花田永遠在。
  const paused = await repo.isPaused(db, householdId)
  const today = todayDateStr()
  const session = paused ? null : await repo.getSessionByDate(db, today, householdId)

  if (session && intent === "SKIP" && session.state === "ASKED") {
    const newPrompt = await repo.pickNextPrompt(db, today, session.prompt_id)
    if (!newPrompt) return
    await repo.reassignSessionPrompt(db, session.id, newPrompt.id)
    await repo.markPromptSent(db, newPrompt.id, today)
    await pushToMomWithAlert(
      env,
      db,
      newPrompt.text_zh,
      true,
      replyToken,
      householdId,
      "skip",
      replyTargetId
    )
    safeLog({ type: "mom_skip_requested" })
    return
  }

  if (session && intent === "DECLINE" && session.state === "ASKED") {
    await repo.updateSessionState(db, session.id, "DECLINED")
    await pushToMomWithAlert(
      env,
      db,
      "沒關係，今天不想說也可以，早點休息 🌙 明天見喔",
      false,
      replyToken,
      householdId,
      "decline",
      replyTargetId
    )
    safeLog({ type: "mom_declined" })
    return
  }

  // 攔截「點歌」自主功能意圖。使用隨機音樂題目作為歌曲發送給長輩。
  if (intent === "MUSIC") {
    // 為了避免點歌之後長輩下一句普通對話被誤判為對今日每日問題的回答，
    // 如果當前 Session 處於進行中狀態 (ASKED/FOLLOWED_UP)，我們自動將其轉為婉拒 (DECLINED) 狀態。
    if (session && (session.state === "ASKED" || session.state === "FOLLOWED_UP")) {
      await repo.updateSessionState(db, session.id, "DECLINED")
      safeLog({ type: "session_declined_by_music", detail: String(session.id) })
    }
    const prompt = await repo.pickRandomPromptByCategory(db, "music")
    if (prompt) {
      // Quick Reply 只會跟著最後一則 bot 訊息，不會像 Rich Menu 常駐；群組需要每次重新掛上。
      await pushToMomWithAlert(
        env,
        db,
        prompt.text_zh,
        true,
        replyToken,
        householdId,
        "music",
        replyTargetId
      )
      safeLog({ type: "mom_music_requested", detail: String(prompt.id) })
    } else {
      await pushToMomWithAlert(
        env,
        db,
        "抱歉，目前找不到可用的老歌 🎵",
        true,
        replyToken,
        householdId,
        "music_empty",
        replyTargetId
      )
    }
    return
  }

  // 攔截「聊天」自主功能意圖。發送親切的對話開場引導，並合成語音。
  if (intent === "CHAT") {
    // 為了避免點擊聊天按鈕開啟閒聊後，長輩的對話被誤判為對今日每日出題的回答，
    // 如果當前 Session 處於進行中狀態 (ASKED/FOLLOWED_UP)，我們自動將其轉為婉拒 (DECLINED) 狀態，
    // 使後續對話能正確路由到 freeChat 自由聊天流程。
    if (session && (session.state === "ASKED" || session.state === "FOLLOWED_UP")) {
      await repo.updateSessionState(db, session.id, "DECLINED")
      safeLog({ type: "session_declined_by_chat", detail: String(session.id) })
    }
    const greeting = "好呀，想和我聊些什麼呢？用說的也可以喔！🌼"
    await pushToMomWithAlert(
      env,
      db,
      greeting,
      true,
      replyToken,
      householdId,
      "chat",
      replyTargetId
    )
    safeLog({ type: "mom_chat_requested" })
    return
  }

  // 攔截「聽經」自主功能意圖。使用隨機經典與 Gemini Flash 對生老病死進行溫暖解釋。
  if (intent === "SUTRA") {
    // 為了避免聽經之後長輩下一句普通對話被誤判為對今日每日問題的回答，
    // 如果當前 Session 處於進行中狀態 (ASKED/FOLLOWED_UP)，我們自動將其轉為婉拒 (DECLINED) 狀態，
    // 使後續對話能正確路由到 freeChat 自由聊天流程。
    if (session && (session.state === "ASKED" || session.state === "FOLLOWED_UP")) {
      await repo.updateSessionState(db, session.id, "DECLINED")
      safeLog({ type: "session_declined_by_sutra", detail: String(session.id) })
    }
    const sutraName = pickRandomSutra()
    const reply = await generateSutraReply(env, db, sutraName, householdId)
    await recordExchange(db, SUTRA_LABEL, reply, householdId)
    // 聽經常是媽媽需要安定時連續使用；群組沒有 rich menu，所以回覆後也保留 quick reply。
    await pushToMomWithAlert(env, db, reply, true, replyToken, householdId, "sutra", replyTargetId)
    safeLog({ type: "mom_sutra_requested", detail: sutraName })
    return
  }

  // 攔截「古蘭經的安慰」自主功能意圖。使用固定經文庫中的日常安定經文與 Gemini Flash 生成陪伴短文。
  if (intent === "QURAN") {
    // 邏輯與「聽經」對稱：避免古蘭經陪伴之後長輩下一句普通對話被誤判為對今日每日問題的回答。
    if (session && (session.state === "ASKED" || session.state === "FOLLOWED_UP")) {
      await repo.updateSessionState(db, session.id, "DECLINED")
      safeLog({ type: "session_declined_by_quran", detail: String(session.id) })
    }
    const verse = pickRandomQuranVerse()
    const reply = await generateQuranReply(env, db, verse, householdId)
    await recordExchange(db, QURAN_LABEL, reply, householdId)
    await pushToMomWithAlert(env, db, reply, true, replyToken, householdId, "quran", replyTargetId)
    safeLog({ type: "mom_quran_requested", detail: verse.id })
    return
  }

  if (intent === "BIBLE") {
    // 點進經文陪伴後的下一句通常是感受，不應被當成尚未回答的每日題目。
    if (session && (session.state === "ASKED" || session.state === "FOLLOWED_UP")) {
      await repo.updateSessionState(db, session.id, "DECLINED")
      safeLog({ type: "session_declined_by_bible", detail: String(session.id) })
    }
    const verse = pickRandomBibleVerse()
    const reply = await generateBibleReply(env, db, verse, householdId)
    await recordExchange(db, BIBLE_LABEL, reply, householdId)
    await pushToMomWithAlert(env, db, reply, true, replyToken, householdId, "bible", replyTargetId)
    safeLog({ type: "mom_bible_requested", detail: verse.id })
    return
  }

  const content = await resolveMomContent(env, msg)

  if (detectElderDistressSignal(content.momText)) {
    // 只記事件類型，不把長輩原文寫入 log；同步私訊告警給照護者，不中斷小花田對長輩的溫柔回覆。
    safeLog({ type: "elder_distress_signal_detected" })
    await sendOpsAlert(
      "長輩剛剛傳來可能需要立即關心的訊息（疑似身體不適或情緒低落），請盡快聯絡確認 💛",
      env,
      householdId
    )
  }

  if (session && intent === "ANSWER") {
    const nextState = nextStateForIncoming(session.state, intent)

    if (nextState === "FOLLOWED_UP" && session.state === "ASKED") {
      const answerType = msg.kind === "voice" ? "voice" : msg.kind === "text" ? "text" : "sticker"
      const durationSec = msg.durationMs ? Math.round(msg.durationMs / 1000) : null
      await repo.recordAnswer(db, session.id, msg.channel, answerType, durationSec)
      await repo.updateSessionState(db, session.id, "FOLLOWED_UP")

      const prompt = await repo.getPromptById(db, session.prompt_id)
      const reply =
        (await generateMomReply(env, db, {
          mode: "follow_up",
          momText: content.momText,
          question: prompt?.text_zh ?? "",
          householdId
        })) ??
        prompt?.follow_up_zh ??
        CANNED_CHAT_REPLY

      await recordExchange(db, content.momText, reply, householdId)
      await pushToMomWithAlert(
        env,
        db,
        reply,
        false,
        replyToken,
        householdId,
        "follow_up",
        replyTargetId
      )
      await forwardAnswerToSon(env, db, householdId, msg, content)
      return
    }

    if (nextState === "DONE" && session.state !== "DONE") {
      await repo.updateSessionState(db, session.id, "DONE")

      const reply =
        (await generateMomReply(env, db, {
          mode: "closing",
          momText: content.momText,
          householdId
        })) ?? CANNED_THANKS

      await recordExchange(db, content.momText, reply, householdId)
      await pushToMomWithAlert(
        env,
        db,
        reply,
        false,
        replyToken,
        householdId,
        "closing",
        replyTargetId
      )
      await forwardAnswerToSon(env, db, householdId, msg, content)
      return
    }
  }

  // 沒有進行中的題目（尚未出題、已完成、已婉拒、暫停中）→ 自由聊天
  await freeChat(env, db, msg, content, replyToken, householdId, replyTargetId)
}
