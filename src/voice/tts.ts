// 檔案用途：將小花田回覆文字清洗後交由 Gemini TTS 合成語音 WAV，並存入 R2 供長輩播放。
// 所在層：src/voice；隔離 TTS 前處理、WAV 封裝與 R2 上傳，失敗時安全退回純文字。
// 主要關聯：src/gemini/client.ts、src/domain/dailyFlow.ts 與 R2 binding。

import type { Env } from "../config/env"
import { callGeminiTts } from "../gemini/client"
import { safeLog } from "../privacy/logGuard"
import { todayDateStr } from "../domain/time"
import { buildEphemeralVoiceKey } from "../config/r2Keys"

// LINE 官方文件只承認 m4a，但實測（2026-07-06，Android/iOS 皆有人驗證）
// 手機端用系統播放器、WAV 播放正常。WAV 可以在 Worker 內純 TS 產生
// （PCM + 44 byte header），不需要任何音訊編碼器，所以選它。
// 若未來 LINE 收緊格式，備案是改接輸出 m4a 的 TTS 服務。

const DEFAULT_TTS_MODEL = "gemini-2.5-flash-preview-tts"
const DEFAULT_TTS_VOICE = "Leda"
const SAMPLE_RATE = 24000
const BYTES_PER_MS = (SAMPLE_RATE * 2) / 1000 // mono 16-bit

// 2 倍長經文與白話解釋約 350～550 字；放寬至 600 字避免低視力長輩聽語音時被截在半句。
const MAX_SPEECH_LENGTH = 600

// 印尼文譯文保留在 LINE 文字訊息中供看護閱讀，但中文 TTS（Leda）唸長串印尼文會發音怪異又佔掉字數上限，
// 因此在語音前處理階段濾除「印尼文...：」標記行與獨立的長段純拉丁字母段落，同時保留像「Moon River」這類短英文歌名。
const stripIndonesianBlocksForSpeech = (text: string): string => {
  const withoutLabeledLines = text.replace(/^\s*印尼文[^：:\n]*[：:].*$/gm, "")
  return withoutLabeledLines
    .split("\n")
    .filter((line) => {
      const hasCjk = /[\u4e00-\u9fff]/.test(line)
      if (hasCjk) return true
      const latinWords = line.match(/[A-Za-zÀ-ÖØ-öø-ÿ'-]+/g)
      return (latinWords?.length ?? 0) < 6
    })
    .join("\n")
}

export const stripForSpeech = (text: string): string =>
  stripIndonesianBlocksForSpeech(text)
    .replace(/https?:\/\/\S+/g, "") // 連結不入語音（音樂題附 YouTube 連結，唸出來會是災難）
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{200D}]/gu, "")
    .replace(/[｜|~*_#>`]/g, "，")
    .replace(/\s*\n\s*/g, "，")
    .replace(/，{2,}/g, "，")
    .replace(/^，+|，+$/g, "")
    .trim()
    .slice(0, MAX_SPEECH_LENGTH)

export const base64ToBytes = (b64: string): Uint8Array => {
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

// 分段 8KB 轉碼，避免對超過 64KB 的 WAV/PCM buffer 使用展開運算子時觸發 Maximum call stack size exceeded。
const BASE64_CHUNK_BYTES = 8192
export const bytesToBase64 = (bytes: Uint8Array): string => {
  if (bytes.length === 0) return ""
  const chunks: string[] = []
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_BYTES) {
    const end = Math.min(i + BASE64_CHUNK_BYTES, bytes.length)
    chunks.push(String.fromCharCode(...bytes.subarray(i, end)))
  }
  return btoa(chunks.join(""))
}

export const wavFromPcm = (pcm: Uint8Array, sampleRate: number = SAMPLE_RATE): Uint8Array => {
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw new RangeError("sampleRate must be a positive integer")
  }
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
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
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
    // 加上隨機 UUID 防止公開 R2 網址遭時間戳枚舉或併發寫入覆蓋；並經由 r2Keys 護欄鎖定暫存語音前綴。
    const key = buildEphemeralVoiceKey(
      "tts/",
      `${todayDateStr()}-${Date.now()}-${crypto.randomUUID()}.wav`
    )

    await env.VOICE_BUCKET.put(key, wav, { httpMetadata: { contentType: "audio/wav" } })

    return {
      url: `${env.VOICE_PUBLIC_BASE_URL}/${key}`,
      // LINE Messaging API 要求 audio duration 至少 >= 1 ms，極短音訊不能送出 0 以免 400 錯誤。
      durationMs: Math.max(1, Math.round(pcm.length / BYTES_PER_MS))
    }
  } catch {
    safeLog({ type: "tts_store_failed" })
    return null
  }
}
