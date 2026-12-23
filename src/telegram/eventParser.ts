import type { ParsedTextEvent, ParsedVoiceEvent, TelegramUpdate } from "./types"

export const parseTextEvent = (update: TelegramUpdate): ParsedTextEvent | null => {
  const message = update.message
  if (!message || typeof message.text !== "string") return null

  return { chatId: String(message.chat.id), text: message.text }
}

export const parseVoiceEvent = (update: TelegramUpdate): ParsedVoiceEvent | null => {
  const voice = update.message?.voice
  if (!voice) return null

  return {
    chatId: String(update.message!.chat.id),
    fileId: voice.file_id,
    // Telegram 回傳的 duration 單位是秒，統一換算成毫秒以配合 LINE 的慣例。
    durationMs: voice.duration * 1000
  }
}
