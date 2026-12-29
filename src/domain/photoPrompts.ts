// 檔案用途：處理照護者／管理員透過 LINE 1 對 1 私訊新增老照片懷舊題的草稿暫存、格式驗證、R2 永久上傳與 D1 寫入。
// 所在層：src/domain；協調 adminCommands、LINE webhook 圖片事件、R2 key 護欄與 D1 prompts/config 隔離。
// 主要關聯：src/config/r2Keys.ts、src/db/repo.ts、src/line/client.ts、src/privacy/sensitiveFilter.ts 與 src/ops/alert.ts。

import type { Env } from "../config/env"
import { buildPhotoR2Key } from "../config/r2Keys"
import * as repo from "../db/repo"
import { fetchImageContent, pushText, replyText } from "../line/client"
import { sendOpsAlert } from "../ops/alert"
import { safeLog } from "../privacy/logGuard"
import { containsBlockedWord } from "../privacy/sensitiveFilter"

export const DEFAULT_PHOTO_QUESTION = "這張照片裡的人是誰呀？是在哪裡拍的？用語音說就可以了 🎤"
export const DEFAULT_PHOTO_FOLLOW_UP = "這張照片讓妳想起什麼？"
// LINE Messaging API 規定 image originalContentUrl 檔案大小上限為 10 MB。
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024
export const PHOTO_DRAFT_TTL_MS = 10 * 60 * 1000
const MAX_PROMPT_TEXT_LENGTH = 200

const PHOTO_COMMAND_REGEX =
  /^(?:新增照片|加照片|上傳照片|老照片)(?:$|\s*[:：]\s*([\s\S]*)|\s+([\s\S]*))$/
const CANCEL_PHOTO_REGEX = /^取消照片$/

export interface PhotoDraft {
  question: string
  followUp: string
  createdAtMs: number
}

export type ParsedPhotoCommand =
  | {
      action: "stage"
      question: string
      followUp: string
      usedDefaultQuestion: boolean
    }
  | { action: "cancel" }

export interface AllowedImageFormat {
  ext: "jpg" | "png"
  mimeType: "image/jpeg" | "image/png"
}

const photoDraftConfigKey = (householdId: number, senderId: string): string =>
  `photo_draft:${householdId}:${senderId}`

// 因為 LINE 的圖片事件無法同時附帶文字說明，採「先傳指令與問題、再傳照片」的兩段式私訊流程，避免誤把帳單或截圖變成題目。
export const parsePhotoCommand = (text: string): ParsedPhotoCommand | null => {
  const trimmed = text.trim()
  if (CANCEL_PHOTO_REGEX.test(trimmed)) return { action: "cancel" }

  const match = trimmed.match(PHOTO_COMMAND_REGEX)
  if (!match) return null

  const payload = (match[1] ?? match[2] ?? "").trim()
  if (!payload) {
    return {
      action: "stage",
      question: DEFAULT_PHOTO_QUESTION,
      followUp: DEFAULT_PHOTO_FOLLOW_UP,
      usedDefaultQuestion: true
    }
  }

  const parts = payload.split(/[｜|]/).map((part) => part.trim())
  const question = parts[0] || DEFAULT_PHOTO_QUESTION
  const followUp = parts[1] || DEFAULT_PHOTO_FOLLOW_UP
  return {
    action: "stage",
    question,
    followUp,
    usedDefaultQuestion: !parts[0]
  }
}

const isPhotoDraft = (value: unknown): value is PhotoDraft =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  "question" in value &&
  typeof value.question === "string" &&
  "followUp" in value &&
  typeof value.followUp === "string" &&
  "createdAtMs" in value &&
  typeof value.createdAtMs === "number"

const loadPhotoDraft = async (
  db: D1Database,
  householdId: number,
  senderId: string
): Promise<PhotoDraft | null> => {
  const key = photoDraftConfigKey(householdId, senderId)
  const raw = await repo.getConfig(db, key)
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isPhotoDraft(parsed)) return null
    return {
      question: parsed.question,
      followUp: parsed.followUp,
      createdAtMs: parsed.createdAtMs
    }
  } catch {
    return null
  }
}

const clearPhotoDraft = async (
  db: D1Database,
  householdId: number,
  senderId: string
): Promise<void> => {
  await db
    .prepare("DELETE FROM config WHERE key = ?")
    .bind(photoDraftConfigKey(householdId, senderId))
    .run()
}

// 優先使用免費 replyToken；若下載／上傳耗時導致 token 過期，立即退回 DM push，確保照護者一定收到結果（絕不無聲失敗）。
const sendCaregiverFeedback = async (
  env: Env,
  senderId: string,
  text: string,
  replyToken?: string
): Promise<void> => {
  if (replyToken) {
    const replied = await replyText(replyToken, text, env.LINE_CHANNEL_ACCESS_TOKEN)
    if (replied) return
    safeLog({ type: "photo_reply_fallback_to_push" })
  }
  const pushed = await pushText(senderId, text, env.LINE_CHANNEL_ACCESS_TOKEN)
  if (!pushed) {
    safeLog({ type: "photo_feedback_push_failed" })
  }
}

