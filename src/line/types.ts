// 檔案用途：定義 LINE Webhook 事件與 Quick Reply 的共用 TypeScript 型別。
// 所在層：src/line；提供 eventParser 與 client 使用。
// 主要關聯：src/line/eventParser.ts、src/line/client.ts 與 src/routes/webhookLine.ts。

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
  roomId?: string
  text: string
}

export interface ParsedAudioEvent {
  replyToken?: string
  userId?: string
  groupId?: string
  roomId?: string
  messageId: string
  durationMs?: number
}

export interface ParsedOtherEvent {
  replyToken?: string
  userId?: string
  groupId?: string
  roomId?: string
  messageType: "sticker" | "image"
  // 只有 image 訊息需要攜帶 messageId 供照護者上傳老照片時下載原圖。
  messageId?: string
}
