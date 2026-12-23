import { describe, expect, it } from "vitest"
import { parseAudioEvents, parseTextEvents } from "../../src/line/eventParser"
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
