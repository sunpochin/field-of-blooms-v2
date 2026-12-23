import { safeLog } from "../privacy/logGuard"

const apiBase = (token: string): string => `https://api.telegram.org/bot${token}`
const fileBase = (token: string): string => `https://api.telegram.org/file/bot${token}`

export interface TelegramKeyboardOption {
  text: string
}

export const sendMessage = async (
  chatId: string,
  text: string,
  botToken: string,
  quickReply?: TelegramKeyboardOption[]
): Promise<boolean> => {
  const response = await fetch(`${apiBase(botToken)}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      ...(quickReply
        ? {
            reply_markup: {
              keyboard: quickReply.map((option) => [{ text: option.text }]),
              one_time_keyboard: true,
              resize_keyboard: true
            }
          }
        : {})
    })
  })

  return response.ok
}

export const sendVoice = async (
  chatId: string,
  voiceUrl: string,
  durationSec: number,
  botToken: string,
  quickReply?: TelegramKeyboardOption[]
): Promise<boolean> => {
  // 為了避免語音訊息發送時將文字訊息的 Reply Keyboard 覆蓋或關閉，
  // 這裡允許語音訊息也攜帶 reply_markup，將按鈕固定在最後發送的語音訊息上。
  const response = await fetch(`${apiBase(botToken)}/sendVoice`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      voice: voiceUrl,
      duration: durationSec,
      ...(quickReply
        ? {
            reply_markup: {
              keyboard: quickReply.map((option) => [{ text: option.text }]),
              one_time_keyboard: true,
              resize_keyboard: true
            }
          }
        : {})
    })
  })

  return response.ok
}

export const sendPhoto = async (
  chatId: string,
  photoUrl: string,
  caption: string,
  botToken: string
): Promise<boolean> => {
  const response = await fetch(`${apiBase(botToken)}/sendPhoto`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, photo: photoUrl, caption })
  })

  return response.ok
}

export interface FetchedVoice {
  bytes: ArrayBuffer
  mimeType: string
}

export const fetchVoiceContent = async (
  fileId: string,
  botToken: string
): Promise<FetchedVoice | null> => {
  try {
    const fileInfoResponse = await fetch(`${apiBase(botToken)}/getFile?file_id=${fileId}`)
    if (!fileInfoResponse.ok) {
      safeLog({ type: "telegram_get_file_error", status: fileInfoResponse.status })
      return null
    }

    const fileInfo = (await fileInfoResponse.json()) as {
      ok: boolean
      result?: { file_path?: string }
    }
    const filePath = fileInfo.result?.file_path
    if (!fileInfo.ok || !filePath) {
      safeLog({ type: "telegram_get_file_missing_path" })
      return null
    }

    const contentResponse = await fetch(`${fileBase(botToken)}/${filePath}`)
    if (!contentResponse.ok) {
      safeLog({ type: "telegram_voice_download_error", status: contentResponse.status })
      return null
    }

    const bytes = await contentResponse.arrayBuffer()
    return { bytes, mimeType: "audio/ogg" }
  } catch {
    safeLog({ type: "telegram_voice_fetch_failed" })
    return null
  }
}
