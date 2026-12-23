import type { Env } from "../config/env"
import { callGeminiTts } from "../gemini/client"
import { safeLog } from "../privacy/logGuard"
import { todayDateStr } from "../domain/time"

// LINE 官方文件只承認 m4a，但實測（2026-07-06，Android/iOS 皆有人驗證）
// 手機端用系統播放器、WAV 播放正常。WAV 可以在 Worker 內純 TS 產生
// （PCM + 44 byte header），不需要任何音訊編碼器，所以選它。
// 若未來 LINE 收緊格式，備案是改接輸出 m4a 的 TTS 服務。

const DEFAULT_TTS_MODEL = "gemini-2.5-flash-preview-tts"
const DEFAULT_TTS_VOICE = "Leda"
const SAMPLE_RATE = 24000
const BYTES_PER_MS = (SAMPLE_RATE * 2) / 1000 // mono 16-bit

// 唸出來會很怪的東西先拿掉：emoji、裝飾符號。長度上限防 TTS 費用失控。
const MAX_SPEECH_LENGTH = 300

export const stripForSpeech = (text: string): string =>
  text
    .replace(/https?:\/\/\S+/g, "") // 連結不入語音（音樂題附 YouTube 連結，唸出來會是災難）
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{200D}]/gu, "")
    .replace(/[｜|~*_#>`]/g, "，")
    .replace(/\s*\n\s*/g, "，")
    .replace(/，{2,}/g, "，")
    .trim()
    .slice(0, MAX_SPEECH_LENGTH)

const base64ToBytes = (b64: string): Uint8Array => {
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export const wavFromPcm = (pcm: Uint8Array): Uint8Array => {
  const header = new ArrayBuffer(44)
  const view = new DataView(header)
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i))
  }

  writeStr(0, "RIFF")
  view.setUint32(4, 36 + pcm.length, true)
  writeStr(8, "WAVE")
  writeStr(12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, SAMPLE_RATE, true)
  view.setUint32(28, SAMPLE_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeStr(36, "data")
  view.setUint32(40, pcm.length, true)

  const wav = new Uint8Array(44 + pcm.length)
  wav.set(new Uint8Array(header), 0)
  wav.set(pcm, 44)
  return wav
}

export interface SynthesizedVoice {
  url: string
  durationMs: number
}

// 文字 → 小花田的聲音 → R2 公開網址。任何一步失敗都回 null，
// 呼叫端退回純文字訊息——語音是加分，絕不能因為它壞掉而斷了對話。
export const synthesizeToR2 = async (env: Env, text: string): Promise<SynthesizedVoice | null> => {
  if (!env.GEMINI_API_KEY || !env.VOICE_BUCKET || !env.VOICE_PUBLIC_BASE_URL) return null

  const speech = stripForSpeech(text)
  if (speech.length === 0) return null

  const pcmB64 = await callGeminiTts(
    speech,
    env.GEMINI_API_KEY,
    env.GEMINI_TTS_MODEL ?? DEFAULT_TTS_MODEL,
    env.GEMINI_TTS_VOICE ?? DEFAULT_TTS_VOICE
  )
  if (!pcmB64) return null

  try {
    const pcm = base64ToBytes(pcmB64)
    const wav = wavFromPcm(pcm)
    const key = `tts/${todayDateStr()}-${Date.now()}.wav`

    await env.VOICE_BUCKET.put(key, wav, { httpMetadata: { contentType: "audio/wav" } })

    return {
      url: `${env.VOICE_PUBLIC_BASE_URL}/${key}`,
      durationMs: Math.round(pcm.length / BYTES_PER_MS)
    }
  } catch {
    safeLog({ type: "tts_store_failed" })
    return null
  }
}
