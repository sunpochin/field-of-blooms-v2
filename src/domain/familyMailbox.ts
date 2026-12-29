// 檔案用途：處理家人傳話與語音信箱，把白名單家人的內容轉交給長輩並連動客廳平板待機提示。
// 所在層：src/domain；承接 LINE webhook 的家人訊息並使用照護通知目標與 VoiceCallRoom。
// 主要關聯：src/domain/dailyFlow.ts、src/domain/memberDelivery.ts、src/voice/forward.ts、src/voice/voiceCallRoom.ts。

import type { Env } from "../config/env"
import { fetchAudioContent, pushAudio as linePushAudio, replyText } from "../line/client"
import { pushToMom } from "./dailyFlow"
import { safeLog } from "../privacy/logGuard"
import { sendOpsAlert } from "../ops/alert"
import { todayDateStr } from "./time"
import * as repo from "../db/repo"
import { getElderDeliveryTarget } from "./memberDelivery"
import { lineQuickReply } from "./dailyFlow"
import { buildEphemeralVoiceKey } from "../config/r2Keys"
import { sanitizeMailboxSenderLabel, triggerHouseholdMailboxVoice } from "../voice/voiceCallRoom"

// 家人語音信箱（主幹三）：小花田是橋，不是終點。
// 兒子傳語音/文字給 bot → 小花田轉交媽媽；她的回覆本來就會轉回兒子，雙向閉環。
// 測試期 MOM==SON 時媽媽流程優先接管，信箱自動安靜（見 routes 的分流順序）。

export const isSonSender = (env: Env, _channel: "line", senderId: string): boolean =>
  senderId === env.SON_LINE_USER_ID

const parseIdList = (value?: string): string[] =>
  (value ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)

// 家人信箱不是 admin 權限：只允許「轉話給媽媽」，不能操作暫停/出題等指令。
// 兒子仍是內建成員，孫輩／親戚則用 FAMILY_LINE_USER_IDS 白名單逐一開通，避免陌生人傳話進來。
export const isFamilyMailboxSender = (env: Env, channel: "line", senderId: string): boolean =>
  isSonSender(env, channel, senderId) || parseIdList(env.FAMILY_LINE_USER_IDS).includes(senderId)

export interface FamilyMailboxMessage {
  channel: "line"
  kind: "text" | "voice"
  senderLabel?: string
  text?: string
  voiceRefId?: string
  durationMs?: number
  lineChatType?: "user" | "group" | "room"
  lineReplyToken?: string
}

const replyInGroup = async (env: Env, msg: FamilyMailboxMessage): Promise<void> => {
  if (msg.lineChatType !== "group" || !msg.lineReplyToken) return

  // 群組沒有 Rich Menu；用這次事件的 reply token 回一個確認，才能讓按鈕附在群組訊息上。
  await replyText(
    msg.lineReplyToken,
    "收到，我幫你轉告媽媽了 💌",
    env.LINE_CHANNEL_ACCESS_TOKEN,
    lineQuickReply
  )
}

// 家人的文字 → 小花田唸給媽媽聽（pushToMom 會自動附 TTS 語音）
const relayTextToMom = async (
  env: Env,
  db: D1Database,
  text: string,
  senderLabel = "兒子",
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  await pushToMom(env, db, `${senderLabel}傳話給妳 💌\n「${text}」`, false, undefined, householdId)
  safeLog({ type: "mailbox_text_relayed" })
}

// 家人的語音 → 原聲直達媽媽（存 R2 供平台播放，90 天自動刪）
const relayVoiceToMom = async (
  env: Env,
  db: D1Database,
  msg: FamilyMailboxMessage,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  if (!msg.voiceRefId) return

  const fetched = await fetchAudioContent(msg.voiceRefId, env.LINE_CHANNEL_ACCESS_TOKEN)
  if (!fetched) {
    safeLog({ type: "mailbox_voice_fetch_failed" })
    await sendOpsAlert("你傳給媽媽的語音下載失敗，這次沒有送達", env, householdId)
    return
  }

  if (!env.VOICE_BUCKET || !env.VOICE_PUBLIC_BASE_URL) {
    safeLog({ type: "mailbox_voice_no_bucket" })
    await sendOpsAlert("R2 未設定，你傳給媽媽的語音沒有送達", env, householdId)
    return
  }

  const messageId = crypto.randomUUID()
  const key = buildEphemeralVoiceKey("mailbox/", `${todayDateStr()}-${Date.now()}-${messageId}.m4a`)
  try {
    await env.VOICE_BUCKET.put(key, fetched.bytes, {
      httpMetadata: { contentType: fetched.mimeType }
    })
  } catch {
    safeLog({ type: "mailbox_voice_r2_put_failed" })
    await sendOpsAlert("你傳給媽媽的語音存檔失敗，這次沒有送達", env, householdId)
    return
  }

  await pushToMom(
    env,
    db,
    `${msg.senderLabel ?? "兒子"}傳話給妳 💌 按下面的語音聽聽看`,
    false,
    undefined,
    householdId
  )
  const elder = await getElderDeliveryTarget(db, env, householdId)
  const audioUrl = `${env.VOICE_PUBLIC_BASE_URL}/${key}`
  // 暫停 Telegram 主動通知期間，家人語音也必須送進同一個 LINE 群組；duration 至少 1000ms 避免 LINE 400。
  const sent = elder.lineTargetId
    ? await linePushAudio(
        elder.lineTargetId,
        audioUrl,
        Math.max(1000, msg.durationMs || 1000),
        env.LINE_CHANNEL_ACCESS_TOKEN
      )
    : false

  safeLog({ type: "mailbox_voice_relayed", status: sent ? 200 : 500 })

  // LINE 轉交完成後再順便通知同戶客廳平板（best-effort）；平板離線或推播失敗不可阻斷既有 LINE 流程與告警。
  if (env.VOICE_CALL_ROOM) {
    try {
      const tabletResult = await triggerHouseholdMailboxVoice(env, householdId, {
        messageId,
        audioUrl,
        senderLabel: sanitizeMailboxSenderLabel(msg.senderLabel ?? "兒子"),
        // 傳真實毫秒數給平板顯示，不套用 LINE 的 1000ms 下限以免未知時長誤標成 1 秒。
        durationMs: msg.durationMs && msg.durationMs > 0 ? Math.round(msg.durationMs) : 0
      })
      if (tabletResult) {
        safeLog({ type: "mailbox_voice_tablet_notified", status: tabletResult.delivered })
      } else {
        safeLog({ type: "mailbox_voice_tablet_notify_failed", detail: String(householdId) })
      }
    } catch {
      safeLog({ type: "mailbox_voice_tablet_notify_failed", detail: String(householdId) })
    }
  }

  if (!sent) await sendOpsAlert("你傳給媽媽的語音推送失敗，這次沒有送達", env, householdId)
}

export const handleFamilyMailboxMessage = async (
  env: Env,
  db: D1Database,
  msg: FamilyMailboxMessage,
  householdId = repo.DEFAULT_HOUSEHOLD_ID
): Promise<void> => {
  if (msg.kind === "text" && msg.text) {
    await relayTextToMom(env, db, msg.text, msg.senderLabel ?? "兒子", householdId)
    await replyInGroup(env, msg)
    return
  }
  if (msg.kind === "voice") {
    await relayVoiceToMom(env, db, msg, householdId)
    await replyInGroup(env, msg)
  }
}