// 同時檢查檔案大小與 magic bytes（僅放行 LINE 支援的 JPEG / PNG），防止偽造 Content-Type 的非圖片內容進入 R2 公開網址。
export const detectAllowedImageFormat = (bytes: ArrayBuffer): AllowedImageFormat | null => {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_PHOTO_BYTES) return null
  const view = new Uint8Array(bytes)
  if (view.length >= 3 && view[0] === 0xff && view[1] === 0xd8 && view[2] === 0xff) {
    return { ext: "jpg", mimeType: "image/jpeg" }
  }
  if (
    view.length >= 8 &&
    view[0] === 0x89 &&
    view[1] === 0x50 &&
    view[2] === 0x4e &&
    view[3] === 0x47 &&
    view[4] === 0x0d &&
    view[5] === 0x0a &&
    view[6] === 0x1a &&
    view[7] === 0x0a
  ) {
    return { ext: "png", mimeType: "image/png" }
  }
  return null
}

export const stagePhotoPromptDraft = async (
  db: D1Database,
  householdId: number,
  senderId: string,
  command: Extract<ParsedPhotoCommand, { action: "stage" }>,
  nowMs: number = Date.now()
): Promise<string> => {
  // 以 Unicode code point 計長，避免含 emoji 或擴充漢字的問題被 UTF-16 length 誤判超長。
  if (
    [...command.question].length > MAX_PROMPT_TEXT_LENGTH ||
    [...command.followUp].length > MAX_PROMPT_TEXT_LENGTH
  ) {
    return `問題與追問請控制在 ${MAX_PROMPT_TEXT_LENGTH} 字以內，讓長輩在手機上好閱讀喔 🌼`
  }
  if (containsBlockedWord(command.question) || containsBlockedWord(command.followUp)) {
    return "問題或追問裡含有可能讓長輩有壓力的字眼（例如考記憶或醫療標籤），請換個輕鬆一點的說法再傳一次喔 🌼"
  }

  const draft: PhotoDraft = {
    question: command.question,
    followUp: command.followUp,
    createdAtMs: nowMs
  }
  await repo.setConfig(db, photoDraftConfigKey(householdId, senderId), JSON.stringify(draft))

  if (command.usedDefaultQuestion) {
    return [
      "好呀！請在 10 分鐘內直接傳一張老照片給我 📷",
      `目前先用預設問題：「${draft.question}」`,
      "如果想換成自訂問題，可以先傳「新增照片 你的問題｜追問句」；想取消則傳「取消照片」。"
    ].join("\n")
  }

  return [
    "好呀！請在 10 分鐘內直接傳一張老照片給我 📷",
    `問題：「${draft.question}」`,
    `追問：「${draft.followUp}」`,
    "若想取消，傳「取消照片」就可以了。"
  ].join("\n")
}

export const cancelPhotoPromptDraft = async (
  db: D1Database,
  householdId: number,
  senderId: string
): Promise<string> => {
  const existing = await loadPhotoDraft(db, householdId, senderId)
  if (!existing) return "目前沒有等待上傳的老照片喔 🌼"
  await clearPhotoDraft(db, householdId, senderId)
  return "已取消這次新增老照片 🌼"
}

export interface AdminPhotoUploadInput {
  householdId: number
  senderId: string
  messageId: string
  replyToken?: string
  isAuthorized: boolean
  nowMs?: number
}

