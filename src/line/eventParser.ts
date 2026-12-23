import type { LineEvent, LineWebhookBody, ParsedAudioEvent, ParsedTextEvent } from "./types"

const isMessageEventOfType = (event: LineEvent, messageType: string): boolean =>
  event.type === "message" && event.message?.type === messageType

export const parseTextEvents = (body: LineWebhookBody): ParsedTextEvent[] =>
  body.events
    .filter((event) => isMessageEventOfType(event, "text"))
    .map((event) => ({
      replyToken: event.replyToken,
      userId: event.source.userId,
      ...(event.source.groupId ? { groupId: event.source.groupId } : {}),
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
      messageId: event.message.id,
      ...(typeof event.message.duration === "number" ? { durationMs: event.message.duration } : {})
    }))
