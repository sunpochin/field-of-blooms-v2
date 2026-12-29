// 檔案用途：實作每日出題、長輩回覆、聊天與家人通知的核心業務流程。
// 所在層：src/domain；協調 D1、LINE 轉接層、語音與模型服務。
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

const qrItem = (label: string, text = label): LineQuickReplyItem => ({
  type: "action",
  action: { type: "message", label, text }
})

// LINE quick reply 不能控制字級；顯示用的 label 要短，實際送出的 text 保留完整指令避免破壞分類。
export const lineQuickReply: LineQuickReplyItem[] = [
  qrItem("東方智慧", SUTRA_LABEL),
  qrItem("古蘭經", QURAN_LABEL),
  qrItem("聖經智慧", BIBLE_LABEL),
  qrItem(SKIP_LABEL),
  qrItem(MUSIC_LABEL),
  qrItem(CHAT_LABEL)
]

const CANNED_CHAT_REPLY = "嗯嗯，我在聽 🌼\n想再多說一點嗎？"
const CANNED_THANKS = "謝謝您，我把這段話收好了 🌼"
const VOICE_PLACEHOLDER = "（一段語音，聽不清楚內容）"

// 優先附帶 TTS 語音推送；音訊若遭 LINE 拒收則立刻退回純文字，確保長輩仍能收到內容。
const pushWithVoiceFallback = async (
  targetId: string,
  text: string,
  voice: Awaited<ReturnType<typeof synthesizeToR2>>,
  token: string,
  quickReply?: LineQuickReplyItem[]
): Promise<boolean[]> => {
  if (voice) {
    if (await linePushWithAudio(targetId, text, voice, token, quickReply)) return [true]
    safeLog({ type: "line_push_audio_fallback_to_text" })
  }
  return [await linePush(targetId, text, token, quickReply)]
}

// lineReplyToken 有值時優先走免費 reply API；若因轉錄＋思考＋TTS 超過一次性 replyToken 效期，
// 自動退回原聊天室 push，避免靜默漏訊或將私聊誤發進群組。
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
  const token = env.LINE_CHANNEL_ACCESS_TOKEN
  const elder = await getElderDeliveryTarget(db, env, householdId)

  if (lineReplyToken) {
    const replyOk = voice
      ? await lineReplyWithAudio(lineReplyToken, text, voice, token, quickReply)
      : await lineReply(lineReplyToken, text, token, quickReply)
    if (replyOk) return [true]

    const fallbackId = lineFallbackTargetId ?? elder.lineTargetId
    if (!fallbackId) return [false]
    safeLog({ type: "line_reply_fallback_to_push" })
    return pushWithVoiceFallback(fallbackId, text, voice, token, quickReply)
  }

  if (!elder.lineTargetId) return [true]
  return pushWithVoiceFallback(elder.lineTargetId, text, voice, token, quickReply)
}

// 送達長輩失敗時不靜默吞掉，立即發 ops alert 讓照護者檢查 LINE 額度或 API 狀態。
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

// 照片懷舊題：先送圖再送文字＋語音；圖片失敗只記 log 不擋文字主流程。
const pushPhotoIfAny = async (
  env: Env,
  db: D1Database,
  imageUrl: string | null,
  householdId: number
): Promise<void> => {
  if (!imageUrl) return
  try {
    const elder = await getElderDeliveryTarget(db, env, householdId)
    if (elder.lineTargetId) {
      await linePushImage(elder.lineTargetId, imageUrl, env.LINE_CHANNEL_ACCESS_TOKEN)
    }
  } catch (error) {
    safeLog({
      type: "push_photo_failed",
      detail: error instanceof Error ? error.message : String(error)
    })
  }
}

const pushToCaregivers = async (env: Env, db: D1Database, householdId: number, text: string) => {
  const targetIds = await getCaregiverLineTargetIds(db, env, householdId)
  await Promise.all(targetIds.map((id) => linePush(id, text, env.LINE_CHANNEL_ACCESS_TOKEN)))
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
  if (await repo.getSessionByDate(db, today, householdId)) {
    safeLog({ type: "ask_skipped_already_asked", detail: today })
    return
  }

  const prompt = await repo.pickNextPrompt(db, today, undefined, householdId)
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

  await pushToCaregivers(
    env,
    db,
    householdId,
    `今天的題目已送出給媽媽：\n「${prompt.text_zh}」\n如果想提醒她，可以打電話或傳訊息 🌼`
  )
}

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
  const prompt = await repo.getPromptById(db, session.prompt_id, householdId)
  if (prompt) {
    await pushPhotoIfAny(env, db, prompt.image_url, householdId)
    await pushToMomWithAlert(env, db, prompt.text_zh, true, undefined, householdId, "resend_today")
  }
}

