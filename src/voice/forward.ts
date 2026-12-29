// 檔案用途：下載媽媽的語音、保存至 R2，並轉送給照護者。
// 所在層：src/voice；承接 LINE 語音來源與照護者私聊／群組通知。
// 主要關聯：src/domain/dailyFlow.ts、src/line/client.ts、src/db/repo.ts 與 R2 binding。

import type { Env } from "../config/env"
import {
  fetchAudioContent,
  pushAudio as linePushAudio,
  pushText as linePushText
} from "../line/client"
import { sendOpsAlert } from "../ops/alert"
import { safeLog } from "../privacy/logGuard"
import { todayDateStr } from "../domain/time"
import * as repo from "../db/repo"
import { getCaregiverLineTargetIds } from "../domain/memberDelivery"
import { buildEphemeralVoiceKey } from "../config/r2Keys"

export interface VoiceSource {
  channel: "line"
  refId: string
  durationMs: number
}

export interface PrefetchedVoice {
  bytes: ArrayBuffer
  mimeType: string
}

const resolveTargets = async (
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

const fallbackTextNotice = async (
  env: Env,
  db: D1Database | undefined,
  householdId: number,
  durationMs: number
): Promise<void> => {
  const text = `媽媽回了 ${Math.round(durationMs / 1000)} 秒語音，開 LINE 群組看 🎤`
  const targets = await resolveTargets(env, db, householdId)
  await Promise.all(targets.map((id) => linePushText(id, text, env.LINE_CHANNEL_ACCESS_TOKEN)))
}

// 抓檔 → 存 R2 → 推給照護者；任何一步失敗都退回文字通知＋告警，絕不悄悄漏掉長輩原音。
export const forwardVoiceToSon = async (
  env: Env,
  dbOrSource: D1Database | VoiceSource,
  householdIdOrPrefetched?: number | PrefetchedVoice,
  sourceMaybe?: VoiceSource,
  prefetchedMaybe?: PrefetchedVoice
): Promise<void> => {
  const isLegacy = "channel" in dbOrSource
  const db = isLegacy ? env.DB : dbOrSource
  const householdId =
    !isLegacy && typeof householdIdOrPrefetched === "number"
      ? householdIdOrPrefetched
      : repo.DEFAULT_HOUSEHOLD_ID
  const source = isLegacy ? dbOrSource : sourceMaybe
  const prefetched = isLegacy
    ? (householdIdOrPrefetched as PrefetchedVoice | undefined)
    : prefetchedMaybe
  if (!source) return

  const notifyFallback = async (alertMsg?: string) => {
    await fallbackTextNotice(env, db, householdId, source.durationMs)
    if (alertMsg) await sendOpsAlert(alertMsg, env, householdId)
  }

  const fetched =
    prefetched ?? (await fetchAudioContent(source.refId, env.LINE_CHANNEL_ACCESS_TOKEN))
  if (!fetched) {
    safeLog({ type: "voice_forward_fetch_failed", detail: source.channel })
    return notifyFallback("媽媽的語音下載失敗，已改用文字通知兒子")
  }

  if (!env.VOICE_BUCKET) {
    safeLog({ type: "voice_forward_bucket_missing" })
    return notifyFallback()
  }

  // 加上隨機 UUID 防止公開網址僅靠時間戳被枚舉，也避免同毫秒併發覆寫；並經由 r2Keys 護欄鎖定暫存語音前綴。
  const key = buildEphemeralVoiceKey(
    "voice/",
    `${todayDateStr()}-${Date.now()}-${crypto.randomUUID()}.m4a`
  )
  try {
    await env.VOICE_BUCKET.put(key, fetched.bytes, {
      httpMetadata: { contentType: fetched.mimeType }
    })
  } catch {
    safeLog({ type: "voice_forward_r2_put_failed" })
    return notifyFallback("媽媽的語音存 R2 失敗，已改用文字通知兒子")
  }

  if (!env.VOICE_PUBLIC_BASE_URL) {
    safeLog({ type: "voice_forward_public_url_missing" })
    return notifyFallback()
  }

  const publicUrl = `${env.VOICE_PUBLIC_BASE_URL}/${key}`
  const durationMs = Math.max(1, Math.round(source.durationMs))
  const targets = await resolveTargets(env, db, householdId)
  const results = await Promise.all(
    targets.map((id) => linePushAudio(id, publicUrl, durationMs, env.LINE_CHANNEL_ACCESS_TOKEN))
  )

  if (results.every((ok) => !ok)) {
    safeLog({ type: "voice_forward_push_failed" })
    return notifyFallback("語音轉送到照護者 LINE 失敗")
  }
  safeLog({ type: "voice_forward_sent", status: 200 })
}
