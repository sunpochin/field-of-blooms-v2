// 檔案用途：驗證家人文字／語音信箱會安全轉交給長輩與 LINE 群組。
// 所在層：test/domain；使用 FakeD1 與通道 mock 覆蓋白名單、R2 與 fallback。
// 主要關聯：src/domain/familyMailbox.ts、src/domain/dailyFlow.ts、src/line/client.ts。

import { describe, expect, it, vi, beforeEach } from "vitest"
import type { Env } from "../../src/config/env"
import { FakeD1 } from "../testUtils/fakeD1"

vi.mock("../../src/line/client", () => ({
  fetchAudioContent: vi.fn(),
  pushAudio: vi.fn().mockResolvedValue(true),
  replyText: vi.fn().mockResolvedValue(true)
}))
vi.mock("../../src/telegram/client", () => ({
  fetchVoiceContent: vi.fn(),
  sendVoice: vi.fn().mockResolvedValue(true)
}))
vi.mock("../../src/domain/dailyFlow", () => ({
  pushToMom: vi.fn().mockResolvedValue([true, true]),
  lineQuickReply: [{ type: "action", action: { type: "message", label: "聊天", text: "聊天" } }]
}))
vi.mock("../../src/ops/alert", () => ({
  sendOpsAlert: vi.fn().mockResolvedValue(undefined)
}))

const { handleFamilyMailboxMessage, isFamilyMailboxSender, isSonSender } =
  await import("../../src/domain/familyMailbox")
const lineClient = await import("../../src/line/client")
const telegramClient = await import("../../src/telegram/client")
const dailyFlow = await import("../../src/domain/dailyFlow")
const opsAlert = await import("../../src/ops/alert")
const asD1 = (fake: FakeD1) => fake as unknown as D1Database

const baseEnv = {
  LINE_CHANNEL_ACCESS_TOKEN: "line-token",
  MOM_LINE_USER_ID: "MOM_LINE",
  LINE_GROUP_ID: "LINE_GROUP",
  SON_LINE_USER_ID: "SON_LINE",
  SON_TELEGRAM_CHAT_ID: "SON_TG",
  MOM_TELEGRAM_CHAT_ID: "MOM_TG",
  TELEGRAM_BOT_TOKEN: "tg-token",
  VOICE_BUCKET: { put: vi.fn().mockResolvedValue(undefined) } as unknown as R2Bucket,
  VOICE_PUBLIC_BASE_URL: "https://pub.example"
} as Env

describe("isSonSender", () => {
  it("matches the son on each channel", () => {
    expect(isSonSender(baseEnv, "line", "SON_LINE")).toBe(true)
    expect(isSonSender(baseEnv, "telegram", "SON_TG")).toBe(true)
    expect(isSonSender(baseEnv, "line", "SOMEONE_ELSE")).toBe(false)
  })
})

describe("isFamilyMailboxSender", () => {
  it("allows the son plus comma-separated family members, without granting strangers access", () => {
    const env = {
      ...baseEnv,
      FAMILY_LINE_USER_IDS: " GRANDCHILD_LINE, AUNT_LINE ",
      FAMILY_TELEGRAM_CHAT_IDS: "888,999"
    }

    expect(isFamilyMailboxSender(env, "line", "SON_LINE")).toBe(true)
    expect(isFamilyMailboxSender(env, "line", "GRANDCHILD_LINE")).toBe(true)
    expect(isFamilyMailboxSender(env, "telegram", "888")).toBe(true)
    expect(isFamilyMailboxSender(env, "telegram", "777")).toBe(false)
  })
})

