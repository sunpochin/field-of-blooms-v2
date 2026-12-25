// 檔案用途：封裝 LINE Messaging API 的推送、回覆與內容下載操作。
// 所在層：src/line；隔離外部 LINE API 格式，讓 domain 流程只處理訊息意圖。
// 主要關聯：src/domain/dailyFlow.ts、src/voice/forward.ts 與 webhook route。

import { safeLog } from "../privacy/logGuard"
import type { LineQuickReplyItem } from "./types"

const LINE_PUSH_ENDPOINT = "https://api.line.me/v2/bot/message/push"
const LINE_REPLY_ENDPOINT = "https://api.line.me/v2/bot/message/reply"
const LINE_CONTENT_ENDPOINT = "https://api-data.line.me/v2/bot/message"

// 統一檢查並記錄 LINE API 非 2xx 狀態碼（不記錄訊息內容或 userId），避免靜默吞掉 400/429 錯誤。
const checkLineOk = (response: Response, endpoint: string): boolean => {
  if (!response.ok) {
    safeLog({ type: "line_api_error", detail: endpoint, status: response.status })
    return false
  }
  return true
}

export const pushText = async (
  userId: string,
  text: string,
  channelAccessToken: string,
  quickReply?: LineQuickReplyItem[]
): Promise<boolean> => {
  const response = await fetch(LINE_PUSH_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${channelAccessToken}`
    },
    body: JSON.stringify({
      to: userId,
      messages: [
        {
          type: "text",
          text,
          ...(quickReply ? { quickReply: { items: quickReply } } : {})
        }
      ]
    })
  })

  return checkLineOk(response, "push_text")
}

export const replyText = async (
  replyToken: string,
  text: string,
  channelAccessToken: string,
  quickReply?: LineQuickReplyItem[]
): Promise<boolean> => {
  const response = await fetch(LINE_REPLY_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${channelAccessToken}`
    },
    body: JSON.stringify({
      replyToken,
      messages: [
        {
          type: "text",
          text,
          ...(quickReply ? { quickReply: { items: quickReply } } : {})
        }
      ]
    })
  })

  return checkLineOk(response, "reply_text")
}

export interface VoiceAttachment {
  url: string
  durationMs: number
}

// 文字＋語音一次送出（給媽媽的訊息標配：看或聽她自己選）。
// quickReply 掛在最後一則（語音）上，LINE 只顯示最後一則訊息的快速回覆。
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

export const pushTextWithAudio = async (
  userId: string,
  text: string,
  voice: VoiceAttachment,
  channelAccessToken: string,
  quickReply?: LineQuickReplyItem[]
): Promise<boolean> => {
  const response = await fetch(LINE_PUSH_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${channelAccessToken}`
    },
    body: JSON.stringify({
      to: userId,
      messages: buildTextWithAudioMessages(text, voice, quickReply)
    })
  })

  return checkLineOk(response, "push_text_audio")
}

export const replyTextWithAudio = async (
  replyToken: string,
  text: string,
  voice: VoiceAttachment,
  channelAccessToken: string,
  quickReply?: LineQuickReplyItem[]
): Promise<boolean> => {
  const response = await fetch(LINE_REPLY_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${channelAccessToken}`
    },
    body: JSON.stringify({
      replyToken,
      messages: buildTextWithAudioMessages(text, voice, quickReply)
    })
  })

  return checkLineOk(response, "reply_text_audio")
}

// LINE 圖片訊息需要 originalContentUrl 與 previewImageUrl；
// 照片題的圖檔不大，兩者用同一張圖已足夠（省一次縮圖處理）。
export const pushImage = async (
  userId: string,
  imageUrl: string,
  channelAccessToken: string
): Promise<boolean> => {
  const response = await fetch(LINE_PUSH_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${channelAccessToken}`
    },
    body: JSON.stringify({
      to: userId,
      messages: [{ type: "image", originalContentUrl: imageUrl, previewImageUrl: imageUrl }]
    })
  })

  return checkLineOk(response, "push_image")
}

export const pushAudio = async (
  userId: string,
  audioUrl: string,
  durationMs: number,
  channelAccessToken: string
): Promise<boolean> => {
  const response = await fetch(LINE_PUSH_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${channelAccessToken}`
    },
    body: JSON.stringify({
      to: userId,
      messages: [
        {
          type: "audio",
          originalContentUrl: audioUrl,
          duration: Math.max(1, Math.round(durationMs))
        }
      ]
    })
  })

  return checkLineOk(response, "push_audio")
}

export interface FetchedAudio {
  bytes: ArrayBuffer
  mimeType: string
}

export const fetchAudioContent = async (
  messageId: string,
  channelAccessToken: string
): Promise<FetchedAudio | null> => {
  try {
    const response = await fetch(`${LINE_CONTENT_ENDPOINT}/${messageId}/content`, {
      headers: { Authorization: `Bearer ${channelAccessToken}` }
    })

    if (!response.ok) {
      safeLog({ type: "line_audio_fetch_error", status: response.status })
      return null
    }

    const bytes = await response.arrayBuffer()
    const contentType = response.headers.get("content-type")
    return {
      bytes,
      mimeType: contentType ? contentType.split(";")[0]!.trim() : "audio/m4a"
    }
  } catch {
    safeLog({ type: "line_audio_fetch_failed" })
    return null
  }
}
