import { describe, expect, it, vi, beforeEach } from "vitest"
import type { Env } from "../../src/config/env"

vi.mock("../../src/gemini/client", () => ({
  callGeminiTts: vi.fn()
}))

const { stripForSpeech, wavFromPcm, synthesizeToR2 } = await import("../../src/voice/tts")
const gemini = await import("../../src/gemini/client")

describe("stripForSpeech — 唸出來會怪的東西要先拿掉", () => {
  it("removes emoji", () => {
    expect(stripForSpeech("謝謝媽媽老師 🌼")).toBe("謝謝媽媽老師")
  })

  it("turns newlines into pauses", () => {
    expect(stripForSpeech("第一句\n第二句")).toBe("第一句，第二句")
  })

  it("caps the length", () => {
    expect(stripForSpeech("長".repeat(500)).length).toBeLessThanOrEqual(300)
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
})
