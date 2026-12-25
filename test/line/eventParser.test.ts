// 檔案用途：驗證 LINE Webhook 事件解析器（文字、語音、貼圖／照片）。
// 所在層：test/line；覆蓋各類訊息萃取與欄位過濾。
// 主要關聯：src/line/eventParser.ts 與 src/line/types.ts。

import { describe, expect, it } from "vitest"
import { parseAudioEvents, parseOtherEvents, parseTextEvents } from "../../src/line/eventParser"
import type { LineWebhookBody } from "../../src/line/types"

describe("parseTextEvents", () => {
  it("extracts text events and ignores other message types", () => {
    const body: LineWebhookBody = {
      events: [
        {
          type: "message",
          replyToken: "r1",
          source: { userId: "U1" },
          message: { type: "text", text: "換一題" }
        },
        {
          type: "message",
          replyToken: "r2",
          source: { userId: "U1" },
          message: { type: "audio", id: "m1" }
        }
      ]
    }

    expect(parseTextEvents(body)).toEqual([{ replyToken: "r1", userId: "U1", text: "換一題" }])
  })

  it("keeps the LINE group id so proactive messages can return to that group", () => {
    const body: LineWebhookBody = {
      events: [
        {
          type: "message",
          source: { userId: "U1", groupId: "C123" },
          message: { type: "text", text: "嗨" }
        }
      ]
    }

    expect(parseTextEvents(body)).toEqual([{ userId: "U1", groupId: "C123", text: "嗨" }])
  })
})

describe("parseAudioEvents", () => {
  it("extracts audio events with duration", () => {
    const body: LineWebhookBody = {
      events: [
        {
          type: "message",
          replyToken: "r1",
          source: { userId: "U1" },
          message: { type: "audio", id: "m1", duration: 4200 }
        }
      ]
    }

    expect(parseAudioEvents(body)).toEqual([
      { replyToken: "r1", userId: "U1", messageId: "m1", durationMs: 4200 }
    ])
  })

  it("drops audio events without a message id", () => {
    const body: LineWebhookBody = {
      events: [
        { type: "message", replyToken: "r1", source: { userId: "U1" }, message: { type: "audio" } }
      ]
    }

    expect(parseAudioEvents(body)).toEqual([])
  })
})

describe("parseOtherEvents", () => {
  it("extracts sticker and image events for elder engagement", () => {
    const body: LineWebhookBody = {
      events: [
        {
          type: "message",
          replyToken: "r1",
          source: { userId: "U1", groupId: "G1" },
          message: { type: "sticker" }
        },
        {
          type: "message",
          replyToken: "r2",
          source: { userId: "U1" },
          message: { type: "image" }
        },
        {
          type: "message",
          replyToken: "r3",
          source: { userId: "U1" },
          message: { type: "text", text: "哈囉" }
        }
      ]
    }

    expect(parseOtherEvents(body)).toEqual([
      { replyToken: "r1", userId: "U1", groupId: "G1", messageType: "sticker" },
      { replyToken: "r2", userId: "U1", messageType: "image" }
    ])
  })
})
