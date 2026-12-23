export interface LineQuickReplyItem {
  type: "action"
  action: {
    type: "message"
    label: string
    text: string
  }
}

export interface LineEvent {
  type: string
  replyToken?: string
  source: { userId?: string; groupId?: string; roomId?: string }
  message?: { type: string; id?: string; text?: string; duration?: number }
}

export interface LineWebhookBody {
  events: LineEvent[]
}

export interface ParsedTextEvent {
  replyToken?: string
  userId?: string
  groupId?: string
  text: string
}

export interface ParsedAudioEvent {
  replyToken?: string
  userId?: string
  groupId?: string
  messageId: string
  durationMs?: number
}
