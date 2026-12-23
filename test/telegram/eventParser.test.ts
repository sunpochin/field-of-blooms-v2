import { describe, expect, it } from "vitest"
import { parseTextEvent, parseVoiceEvent } from "../../src/telegram/eventParser"
import type { TelegramUpdate } from "../../src/telegram/types"

describe("parseTextEvent", () => {
  it("extracts chat id and text from a text message update", () => {
    const update: TelegramUpdate = {
      update_id: 1,
      message: { message_id: 1, chat: { id: 42 }, text: "換一題" }
    }

    expect(parseTextEvent(update)).toEqual({ chatId: "42", text: "換一題" })
  })

  it("returns null when there is no text message", () => {
    const update: TelegramUpdate = {
      update_id: 1,
      message: { message_id: 1, chat: { id: 42 }, voice: { file_id: "f1", duration: 5 } }
    }

    expect(parseTextEvent(update)).toBeNull()
  })
})

describe("parseVoiceEvent", () => {
  it("extracts chat id, file id, and converts duration to ms", () => {
    const update: TelegramUpdate = {
      update_id: 1,
      message: { message_id: 1, chat: { id: 42 }, voice: { file_id: "f1", duration: 12 } }
    }

    expect(parseVoiceEvent(update)).toEqual({ chatId: "42", fileId: "f1", durationMs: 12000 })
  })

  it("returns null when there is no voice message", () => {
    const update: TelegramUpdate = {
      update_id: 1,
      message: { message_id: 1, chat: { id: 42 }, text: "hi" }
    }

    expect(parseVoiceEvent(update)).toBeNull()
  })
})
