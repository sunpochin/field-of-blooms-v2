export interface TelegramUpdate {
  update_id: number
  message?: TelegramMessage
}

export interface TelegramMessage {
  message_id: number
  chat: { id: number }
  text?: string
  voice?: { file_id: string; duration: number; mime_type?: string }
}

export interface ParsedTextEvent {
  chatId: string
  text: string
}

export interface ParsedVoiceEvent {
  chatId: string
  fileId: string
  durationMs: number
}