export interface IncomingMomMessage {
  channel: "line"
  kind: "text" | "voice" | "other"
  text?: string
  voiceRefId?: string
  durationMs?: number
  lineReplyToken?: string
  lineReplyTargetId?: string
}

const isFromMom = (env: Env, senderId: string): boolean =>
  [env.MOM_LINE_USER_ID, ...(env.MOM_LINE_USER_IDS ?? "").split(",")].some(
    (id) => id.trim() === senderId
  )

interface ResolvedContent {
  momText: string
  prefetchedVoice: PrefetchedVoice | null
  transcript: string | null
}

// 語音只下載一次：逐字稿（給 LLM 與照護者）和原音轉送共用同一份 bytes。
const resolveMomContent = async (env: Env, msg: IncomingMomMessage): Promise<ResolvedContent> => {
  if (msg.kind === "text" && msg.text) {
    return { momText: msg.text, prefetchedVoice: null, transcript: null }
  }
  if (msg.kind === "voice" && msg.voiceRefId) {
    const fetched = await fetchAudioContent(msg.voiceRefId, env.LINE_CHANNEL_ACCESS_TOKEN)
    if (!fetched) return { momText: VOICE_PLACEHOLDER, prefetchedVoice: null, transcript: null }
    const transcript = await transcribeVoice(env, fetched.bytes, fetched.mimeType)
    return { momText: transcript ?? VOICE_PLACEHOLDER, prefetchedVoice: fetched, transcript }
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

// 點擊自主按鈕（點歌／聊天／經文）後，若當日 Session 仍在等待回答則自動轉為 DECLINED，
// 避免下一句閒聊或心得被誤判為今日題目的回答。
const declineActiveSession = async (
  db: D1Database,
  session: repo.SessionRow | null,
  tag: string
): Promise<void> => {
  if (session && (session.state === "ASKED" || session.state === "FOLLOWED_UP")) {
    await repo.updateSessionState(db, session.id, "DECLINED")
    safeLog({ type: `session_declined_by_${tag}`, detail: String(session.id) })
  }
}

export const handleMomMessage = async (
  env: Env,
  db: D1Database,
  senderId: string,
  msg: IncomingMomMessage,
  householdId = repo.DEFAULT_HOUSEHOLD_ID,
  identityVerified = false
): Promise<void> => {
  if (!identityVerified && !isFromMom(env, senderId)) return

  const sendReply = (text: string, withQr: boolean, context: string) =>
    pushToMomWithAlert(
      env,
      db,
      text,
      withQr,
      msg.lineReplyToken,
      householdId,
      context,
      msg.lineReplyTargetId
    )

  const intent = classifyIntent(msg.kind === "text" ? msg.text : undefined)
  const paused = await repo.isPaused(db, householdId)
  const today = todayDateStr()
  const session = paused ? null : await repo.getSessionByDate(db, today, householdId)

  if (session && intent === "SKIP" && session.state === "ASKED") {
    const newPrompt = await repo.pickNextPrompt(db, today, session.prompt_id, householdId)
    if (!newPrompt) return
    await repo.reassignSessionPrompt(db, session.id, newPrompt.id)
    await repo.markPromptSent(db, newPrompt.id, today)
    // 換題抽到老照片懷舊題時比照 askToday / resendToday 先推圖再送題目文字，避免只看到文字問照片。
    await pushPhotoIfAny(env, db, newPrompt.image_url, householdId)
    await sendReply(newPrompt.text_zh, true, "skip")
    safeLog({ type: "mom_skip_requested" })
    return
  }

  if (session && intent === "DECLINE" && session.state === "ASKED") {
    await repo.updateSessionState(db, session.id, "DECLINED")
    await sendReply("沒關係，今天不想說也可以，早點休息 🌙 明天見喔", false, "decline")
    safeLog({ type: "mom_declined" })
    return
  }

  if (intent === "MUSIC") {
    await declineActiveSession(db, session, "music")
    const prompt = await repo.pickRandomPromptByCategory(db, "music", undefined, householdId)
    if (prompt) {
      await sendReply(prompt.text_zh, true, "music")
      safeLog({ type: "mom_music_requested", detail: String(prompt.id) })
    } else {
      await sendReply("抱歉，目前找不到可用的老歌 🎵", true, "music_empty")
    }
    return
  }

  if (intent === "CHAT") {
    await declineActiveSession(db, session, "chat")
    await sendReply("好呀，想和我聊些什麼呢？用說的也可以喔！🌼", true, "chat")
    safeLog({ type: "mom_chat_requested" })
    return
  }

  if (intent === "SUTRA" || intent === "QURAN" || intent === "BIBLE") {
    const tag = intent.toLowerCase() as "sutra" | "quran" | "bible"
    await declineActiveSession(db, session, tag)
    const [label, detail, reply] =
      intent === "SUTRA"
        ? await (async () => {
            const name = pickRandomSutra()
            return [SUTRA_LABEL, name, await generateSutraReply(env, db, name, householdId)]
          })()
        : intent === "QURAN"
          ? await (async () => {
              const v = pickRandomQuranVerse()
              return [QURAN_LABEL, v.id, await generateQuranReply(env, db, v, householdId)]
            })()
          : await (async () => {
              const v = pickRandomBibleVerse()
              return [BIBLE_LABEL, v.id, await generateBibleReply(env, db, v, householdId)]
            })()

    await recordExchange(db, label, reply, householdId)
    await sendReply(reply, true, tag)
    safeLog({ type: `mom_${tag}_requested`, detail })
    return
  }

  const content = await resolveMomContent(env, msg)

  if (detectElderDistressSignal(content.momText)) {
    // 只記事件類型，不把長輩原文寫入 log；同步私訊照護者，不中斷對長輩的溫柔回覆。
    safeLog({ type: "elder_distress_signal_detected" })
    await sendOpsAlert(
      "長輩剛剛傳來可能需要立即關心的訊息（疑似身體不適或情緒低落），請盡快聯絡確認 💛",
      env,
      householdId
    )
  }

  const completeSessionTurn = async (stage: "follow_up" | "closing", reply: string) => {
    await recordExchange(db, content.momText, reply, householdId)
    await sendReply(reply, false, stage)
    await forwardAnswerToSon(env, db, householdId, msg, content)
  }

  if (session && intent === "ANSWER") {
    const nextState = nextStateForIncoming(session.state, intent)

    if (nextState === "FOLLOWED_UP" && session.state === "ASKED") {
      const answerType = msg.kind === "voice" ? "voice" : msg.kind === "text" ? "text" : "sticker"
      const durationSec = msg.durationMs ? Math.round(msg.durationMs / 1000) : null
      await repo.recordAnswer(db, session.id, msg.channel, answerType, durationSec)
      await repo.updateSessionState(db, session.id, "FOLLOWED_UP")

      const prompt = await repo.getPromptById(db, session.prompt_id, householdId)
      const reply =
        (await generateMomReply(env, db, {
          mode: "follow_up",
          momText: content.momText,
          question: prompt?.text_zh ?? "",
          householdId
        })) ??
        prompt?.follow_up_zh ??
        CANNED_CHAT_REPLY

      await completeSessionTurn("follow_up", reply)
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
      await completeSessionTurn("closing", reply)
      return
    }
  }

  // 沒有進行中的題目（尚未出題、已完成、已婉拒、暫停中）→ 自由聊天
  const reply =
    (await generateMomReply(env, db, { mode: "chat", momText: content.momText, householdId })) ??
    CANNED_CHAT_REPLY
  await recordExchange(db, content.momText, reply, householdId)
  await sendReply(reply, true, "free_chat")
  if (msg.kind === "voice" && msg.voiceRefId && typeof msg.durationMs === "number") {
    await forwardAnswerToSon(env, db, householdId, msg, content)
  }
  safeLog({ type: "free_chat_replied" })
}
