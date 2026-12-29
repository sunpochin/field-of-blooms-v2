// 檔案用途：封裝 LINE Messaging API 的推送、回覆與內容下載操作。
// 所在層：src/line；隔離外部 LINE API 格式，讓 domain 流程只處理訊息意圖。
// 主要關聯：src/domain/dailyFlow.ts、src/voice/forward.ts 與 webhook route。

import { safeLog } from "../privacy/logGuard"
import type { LineQuickReplyItem } from "./types"

const LINE_PUSH_ENDPOINT = "https://api.line.me/v2/bot/message/push"
const LINE_REPLY_ENDPOINT = "https://api.line.me/v2/bot/message/reply"
const LINE_CONTENT_ENDPOINT = "https://api-data.line.me/v2/bot/message"

export interface VoiceAttachment {
  url: string
  durationMs: number
}

export interface FetchedMedia {
  bytes: ArrayBuffer
  mimeType: string
  tooLarge?: boolean
}

export type FetchedAudio = FetchedMedia

const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024

// 共用 LINE Content API 下載流程，避免語音與老照片各自重複錯誤處理與狀態碼日誌。
const fetchLineContent = async (
  messageId: string,
  channelAccessToken: string,
  defaultMimeType: string,
  errorLogType: string,
  failureLogType: string,
  maxBytes?: number,
  tooLargeLogType?: string
): Promise<FetchedMedia | null> => {
  try {
    const response = await fetch(`${LINE_CONTENT_ENDPOINT}/${messageId}/content`, {
      headers: { Authorization: `Bearer ${channelAccessToken}` }
    })

    if (!response.ok) {
      safeLog({ type: errorLogType, status: response.status })
      return null
    }

    const contentType = response.headers.get("content-type")
    const mimeType = contentType ? contentType.split(";")[0]!.trim() : defaultMimeType
    if (maxBytes !== undefined) {
      // 下載前先檢查 Content-Length，避免超大檔案直接被 arrayBuffer() 載入 Worker 記憶體。
      const rawLength = response.headers.get("content-length")
      const contentLength = rawLength ? Number(rawLength) : NaN
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await response.body?.cancel?.()
        if (tooLargeLogType) safeLog({ type: tooLargeLogType })
        return { bytes: new ArrayBuffer(0), mimeType, tooLarge: true }
      }
    }

    const bytes = await response.arrayBuffer()
    return { bytes, mimeType }
  } catch {
    safeLog({ type: failureLogType })
    return null
  }
}

export const fetchAudioContent = (
  messageId: string,
  channelAccessToken: string
): Promise<FetchedAudio | null> =>
  fetchLineContent(
    messageId,
    channelAccessToken,
    "audio/m4a",
    "line_audio_fetch_error",
    "line_audio_fetch_failed"
  )

export const fetchImageContent = (
  messageId: string,
  channelAccessToken: string,
  maxBytes: number = DEFAULT_MAX_IMAGE_BYTES
): Promise<FetchedMedia | null> =>
  fetchLineContent(
    messageId,
    channelAccessToken,
    "application/octet-stream",
    "line_image_fetch_error",
    "line_image_fetch_failed",
    maxBytes,
    "line_image_too_large"
  )

// 統一執行 LINE Messaging JSON POST 並記錄非 2xx 狀態碼（不記內容或 userId），避免靜默吞掉 400/429 錯誤。
const postLineJson = async (
  endpoint: string,
  channelAccessToken: string,
  payload: Record<string, unknown>,
  label: string
): Promise<boolean> => {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${channelAccessToken}`
    },
    body: JSON.stringify(payload)
  })
  if (!response.ok) {
    safeLog({ type: "line_api_error", detail: label, status: response.status })
    return false
  }
  return true
}

const buildTextMessage = (text: string, quickReply?: LineQuickReplyItem[]) => ({
  type: "text",
  text,
  ...(quickReply ? { quickReply: { items: quickReply } } : {})
})

// 文字＋語音一次送出；quickReply 掛在最後一則（語音）上，因 LINE 只顯示最後一則訊息的快速回覆。
const buildTextWithAudioMessages = (
  text: string,
  voice: VoiceAttachment,
  quickReply?: LineQuickReplyItem[]
): unknown[] => [
  { type: "text", text },
  {
    type: "audio",
    originalContentUrl: voice.url,
    // LINE Messaging API 規定 audio.duration 必須 >= 1 ms
    duration: Math.max(1, Math.round(voice.durationMs)),
    ...(quickReply ? { quickReply: { items: quickReply } } : {})
  }
]

export const pushText = (
  userId: string,
  text: string,
  channelAccessToken: string,
  quickReply?: LineQuickReplyItem[]
): Promise<boolean> =>
  postLineJson(
    LINE_PUSH_ENDPOINT,
    channelAccessToken,
    { to: userId, messages: [buildTextMessage(text, quickReply)] },
    "push_text"
  )

export const replyText = (
  replyToken: string,
  text: string,
  channelAccessToken: string,
  quickReply?: LineQuickReplyItem[]
): Promise<boolean> =>
  postLineJson(
    LINE_REPLY_ENDPOINT,
    channelAccessToken,
    { replyToken, messages: [buildTextMessage(text, quickReply)] },
    "reply_text"
  )

export const pushTextWithAudio = (
  userId: string,
  text: string,
  voice: VoiceAttachment,
  channelAccessToken: string,
  quickReply?: LineQuickReplyItem[]
): Promise<boolean> =>
  postLineJson(
    LINE_PUSH_ENDPOINT,
    channelAccessToken,
    { to: userId, messages: buildTextWithAudioMessages(text, voice, quickReply) },
    "push_text_audio"
  )

export const replyTextWithAudio = (
  replyToken: string,
  text: string,
  voice: VoiceAttachment,
  channelAccessToken: string,
  quickReply?: LineQuickReplyItem[]
): Promise<boolean> =>
  postLineJson(
    LINE_REPLY_ENDPOINT,
    channelAccessToken,
    { replyToken, messages: buildTextWithAudioMessages(text, voice, quickReply) },
    "reply_text_audio"
  )

// 照片題圖檔不大，originalContentUrl 與 previewImageUrl 共用同一張圖以省去額外縮圖處理。
export const pushImage = (
  userId: string,
  imageUrl: string,
  channelAccessToken: string
): Promise<boolean> =>
  postLineJson(
    LINE_PUSH_ENDPOINT,
    channelAccessToken,
    {
      to: userId,
      messages: [{ type: "image", originalContentUrl: imageUrl, previewImageUrl: imageUrl }]
    },
    "push_image"
  )

export const pushAudio = (
  userId: string,
  audioUrl: string,
  durationMs: number,
  channelAccessToken: string
): Promise<boolean> =>
  postLineJson(
    LINE_PUSH_ENDPOINT,
    channelAccessToken,
    {
      to: userId,
      messages: [
        {
          type: "audio",
          originalContentUrl: audioUrl,
          duration: Math.max(1, Math.round(durationMs))
        }
      ]
    },
    "push_audio"
  )
