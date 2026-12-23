import { describe, it, expect, vi, afterEach } from "vitest"
import type { Env } from "../../src/config/env"

vi.mock("../../src/domain/chat", () => ({
  transcribeVoice: vi.fn().mockResolvedValue("今天天氣很好"),
  generateMomReply: vi.fn().mockResolvedValue("真的呢，老師今天有出去走走嗎？🌼"),
  recordExchange: vi.fn().mockResolvedValue(undefined)
}))
vi.mock("../../src/voice/tts", () => ({
  synthesizeToR2: vi
    .fn()
    .mockResolvedValue({ url: "https://voice.example.com/tts/x.wav", durationMs: 4200 })
}))

const { speakerTurnRoute } = await import("../../src/routes/speakerTurn")
const chat = await import("../../src/domain/chat")
const tts = await import("../../src/voice/tts")

const DEVICE_SECRET = "test-device-secret"

const TEST_ENV = {
  SPEAKER_DEVICE_SECRET: DEVICE_SECRET,
  DB: {} as D1Database
} as Env

const fakeWavBody = (size = 64): Uint8Array => {
  const bytes = new Uint8Array(size)
  bytes.set([0x52, 0x49, 0x46, 0x46]) // "RIFF"
  return bytes
}

const signBytes = async (body: Uint8Array, secret: string): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  )
  const signature = await crypto.subtle.sign("HMAC", key, body)
  return btoa(String.fromCharCode(...new Uint8Array(signature)))
}

const postTurn = async (env: Env, body: Uint8Array, signature?: string) =>
  speakerTurnRoute.request(
    "/speaker/v1/turn",
    {
      method: "POST",
      headers: {
        "content-type": "audio/wav",
        ...(signature ? { "x-speaker-signature": signature } : {})
      },
      body
    },
    env
  )

describe("POST /speaker/v1/turn", () => {
  afterEach(() => {
    vi.clearAllMocks()
    // clearAllMocks 會清掉 mockResolvedValue，重設預設 happy-path 行為
    vi.mocked(chat.transcribeVoice).mockResolvedValue("今天天氣很好")
    vi.mocked(chat.generateMomReply).mockResolvedValue("真的呢，老師今天有出去走走嗎？🌼")
    vi.mocked(tts.synthesizeToR2).mockResolvedValue({
      url: "https://voice.example.com/tts/x.wav",
      durationMs: 4200
    })
  })

  it("returns 404 when SPEAKER_DEVICE_SECRET is not configured (fail-closed)", async () => {
    const envWithoutSecret = { DB: {} as D1Database } as Env
    const body = fakeWavBody()
    const signature = await signBytes(body, DEVICE_SECRET)

    const response = await postTurn(envWithoutSecret, body, signature)

    expect(response.status).toBe(404)
    expect(chat.transcribeVoice).not.toHaveBeenCalled()
  })

  it("rejects a missing or bogus signature with 401", async () => {
    const body = fakeWavBody()

    const missing = await postTurn(TEST_ENV, body)
    expect(missing.status).toBe(401)

    const bogus = await postTurn(TEST_ENV, body, "bogus")
    expect(bogus.status).toBe(401)
    expect(chat.transcribeVoice).not.toHaveBeenCalled()
  })

  it("rejects an empty body with 400", async () => {
    const body = new Uint8Array(0)
    const signature = await signBytes(body, DEVICE_SECRET)

    const response = await postTurn(TEST_ENV, body, signature)

    expect(response.status).toBe(400)
  })

  it("rejects an oversized body with 413", async () => {
    const body = fakeWavBody(2 * 1024 * 1024 + 1)
    const signature = await signBytes(body, DEVICE_SECRET)

    const response = await postTurn(TEST_ENV, body, signature)

    expect(response.status).toBe(413)
    expect(chat.transcribeVoice).not.toHaveBeenCalled()
  })

  it("runs the STT → chat → TTS pipeline and returns timings without recording history", async () => {
    const body = fakeWavBody()
    const signature = await signBytes(body, DEVICE_SECRET)

    const response = await postTurn(TEST_ENV, body, signature)

    expect(response.status).toBe(200)
    const json = (await response.json()) as {
      ok: boolean
      transcript: string
      reply: string
      audio: { url: string; durationMs: number }
      timings: { sttMs: number; chatMs: number; ttsMs: number; totalMs: number }
    }
    expect(json.ok).toBe(true)
    expect(json.transcript).toBe("今天天氣很好")
    expect(json.reply).toBe("真的呢，老師今天有出去走走嗎？🌼")
    expect(json.audio).toEqual({ url: "https://voice.example.com/tts/x.wav", durationMs: 4200 })
    expect(typeof json.timings.sttMs).toBe("number")
    expect(typeof json.timings.chatMs).toBe("number")
    expect(typeof json.timings.ttsMs).toBe("number")
    expect(typeof json.timings.totalMs).toBe("number")

    expect(chat.generateMomReply).toHaveBeenCalledWith(TEST_ENV, TEST_ENV.DB, {
      mode: "chat",
      momText: "今天天氣很好"
    })
    // spike 的核心約定：測試對話絕不進媽媽的聊天歷史
    expect(chat.recordExchange).not.toHaveBeenCalled()
  })

  it("returns 502 with failedStage stt and partial timings when transcription fails", async () => {
    vi.mocked(chat.transcribeVoice).mockResolvedValue(null)
    const body = fakeWavBody()
    const signature = await signBytes(body, DEVICE_SECRET)

    const response = await postTurn(TEST_ENV, body, signature)

    expect(response.status).toBe(502)
    const json = (await response.json()) as {
      ok: boolean
      failedStage: string
      timings: { sttMs: number; totalMs: number }
    }
    expect(json.ok).toBe(false)
    expect(json.failedStage).toBe("stt")
    expect(typeof json.timings.sttMs).toBe("number")
    expect(chat.generateMomReply).not.toHaveBeenCalled()
  })

  it("returns 502 with failedStage tts when speech synthesis fails", async () => {
    vi.mocked(tts.synthesizeToR2).mockResolvedValue(null)
    const body = fakeWavBody()
    const signature = await signBytes(body, DEVICE_SECRET)

    const response = await postTurn(TEST_ENV, body, signature)

    expect(response.status).toBe(502)
    const json = (await response.json()) as { failedStage: string }
    expect(json.failedStage).toBe("tts")
  })
})
