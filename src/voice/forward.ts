// 檔案用途：下載媽媽的語音、保存至 R2，並轉送給照護者。
// 所在層：src/voice；承接 LINE／Telegram 語音來源與 LINE 群組通知。
// 主要關聯：src/domain/dailyFlow.ts、src/line/client.ts、src/db/repo.ts 與 R2 binding。

import type { Env } from "../config/env"
import {
  fetchAudioContent,
  pushAudio as linePushAudio,
  pushText as linePushText
} from "../line/client"
import { fetchVoiceContent } from "../telegram/client"
import { sendOpsAlert } from "../ops/alert"
import { safeLog } from "../privacy/logGuard"
import { todayDateStr } from "../domain/time"
import * as repo from "../db/repo"
import { getCaregiverLineTargetIds } from "../domain/memberDelivery"

export interface VoiceSource {
  channel: "line" | "telegram"
  refId: string // LINE messageId 或 Telegram file_id
  durationMs: number
}

export interface PrefetchedVoice {
  bytes: ArrayBuffer
  mimeType: string
}

const fallbackTextNotice = async (
  env: Env,
  db: D1Database | undefined,
  householdId: number,
  durationMs: number
): Promise<void> => {
  const text = `媽媽回了 ${Math.round(durationMs / 1000)} 秒語音，開 LINE 群組看 🎤`
  const targetIds = await caregiverLineTargetIds(env, db, householdId)
  // 暫停 Telegram 主動通知期間，語音失敗的提醒仍要進 LINE 群組。
  await Promise.all(
    targetIds.map((targetId) => linePushText(targetId, text, env.LINE_CHANNEL_ACCESS_TOKEN))
  )
}

const caregiverLineTargetIds = async (
  env: Env,
  db: D1Database | undefined,
  householdId: number
): Promise<string[]> =>
  db
    ? getCaregiverLineTargetIds(db, env, householdId)
    : env.SON_LINE_USER_ID
      ? [env.SON_LINE_USER_ID]
      : env.LINE_GROUP_ID
        ? [env.LINE_GROUP_ID]
        : []

// PLAN.md §5 語音轉送流程：抓檔 → 存 R2 → 推給該家庭照護者；
// 任何一步失敗都 fallback 成文字通知＋ops alert，絕不悄悄漏掉一段語音。
// prefetched：呼叫端（聊天流程的轉逐字稿）已下載過的檔案，避免重複抓。
export const forwardVoiceToSon = async (
  env: Env,
  dbOrSource: D1Database | VoiceSource,
  householdIdOrPrefetched?: number | PrefetchedVoice,
  sourceMaybe?: VoiceSource,
  prefetchedMaybe?: PrefetchedVoice
): Promise<void> => {
  const legacyCall = "channel" in dbOrSource
  // 保留舊呼叫形式，讓 TODO4 前的測試/呼叫端可逐步搬遷；新流程才會帶 db 讀 members。
  const db = legacyCall ? env.DB : dbOrSource
  const householdId = legacyCall
    ? repo.DEFAULT_HOUSEHOLD_ID
    : typeof householdIdOrPrefetched === "number"
      ? householdIdOrPrefetched
      : repo.DEFAULT_HOUSEHOLD_ID
  const source = legacyCall ? dbOrSource : sourceMaybe
  const prefetched = legacyCall
    ? (householdIdOrPrefetched as PrefetchedVoice | undefined)
    : prefetchedMaybe

  if (!source) return

  const fetched =
    prefetched ??
    (source.channel === "line"
      ? await fetchAudioContent(source.refId, env.LINE_CHANNEL_ACCESS_TOKEN)
      : await fetchVoiceContent(source.refId, env.TELEGRAM_BOT_TOKEN))

  if (!fetched) {
    safeLog({ type: "voice_forward_fetch_failed", detail: source.channel })
    await fallbackTextNotice(env, db, householdId, source.durationMs)
    await sendOpsAlert("媽媽的語音下載失敗，已改用文字通知兒子", env, householdId)
    return
  }

  // R2 尚未開通時退化成文字通知，不算故障（開通後移除此狀態即可恢復完整轉送）
  if (!env.VOICE_BUCKET) {
    safeLog({ type: "voice_forward_bucket_missing" })
    await fallbackTextNotice(env, db, householdId, source.durationMs)
    return
  }

  const ext = source.channel === "line" ? "m4a" : "ogg"
  // 加上隨機 UUID 防止僅靠時間戳被枚舉下載，也避免同一毫秒併發寫入互相覆蓋。
  const key = `voice/${todayDateStr()}-${Date.now()}-${crypto.randomUUID()}.${ext}`

  try {
    await env.VOICE_BUCKET.put(key, fetched.bytes, {
      httpMetadata: { contentType: fetched.mimeType }
    })
  } catch {
    safeLog({ type: "voice_forward_r2_put_failed" })
    await fallbackTextNotice(env, db, householdId, source.durationMs)
    await sendOpsAlert("媽媽的語音存 R2 失敗，已改用文字通知兒子", env, householdId)
    return
  }

  if (!env.VOICE_PUBLIC_BASE_URL) {
    safeLog({ type: "voice_forward_public_url_missing" })
    await fallbackTextNotice(env, db, householdId, source.durationMs)
    return
  }

  const publicUrl = `${env.VOICE_PUBLIC_BASE_URL}/${key}`
  // LINE Messaging API 要求 duration >= 1 ms；極短語音不能四捨五入成 0。
  const durationMs = Math.max(1, Math.round(source.durationMs))

  const targetIds = await caregiverLineTargetIds(env, db, householdId)
  const results = await Promise.all(
    targetIds.map((targetId) =>
      linePushAudio(targetId, publicUrl, durationMs, env.LINE_CHANNEL_ACCESS_TOKEN)
    )
  )

  if (results.every((ok) => !ok)) {
    safeLog({ type: "voice_forward_push_failed" })
    await fallbackTextNotice(env, db, householdId, source.durationMs)
    await sendOpsAlert("語音轉送到照護者 LINE 失敗", env, householdId)
    return
  }

  safeLog({ type: "voice_forward_sent", status: 200 })
}
