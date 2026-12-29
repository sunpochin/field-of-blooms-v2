// 檔案用途：將 LINE Webhook JSON 解析為文字、語音與貼圖／照片事件。
// 所在層：src/line；隔離 LINE payload 格式細節。
// 主要關聯：src/line/types.ts 與 src/routes/webhookLine.ts。

import type {
  LineEvent,
  LineWebhookBody,
  ParsedAudioEvent,
  ParsedOtherEvent,
  ParsedTextEvent
} from "./types"

const isMessageEventOfType = (event: LineEvent, messageType: string): boolean =>
  event.type === "message" && event.message?.type === messageType

export const parseTextEvents = (body: LineWebhookBody): ParsedTextEvent[] =>
  body.events
    .filter((event) => isMessageEventOfType(event, "text"))
    .map((event) => ({
      replyToken: event.replyToken,
      userId: event.source.userId,
      ...(event.source.groupId ? { groupId: event.source.groupId } : {}),
      // 保留 roomId，讓多人聊天室同樣被視為共享對話而遮蔽敏感避開主題。
      ...(event.source.roomId ? { roomId: event.source.roomId } : {}),
      text: event.message?.text ?? ""
    }))

export const parseAudioEvents = (body: LineWebhookBody): ParsedAudioEvent[] =>
  body.events
    .filter((event) => isMessageEventOfType(event, "audio"))
    .filter(
      (event): event is LineEvent & { message: { type: string; id: string; duration?: number } } =>
        Boolean(event.message?.id)
    )
    .map((event) => ({
      replyToken: event.replyToken,
      userId: event.source.userId,
      ...(event.source.groupId ? { groupId: event.source.groupId } : {}),
      ...(event.source.roomId ? { roomId: event.source.roomId } : {}),
      messageId: event.message.id,
      ...(typeof event.message.duration === "number" ? { durationMs: event.message.duration } : {})
    }))

// 解析長輩常傳的貼圖與照片（早安圖、微笑、拍照），同時保留 image 的 messageId 供管理員私訊新增老照片懷舊題。
export const parseOtherEvents = (body: LineWebhookBody): ParsedOtherEvent[] =>
  body.events
    .filter(
      (
        event
      ): event is LineEvent & {
        message: { type: "sticker" | "image"; id?: string }
      } => isMessageEventOfType(event, "sticker") || isMessageEventOfType(event, "image")
    )
    .map((event) => ({
      replyToken: event.replyToken,
      userId: event.source.userId,
      ...(event.source.groupId ? { groupId: event.source.groupId } : {}),
      ...(event.source.roomId ? { roomId: event.source.roomId } : {}),
      messageType: event.message.type,
      ...(event.message.type === "image" && event.message.id ? { messageId: event.message.id } : {})
    }))
