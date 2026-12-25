// 檔案用途：驗證媽媽語音抓取、R2 保存與 LINE 群組轉送／fallback。
// 所在層：test/voice；mock 外部通道，只檢查語音流程的通知選擇與失敗處理。
// 主要關聯：src/voice/forward.ts、src/line/client.ts、src/ops/alert.ts。

import { describe, it, expect, vi, beforeEach } from "vitest"
import type { Env } from "../../src/config/env"

vi.mock("../../src/line/client", () => ({
  fetchAudioContent: vi.fn(),
  pushAudio: vi.fn().mockResolvedValue(true),
  pushText: vi.fn().mockResolvedValue(true)
}))
vi.mock("../../src/telegram/client", () => ({
  fetchVoiceContent: vi.fn(),
  sendVoice: vi.fn().mockResolvedValue(true),
  sendMessage: vi.fn().mockResolvedValue(true)
}))
vi.mock("../../src/ops/alert", () => ({ sendOpsAlert: vi.fn().mockResolvedValue(undefined) }))

const { forwardVoiceToSon } = await import("../../src/voice/forward")
const lineClient = await import("../../src/line/client")
const telegramClient = await import("../../src/telegram/client")
const opsAlert = await import("../../src/ops/alert")

const makeBucket = () => ({ put: vi.fn().mockResolvedValue(undefined) })

const baseEnv = (bucket: ReturnType<typeof makeBucket>): Env =>
  ({
    DB: undefined as unknown as D1Database,
    VOICE_BUCKET: bucket as unknown as R2Bucket,
    LINE_CHANNEL_SECRET: "secret",
    LINE_CHANNEL_ACCESS_TOKEN: "line-token",
    TELEGRAM_BOT_TOKEN: "tg-token",
    TELEGRAM_WEBHOOK_SECRET: "tg-secret",
    MOM_LINE_USER_ID: "MOM_LINE",
    LINE_GROUP_ID: "LINE_GROUP",
    MOM_TELEGRAM_CHAT_ID: "MOM_TG",
    SON_LINE_USER_ID: "SON_LINE",
    SON_TELEGRAM_CHAT_ID: "SON_TG",
    VOICE_PUBLIC_BASE_URL: "https://voice.example.com"
  }) as Env

describe("forwardVoiceToSon — PLAN.md §5 語音轉送流程", () => {
  let bucket: ReturnType<typeof makeBucket>
  let env: Env

  beforeEach(() => {
    vi.clearAllMocks()
    bucket = makeBucket()
    env = baseEnv(bucket)
    vi.setSystemTime(new Date("2026-07-06T02:00:00Z"))
  })

  it("fetches from LINE, stores to R2 with a UUID-suffixed key, and pushes audio privately to the son", async () => {
    vi.mocked(lineClient.fetchAudioContent).mockResolvedValue({
      bytes: new ArrayBuffer(4),
      mimeType: "audio/m4a"
    })

    await forwardVoiceToSon(env, { channel: "line", refId: "msg-1", durationMs: 15000 })

    expect(lineClient.fetchAudioContent).toHaveBeenCalledWith("msg-1", "line-token")
    expect(bucket.put).toHaveBeenCalledTimes(1)
    const [key] = bucket.put.mock.calls[0]!
    expect(key).toMatch(/^voice\/2026-07-06-\d+-[0-9a-f-]+\.m4a$/)

    expect(lineClient.pushAudio).toHaveBeenCalledWith(
      "SON_LINE",
      expect.stringContaining(key),
      15000,
      "line-token"
    )
    expect(telegramClient.sendVoice).not.toHaveBeenCalled()
    expect(opsAlert.sendOpsAlert).not.toHaveBeenCalled()
  })

  it("clamps sub-second voice duration to positive ms so LINE never receives 0", async () => {
    vi.mocked(lineClient.fetchAudioContent).mockResolvedValue({
      bytes: new ArrayBuffer(4),
      mimeType: "audio/m4a"
    })

    await forwardVoiceToSon(env, { channel: "line", refId: "msg-short", durationMs: 400 })

    expect(lineClient.pushAudio).toHaveBeenCalledWith(
      "SON_LINE",
      expect.any(String),
      400,
      "line-token"
    )
  })

  it("fetches from Telegram with an .ogg extension when the source channel is telegram", async () => {
    vi.mocked(telegramClient.fetchVoiceContent).mockResolvedValue({
      bytes: new ArrayBuffer(4),
      mimeType: "audio/ogg"
    })

    await forwardVoiceToSon(env, { channel: "telegram", refId: "file-1", durationMs: 8000 })

    const [key] = bucket.put.mock.calls[0]!
    expect(key).toMatch(/\.ogg$/)
  })

  it("falls back to a text notice + ops alert when fetching the voice content fails", async () => {
    vi.mocked(lineClient.fetchAudioContent).mockResolvedValue(null)

    await forwardVoiceToSon(env, { channel: "line", refId: "msg-1", durationMs: 15000 })

    expect(bucket.put).not.toHaveBeenCalled()
    expect(lineClient.pushText).toHaveBeenCalledWith(
      "SON_LINE",
      expect.stringContaining("15 秒"),
      "line-token"
    )
    expect(opsAlert.sendOpsAlert).toHaveBeenCalledWith(expect.stringContaining("下載失敗"), env, 1)
  })

  it("falls back to a text notice + ops alert when the R2 put throws", async () => {
    vi.mocked(lineClient.fetchAudioContent).mockResolvedValue({
      bytes: new ArrayBuffer(4),
      mimeType: "audio/m4a"
    })
    bucket.put.mockRejectedValueOnce(new Error("r2 down"))

    await forwardVoiceToSon(env, { channel: "line", refId: "msg-1", durationMs: 15000 })

    expect(lineClient.pushAudio).not.toHaveBeenCalled()
    expect(lineClient.pushText).toHaveBeenCalled()
    expect(opsAlert.sendOpsAlert).toHaveBeenCalledWith(
      expect.stringContaining("存 R2 失敗"),
      env,
      1
    )
  })

  it("falls back to a text notice (no alert) when VOICE_PUBLIC_BASE_URL is not configured", async () => {
    vi.mocked(lineClient.fetchAudioContent).mockResolvedValue({
      bytes: new ArrayBuffer(4),
      mimeType: "audio/m4a"
    })
    const envWithoutPublicUrl = { ...env, VOICE_PUBLIC_BASE_URL: undefined }

    await forwardVoiceToSon(envWithoutPublicUrl, {
      channel: "line",
      refId: "msg-1",
      durationMs: 15000
    })

    expect(lineClient.pushAudio).not.toHaveBeenCalled()
    expect(lineClient.pushText).toHaveBeenCalled()
    expect(opsAlert.sendOpsAlert).not.toHaveBeenCalled()
  })

  it("falls back to a text notice + ops alert when LINE fails to deliver the audio", async () => {
    vi.mocked(lineClient.fetchAudioContent).mockResolvedValue({
      bytes: new ArrayBuffer(4),
      mimeType: "audio/m4a"
    })
    vi.mocked(lineClient.pushAudio).mockResolvedValueOnce(false)

    await forwardVoiceToSon(env, { channel: "line", refId: "msg-1", durationMs: 15000 })

    expect(lineClient.pushText).toHaveBeenCalled()
    expect(opsAlert.sendOpsAlert).toHaveBeenCalledWith(
      expect.stringContaining("照護者 LINE"),
      env,
      1
    )
  })
})