describe("handleFamilyMailboxMessage — 家人語音信箱", () => {
  let fake: FakeD1

  beforeEach(() => {
    fake = new FakeD1()
    vi.clearAllMocks()
  })

  it("relays son's text to mom with the 傳話 framing (auto-TTS via pushToMom)", async () => {
    await handleFamilyMailboxMessage(baseEnv, asD1(fake), {
      channel: "line",
      kind: "text",
      text: "媽，我週四回去看妳"
    })

    expect(dailyFlow.pushToMom).toHaveBeenCalledWith(
      baseEnv,
      expect.anything(),
      expect.stringContaining("媽，我週四回去看妳"),
      false,
      undefined,
      1
    )
    const text = vi.mocked(dailyFlow.pushToMom).mock.calls[0]![2]
    expect(text).toContain("兒子傳話")
  })

  it("uses generic family framing for non-son relatives", async () => {
    await handleFamilyMailboxMessage(baseEnv, asD1(fake), {
      channel: "line",
      kind: "text",
      text: "阿嬤，我放學了",
      senderLabel: "家人"
    })

    expect(dailyFlow.pushToMom).toHaveBeenCalledWith(
      baseEnv,
      expect.anything(),
      expect.stringContaining("家人傳話"),
      false,
      undefined,
      1
    )
  })

  it("replies in a LINE group with quick replies after relaying family text", async () => {
    await handleFamilyMailboxMessage(baseEnv, asD1(fake), {
      channel: "line",
      kind: "text",
      text: "阿嬤，我放學了",
      lineChatType: "group",
      lineReplyToken: "group-reply"
    })

    expect(lineClient.replyText).toHaveBeenCalledWith(
      "group-reply",
      "收到，我幫你轉告媽媽了 💌",
      "line-token",
      expect.any(Array)
    )
  })

  it("relays son's LINE voice to the LINE group: fetch → R2 → label + audio", async () => {
    vi.mocked(lineClient.fetchAudioContent).mockResolvedValue({
      bytes: new ArrayBuffer(8),
      mimeType: "audio/m4a"
    })

    await handleFamilyMailboxMessage(baseEnv, asD1(fake), {
      channel: "line",
      kind: "voice",
      voiceRefId: "msg-777",
      durationMs: 4000
    })

    expect(lineClient.fetchAudioContent).toHaveBeenCalledWith("msg-777", "line-token")
    expect(dailyFlow.pushToMom).toHaveBeenCalledWith(
      baseEnv,
      expect.anything(),
      expect.stringContaining("兒子傳話"),
      false,
      undefined,
      1
    )
    expect(lineClient.pushAudio).toHaveBeenCalledWith(
      "LINE_GROUP",
      expect.stringMatching(
        /^https:\/\/pub\.example\/mailbox\/\d{4}-\d{2}-\d{2}-\d+-[0-9a-f-]+\.m4a$/
      ),
      4000,
      "line-token"
    )
    expect(telegramClient.sendVoice).not.toHaveBeenCalled()
  })

  it("clamps missing or zero durationMs to 1000ms for mailbox LINE audio", async () => {
    vi.mocked(lineClient.fetchAudioContent).mockResolvedValue({
      bytes: new ArrayBuffer(8),
      mimeType: "audio/m4a"
    })

    await handleFamilyMailboxMessage(baseEnv, asD1(fake), {
      channel: "line",
      kind: "voice",
      voiceRefId: "msg-zero",
      durationMs: 0
    })

    expect(lineClient.pushAudio).toHaveBeenCalledWith(
      "LINE_GROUP",
      expect.any(String),
      1000,
      "line-token"
    )
  })

  it("alerts the son when his voice could not be delivered", async () => {
    vi.mocked(lineClient.fetchAudioContent).mockResolvedValue(null)

    await handleFamilyMailboxMessage(baseEnv, asD1(fake), {
      channel: "line",
      kind: "voice",
      voiceRefId: "msg-778",
      durationMs: 1000
    })

    expect(opsAlert.sendOpsAlert).toHaveBeenCalled()
    expect(lineClient.pushAudio).not.toHaveBeenCalled()
  })

  it("relays Telegram voice to the LINE group as an R2 link because LINE may not play ogg", async () => {
    vi.mocked(telegramClient.fetchVoiceContent).mockResolvedValue({
      bytes: new ArrayBuffer(8),
      mimeType: "audio/ogg"
    })

    await handleFamilyMailboxMessage(baseEnv, asD1(fake), {
      channel: "telegram",
      kind: "voice",
      voiceRefId: "file-1",
      durationMs: 1000
    })

    expect(lineClient.fetchAudioContent).not.toHaveBeenCalled()
    expect(lineClient.pushAudio).not.toHaveBeenCalled()
    expect(dailyFlow.pushToMom).toHaveBeenCalledWith(
      baseEnv,
      expect.anything(),
      expect.stringMatching(/語音放好了[\s\S]*mailbox\/.+\.ogg/),
      false,
      undefined,
      1
    )
    expect(telegramClient.sendVoice).not.toHaveBeenCalled()
  })
})