export const handleAdminPhotoUpload = async (
  env: Env,
  db: D1Database,
  input: AdminPhotoUploadInput
): Promise<void> => {
  const { householdId, senderId, messageId, replyToken, isAuthorized } = input
  const nowMs = input.nowMs ?? Date.now()

  if (!isAuthorized) {
    safeLog({ type: "photo_upload_denied_non_admin" })
    await sendCaregiverFeedback(
      env,
      senderId,
      "目前只有家庭管理員可以新增老照片懷舊題喔，請聯絡管理員協助上傳 🙏",
      replyToken
    )
    return
  }

  const draft = await loadPhotoDraft(db, householdId, senderId)
  if (!draft) {
    await sendCaregiverFeedback(
      env,
      senderId,
      [
        "收到照片了！如果要把這張存成永久老照片懷舊題，請先傳：",
        "「新增照片 這張照片想問長輩什麼問題？」",
        "再把照片傳進來一次就可以囉 📷"
      ].join("\n"),
      replyToken
    )
    return
  }

  if (nowMs - draft.createdAtMs > PHOTO_DRAFT_TTL_MS) {
    await clearPhotoDraft(db, householdId, senderId)
    await sendCaregiverFeedback(
      env,
      senderId,
      "剛剛的照片指令已經超過 10 分鐘逾時了，請重新傳一次「新增照片 你的問題」再上傳照片喔 📷",
      replyToken
    )
    return
  }

  if (!env.VOICE_BUCKET || !env.VOICE_PUBLIC_BASE_URL) {
    safeLog({ type: "photo_r2_not_configured" })
    await sendOpsAlert("老照片上傳失敗：尚未設定 R2 bucket 或公開網址", env, householdId)
    await sendCaregiverFeedback(
      env,
      senderId,
      "⚠️ 系統尚未設定照片儲存空間（R2），這張照片還沒有加入題庫，請稍後再試或通知管理員。",
      replyToken
    )
    return
  }

  const fetched = await fetchImageContent(messageId, env.LINE_CHANNEL_ACCESS_TOKEN, MAX_PHOTO_BYTES)
  if (!fetched) {
    safeLog({ type: "photo_fetch_failed" })
    await sendOpsAlert("老照片上傳失敗：無法從 LINE 下載圖片內容", env, householdId)
    await sendCaregiverFeedback(
      env,
      senderId,
      "⚠️ 下載這張照片失敗了，你的問題我先幫你留著，請直接重傳一次照片即可。",
      replyToken
    )
    return
  }

  const format = fetched.tooLarge ? null : detectAllowedImageFormat(fetched.bytes)
  if (!format) {
    safeLog({ type: "photo_invalid_format" })
    await sendCaregiverFeedback(
      env,
      senderId,
      "這張檔案不是支援的圖片格式或超過 10 MB，請改傳 JPG 或 PNG 老照片喔（問題我先幫你留著）📷",
      replyToken
    )
    return
  }

  const key = buildPhotoR2Key(householdId, format.ext)
  try {
    await env.VOICE_BUCKET.put(key, fetched.bytes, {
      httpMetadata: { contentType: format.mimeType }
    })
  } catch {
    safeLog({ type: "photo_r2_put_failed" })
    await sendOpsAlert("老照片上傳至 R2 失敗，題庫尚未寫入", env, householdId)
    await sendCaregiverFeedback(
      env,
      senderId,
      "⚠️ 照片存檔失敗，沒有加入題庫。你的問題我先幫你留著，請稍後再重傳一次照片。",
      replyToken
    )
    return
  }

  const baseUrl = env.VOICE_PUBLIC_BASE_URL.replace(/\/+$/, "")
  const imageUrl = `${baseUrl}/${key}`
  let promptId: number
  try {
    promptId = await repo.createPhotoPrompt(db, {
      householdId,
      textZh: draft.question,
      followUpZh: draft.followUp,
      imageUrl
    })
  } catch {
    // D1 寫入失敗時盡力清掉剛上傳的 R2 副本，避免留下無對應題目的孤兒檔案。
    try {
      await env.VOICE_BUCKET.delete(key)
    } catch {
      safeLog({ type: "photo_r2_cleanup_failed" })
    }
    safeLog({ type: "photo_db_insert_failed" })
    await sendOpsAlert("老照片寫入 D1 題庫失敗，已嘗試清除 R2 暫存副本", env, householdId)
    await sendCaregiverFeedback(
      env,
      senderId,
      "⚠️ 寫入懷舊題庫失敗，這張照片尚未生效。你的問題我先幫你留著，請稍後再試一次。",
      replyToken
    )
    return
  }

  await clearPhotoDraft(db, householdId, senderId)
  safeLog({ type: "photo_prompt_created", status: 200, detail: String(promptId) })
  await sendCaregiverFeedback(
    env,
    senderId,
    [
      `✅ 已新增老照片懷舊題（編號 #${promptId}）！`,
      "照片已獨立存放在永久區（photos/），不會被 90 天語音清理規則刪除。",
      `問題：「${draft.question}」`,
      `追問：「${draft.followUp}」`
    ].join("\n"),
    replyToken
  )
}

export const handleAdminNonImageWhileDrafting = async (
  env: Env,
  db: D1Database,
  householdId: number,
  senderId: string,
  replyToken?: string,
  nowMs: number = Date.now()
): Promise<void> => {
  const draft = await loadPhotoDraft(db, householdId, senderId)
  if (!draft) return
  if (nowMs - draft.createdAtMs > PHOTO_DRAFT_TTL_MS) {
    await clearPhotoDraft(db, householdId, senderId)
    return
  }
  await sendCaregiverFeedback(
    env,
    senderId,
    "這則不是圖片檔案喔，請傳一張 JPG 或 PNG 老照片，或傳「取消照片」取消 📷",
    replyToken
  )
}
