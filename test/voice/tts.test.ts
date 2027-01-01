// 檔案用途：驗證 TTS 語音前處理、WAV 標頭封裝與 R2 上傳邏輯。
// 所在層：test/voice；覆蓋字數上限、印尼文略讀與極短音訊長度保護。
// 主要關聯：src/voice/tts.ts 與 src/gemini/client.ts。

import { describe, expect, it, vi, beforeEach } from "vitest"
import type { Env } from "../../src/config/env"

vi.mock("../../src/gemini/client", () => ({
  callGeminiTts: vi.fn()
}))

const { stripForSpeech, wavFromPcm, bytesToBase64, base64ToBytes, synthesizeToR2 } =
  await import("../../src/voice/tts")
const gemini = await import("../../src/gemini/client")

describe("stripForSpeech — 唸出來會怪的東西要先拿掉", () => {
  it("removes emoji", () => {
    expect(stripForSpeech("謝謝媽媽老師 🌼")).toBe("謝謝媽媽老師")
  })

  it("turns newlines into pauses", () => {
    expect(stripForSpeech("第一句\n第二句")).toBe("第一句，第二句")
  })

  it("caps the length", () => {
    expect(stripForSpeech("長".repeat(800)).length).toBeLessThanOrEqual(600)
  })

  it("strips Indonesian translation lines and long Latin paragraphs while keeping short English phrases", () => {
    const quranText = [
      "《古蘭經》93:3–5〈晨光章〉",
      "繁體中文譯文：你的主沒有離棄你，也沒有厭棄你。",
      "印尼文正式譯文：Tuhanmu tidak meninggalkan engkau dan tidak pula membencimu.",
      "Dan sungguh, kelak Tuhanmu pasti memberikan karunia-Nya kepadamu.",
      "這段經文想告訴您，身邊一直有人陪著您，先喝口茶慢慢休息。"
    ].join("\n")

    const out = stripForSpeech(quranText)
    expect(out).toContain("你的主沒有離棄你")
    expect(out).toContain("身邊一直有人陪著您")
    expect(out).not.toContain("Tuhanmu")
    expect(out).not.toContain("kelak")
    expect(stripForSpeech("今天用 Duolingo 聽 Moon River 這首歌")).toContain("Duolingo")
    expect(stripForSpeech("今天用 Duolingo 聽 Moon River 這首歌")).toContain("Moon River")
  })

  it("removes URLs so links never get read aloud, keeps normal spaces (English songs)", () => {
    const out = stripForSpeech("聽聽這首歌 https://www.youtube.com/results?search_query=abc 好聽嗎")
    expect(out).not.toContain("http")
    expect(out).toContain("聽聽這首歌")
    expect(out).toContain("好聽嗎")
    expect(stripForSpeech("Moon River 這首歌")).toContain("Moon River")
  })
})

describe("wavFromPcm", () => {
  it("produces a valid RIFF/WAVE header with correct sizes", () => {
    const pcm = new Uint8Array(48000) // 1 秒（24kHz mono 16-bit）
    const wav = wavFromPcm(pcm)

    expect(wav.length).toBe(44 + 48000)
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe("RIFF")
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe("WAVE")

    const view = new DataView(wav.buffer)
    expect(view.getUint32(24, true)).toBe(24000) // sample rate
    expect(view.getUint32(40, true)).toBe(48000) // data size
  })

  it("supports custom sampleRate (e.g. 16000Hz for STT) and rejects invalid sampleRate", () => {
    const pcm = new Uint8Array(3200)
    const wav = wavFromPcm(pcm, 16000)
    const view = new DataView(wav.buffer)
    expect(view.getUint32(24, true)).toBe(16000)
    expect(view.getUint32(28, true)).toBe(32000)
    expect(() => wavFromPcm(pcm, 0)).toThrow(RangeError)
    expect(() => wavFromPcm(pcm, 16000.5)).toThrow(RangeError)
  })
})

describe("bytesToBase64 — 分段編碼避免大型音訊爆堆疊", () => {
  it("encodes empty, small, and >128KB buffers without stack overflow and round-trips", () => {
    expect(bytesToBase64(new Uint8Array(0))).toBe("")

    const large = new Uint8Array(150_000)
    for (let i = 0; i < large.length; i++) large[i] = i % 251
    const encoded = bytesToBase64(large)
    const decoded = base64ToBytes(encoded)
    expect(decoded).toEqual(large)
  })
})

describe("synthesizeToR2", () => {
  const put = vi.fn().mockResolvedValue(undefined)
  const baseEnv = {
    GEMINI_API_KEY: "key",
    VOICE_BUCKET: { put } as unknown as R2Bucket,
    VOICE_PUBLIC_BASE_URL: "https://pub.example"
  } as Env

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("returns null without API key / bucket / public URL (degrade to text-only)", async () => {
    expect(await synthesizeToR2({} as Env, "你好")).toBeNull()
    expect(await synthesizeToR2({ GEMINI_API_KEY: "k" } as Env, "你好")).toBeNull()
  })

  it("returns null when TTS fails", async () => {
    vi.mocked(gemini.callGeminiTts).mockResolvedValue(null)
    expect(await synthesizeToR2(baseEnv, "你好")).toBeNull()
  })

  it("uploads WAV to R2 and returns url + duration", async () => {
    // 4800 bytes PCM = 100ms
    const pcm = new Uint8Array(4800)
    vi.mocked(gemini.callGeminiTts).mockResolvedValue(btoa(String.fromCharCode(...pcm)))

    const result = await synthesizeToR2(baseEnv, "你好 🌼")

    expect(result).not.toBeNull()
    expect(result!.url).toMatch(/^https:\/\/pub\.example\/tts\/.+\.wav$/)
    expect(result!.durationMs).toBe(100)
    expect(put).toHaveBeenCalledOnce()
    const [key, body, opts] = put.mock.calls[0]!
    expect(key).toMatch(/^tts\//)
    expect((body as Uint8Array).length).toBe(44 + 4800)
    expect(opts).toEqual({ httpMetadata: { contentType: "audio/wav" } })
  })

  it("clamps ultra-short audio durationMs to at least 1 ms so LINE never rejects with 400", async () => {
    const tinyPcm = new Uint8Array(10)
    vi.mocked(gemini.callGeminiTts).mockResolvedValue(btoa(String.fromCharCode(...tinyPcm)))

    const result = await synthesizeToR2(baseEnv, "好")

    expect(result).not.toBeNull()
    expect(result!.durationMs).toBe(1)
  })
})
