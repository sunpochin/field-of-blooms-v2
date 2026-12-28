// 檔案用途：驗證家人文字／語音信箱會安全轉交給長輩、LINE 群組與同戶客廳平板。
// 所在層：test/domain；使用 FakeD1 與通道 mock 覆蓋白名單、R2、平板通知隔離與 fallback。
// 主要關聯：src/domain/familyMailbox.ts、src/domain/dailyFlow.ts、src/line/client.ts、src/voice/voiceCallRoom.ts。

import { describe, expect, it, vi, beforeEach } from "vitest"
import type { Env } from "../../src/config/env"
import { FakeD1 } from "../testUtils/fakeD1"

vi.mock("../../src/line/client", () => ({
  fetchAudioContent: vi.fn(),
  pushAudio: vi.fn().mockResolvedValue(true),
  replyText: vi.fn().mockResolvedValue(true)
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
const dailyFlow = await import("../../src/domain/dailyFlow")
const opsAlert = await import("../../src/ops/alert")
const asD1 = (fake: FakeD1) => fake as unknown as D1Database

const baseEnv = {
  LINE_CHANNEL_ACCESS_TOKEN: "line-token",
  MOM_LINE_USER_ID: "MOM_LINE",
  LINE_GROUP_ID: "LINE_GROUP",
  SON_LINE_USER_ID: "SON_LINE",
  VOICE_BUCKET: { put: vi.fn().mockResolvedValue(undefined) } as unknown as R2Bucket,
  VOICE_PUBLIC_BASE_URL: "https://pub.example"
} as Env

describe("isSonSender", () => {
  it("matches the son on LINE", () => {
    expect(isSonSender(baseEnv, "line", "SON_LINE")).toBe(true)
    expect(isSonSender(baseEnv, "line", "SOMEONE_ELSE")).toBe(false)
  })
})

describe("isFamilyMailboxSender", () => {
  it("allows the son plus comma-separated family members, without granting strangers access", () => {
    const env = {
      ...baseEnv,
      FAMILY_LINE_USER_IDS: " GRANDCHILD_LINE, AUNT_LINE "
    }

    expect(isFamilyMailboxSender(env, "line", "SON_LINE")).toBe(true)
    expect(isFamilyMailboxSender(env, "line", "GRANDCHILD_LINE")).toBe(true)
    expect(isFamilyMailboxSender(env, "line", "STRANGER_LINE")).toBe(false)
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

  it("notifies the matching household VoiceCallRoom with sanitized label and real durationMs", async () => {
    fake.addHousehold({ id: 2 })
    fake.addMember({ household_id: 2, role: "elder", line_user_id: "ELDER_HH2" })
    vi.mocked(lineClient.fetchAudioContent).mockResolvedValue({
      bytes: new ArrayBuffer(8),
      mimeType: "audio/m4a"
    })
    const roomFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ delivered: 1, messageId: "m-1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      })
    )
    const idFromName = vi.fn((name: string) => name as unknown as DurableObjectId)
    const get = vi.fn(() => ({ fetch: roomFetch }) as unknown as DurableObjectStub)
    const envWithRoom: Env = {
      ...baseEnv,
      VOICE_CALL_ROOM: { idFromName, get } as unknown as DurableObjectNamespace
    }

    await handleFamilyMailboxMessage(
      envWithRoom,
      asD1(fake),
      {
        channel: "line",
        kind: "voice",
        voiceRefId: "msg-tablet-1",
        durationMs: 0,
        senderLabel: "U1234567890abcdef1234567890abcdef"
      },
      2
    )

    expect(idFromName).toHaveBeenCalledWith("household-2")
    expect(roomFetch).toHaveBeenCalledTimes(1)
    const [url, init] = roomFetch.mock.calls[0]!
    expect(url).toBe("https://voice-room.internal/internal/mailbox-voice")
    const payload = JSON.parse(String(init?.body)) as Record<string, unknown>
    expect(payload).toMatchObject({
      householdId: 2,
      senderLabel: "家人",
      durationMs: 0
    })
    expect(String(payload.audioUrl)).toMatch(
      new RegExp(
        `^https://pub\\.example/mailbox/\\d{4}-\\d{2}-\\d{2}-\\d+-${payload.messageId}\\.m4a$`
      )
    )
    // 第 2 戶應推向第 2 戶長輩目標（絕不退回第 1 戶 LINE_GROUP），並保持 1000ms 下限避免 API 400
    expect(lineClient.pushAudio).toHaveBeenCalledWith(
      "ELDER_HH2",
      payload.audioUrl,
      1000,
      "line-token"
    )
    expect(opsAlert.sendOpsAlert).not.toHaveBeenCalled()
  })

  it("keeps kinship sender labels for tablet notifications and logs safely when tablet notify fails or is offline", async () => {
    vi.mocked(lineClient.fetchAudioContent).mockResolvedValue({
      bytes: new ArrayBuffer(8),
      mimeType: "audio/m4a"
    })
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    const roomFetch = vi
      .fn()
      .mockRejectedValueOnce(new Error("DO down"))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ delivered: 0, messageId: "m-2" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        })
      )
    const envWithRoom: Env = {
      ...baseEnv,
      VOICE_CALL_ROOM: {
        idFromName: vi.fn((name: string) => name as unknown as DurableObjectId),
        get: vi.fn(() => ({ fetch: roomFetch }) as unknown as DurableObjectStub)
      } as unknown as DurableObjectNamespace
    }

    try {
      await handleFamilyMailboxMessage(envWithRoom, asD1(fake), {
        channel: "line",
        kind: "voice",
        voiceRefId: "msg-tablet-fail",
        durationMs: 5200,
        senderLabel: "孫女"
      })
      const firstBody = JSON.parse(String(roomFetch.mock.calls[0]![1]?.body)) as Record<
        string,
        unknown
      >
      expect(firstBody.senderLabel).toBe("孫女")
      expect(firstBody.durationMs).toBe(5200)
      // 平板推播失敗不可阻斷 LINE 推播，也不可誤發 LINE 失敗告警
      expect(lineClient.pushAudio).toHaveBeenCalledTimes(1)
      expect(opsAlert.sendOpsAlert).not.toHaveBeenCalled()

      await handleFamilyMailboxMessage(envWithRoom, asD1(fake), {
        channel: "line",
        kind: "voice",
        voiceRefId: "msg-tablet-offline",
        durationMs: 3000,
        senderLabel: "兒子"
      })
      const loggedLines = logSpy.mock.calls.map((c) => String(c[0]))
      expect(loggedLines.some((l) => l.includes("mailbox_voice_tablet_notify_failed"))).toBe(true)
      expect(
        loggedLines.some(
          (l) => l.includes("mailbox_voice_tablet_notified") && l.includes('"status":0')
        )
      ).toBe(true)
      // 安全日誌不可洩漏 R2 音檔 URL
      expect(loggedLines.some((l) => l.includes("https://pub.example/mailbox/"))).toBe(false)
    } finally {
      logSpy.mockRestore()
    }
  })
})
