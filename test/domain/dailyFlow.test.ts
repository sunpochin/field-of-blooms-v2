// 檔案用途：驗證每日出題、長輩回覆與照護通知的核心流程。
// 所在層：test/domain；以 FakeD1 與外部服務 mock 覆蓋 domain 行為。
// 主要關聯：src/domain/dailyFlow.ts、src/line/client.ts、src/telegram/client.ts。

import { describe, expect, it, vi, beforeEach } from "vitest"
import { FakeD1 } from "../testUtils/fakeD1"
import * as repo from "../../src/db/repo"
import type { Env } from "../../src/config/env"

vi.mock("../../src/line/client", () => ({
  pushText: vi.fn().mockResolvedValue(true),
  replyText: vi.fn().mockResolvedValue(true),
  pushAudio: vi.fn().mockResolvedValue(true),
  pushImage: vi.fn().mockResolvedValue(true),
  pushTextWithAudio: vi.fn().mockResolvedValue(true),
  replyTextWithAudio: vi.fn().mockResolvedValue(true),
  fetchAudioContent: vi.fn().mockResolvedValue(null)
}))
vi.mock("../../src/telegram/client", () => ({
  sendMessage: vi.fn().mockResolvedValue(true),
  sendVoice: vi.fn().mockResolvedValue(true),
  sendPhoto: vi.fn().mockResolvedValue(true),
  fetchVoiceContent: vi.fn().mockResolvedValue(null)
}))
vi.mock("../../src/ops/alert", () => ({
  sendOpsAlert: vi.fn().mockResolvedValue(undefined)
}))
vi.mock("../../src/voice/forward", () => ({
  forwardVoiceToSon: vi.fn().mockResolvedValue(undefined)
}))
vi.mock("../../src/voice/tts", () => ({
  synthesizeToR2: vi.fn().mockResolvedValue(null) // null → 純文字路徑，維持既有斷言
}))
vi.mock("../../src/domain/chat", () => ({
  generateMomReply: vi.fn().mockResolvedValue(null), // null → 走罐頭句，維持既有斷言
  recordExchange: vi.fn().mockResolvedValue(undefined),
  transcribeVoice: vi.fn().mockResolvedValue(null),
  CAP_MESSAGE: "cap",
  pickRandomSutra: vi.fn().mockReturnValue("《心經》"),
  generateSutraReply: vi.fn().mockResolvedValue("《心經》說：色即是空，溫暖的解釋。"),
  pickRandomQuranVerse: vi.fn().mockReturnValue({
    id: "93-3",
    reference: "《古蘭經》93:3〈晨光章〉",
    theme: "not_abandoned",
    verseZh: "你的主沒有離棄你，也沒有厭棄你。",
    verseId: "Tuhanmu tidak meninggalkan engkau dan tidak pula membencimu.",
    guidance: "用來安慰害怕老了、生病後被家人或世界丟下的人。"
  }),
  generateQuranReply: vi.fn().mockResolvedValue("今天想跟您分享《古蘭經》裡的一句話……"),
  pickRandomBibleVerse: vi.fn().mockReturnValue({
    id: "isaiah-46-4",
    reference: "《以賽亞書》46:4",
    verseZh: "直到你們年老，我仍這樣；直到你們髮白，我仍懷搋。",
    guidance: "用來陪伴害怕年老、需要被照顧的人。"
  }),
  generateBibleReply: vi.fn().mockResolvedValue("今天想跟您分享聖經裡的一句話……")
}))

const { askToday, handleMomMessage, resendToday, pushToMom } =
  await import("../../src/domain/dailyFlow")
const lineClient = await import("../../src/line/client")
const telegramClient = await import("../../src/telegram/client")
const opsAlert = await import("../../src/ops/alert")
const voiceForward = await import("../../src/voice/forward")
const chat = await import("../../src/domain/chat")
const tts = await import("../../src/voice/tts")

const asD1 = (fake: FakeD1) => fake as unknown as D1Database

const baseEnv: Env = {
  DB: undefined as unknown as D1Database,
  VOICE_BUCKET: undefined as unknown as R2Bucket,
  LINE_CHANNEL_SECRET: "secret",
  LINE_CHANNEL_ACCESS_TOKEN: "line-token",
  TELEGRAM_BOT_TOKEN: "tg-token",
  TELEGRAM_WEBHOOK_SECRET: "tg-secret",
  MOM_LINE_USER_ID: "MOM_LINE",
  LINE_GROUP_ID: "LINE_GROUP",
  MOM_TELEGRAM_CHAT_ID: "MOM_TG",
  SON_LINE_USER_ID: "SON_LINE",
  SON_TELEGRAM_CHAT_ID: "SON_TG"
}

describe("askToday", () => {
  let fake: FakeD1

  beforeEach(() => {
    fake = new FakeD1()
    vi.clearAllMocks()
    vi.setSystemTime(new Date("2026-07-06T02:00:00Z")) // 台北 10:00
  })

  it("does nothing while paused", async () => {
    await repo.setConfig(asD1(fake), "paused", "true")
    fake.addPrompt({ text_zh: "题目" })

    await askToday(baseEnv, asD1(fake))

    expect(fake.sessions).toHaveLength(0)
    expect(lineClient.pushText).not.toHaveBeenCalled()
  })

  it("alerts ops when the prompt bank is empty", async () => {
    await askToday(baseEnv, asD1(fake))

    expect(opsAlert.sendOpsAlert).toHaveBeenCalledWith(
      expect.stringContaining("沒有可用的題目"),
      baseEnv,
      1
    )
  })

  it("creates today's session and sends the question and caregiver notice to the LINE group", async () => {
    fake.addPrompt({ text_zh: "想吃蛋餅還是豆漿？" })

    await askToday(baseEnv, asD1(fake))

    const session = await repo.getSessionByDate(asD1(fake), "2026-07-06")
    expect(session?.state).toBe("ASKED")

    expect(lineClient.pushText).toHaveBeenCalledWith(
      "LINE_GROUP",
      "想吃蛋餅還是豆漿？",
      "line-token",
      expect.any(Array)
    )
    expect(lineClient.pushText).toHaveBeenCalledWith(
      "SON_LINE",
      expect.stringContaining("已送出"),
      "line-token"
    )
    // 暫停 Telegram 主動通知，避免同一份照護訊息繼續送到舊 bot。
    expect(telegramClient.sendMessage).not.toHaveBeenCalled()
  })

  it("uses short LINE quick reply labels while preserving full command text", async () => {
    fake.addPrompt({ text_zh: "想吃蛋餅還是豆漿？" })
    const lineOnlyEnv = { ...baseEnv, MOM_TELEGRAM_CHAT_ID: "" }

    await askToday(lineOnlyEnv, asD1(fake))

    // LINE quick reply 不能調字級；短 label 是給長輩辨識，完整 text 才是後台分類依據。
    expect(lineClient.pushText).toHaveBeenCalledWith(
      "LINE_GROUP",
      "想吃蛋餅還是豆漿？",
      "line-token",
      expect.arrayContaining([
        { type: "action", action: { type: "message", label: "東方智慧", text: "🌿 東方智慧" } },
        {
          type: "action",
          action: { type: "message", label: "古蘭經", text: "🌙 古蘭經的安慰" }
        }
      ])
    )
  })

  it("sends the photo first when the prompt is a reminiscence photo prompt", async () => {
    fake.addPrompt({
      category: "photo",
      text_zh: "這張照片裡是誰呀？",
      image_url: "https://pub.example/photos/waipo.jpg"
    })

    await askToday(baseEnv, asD1(fake))

    expect(lineClient.pushImage).toHaveBeenCalledWith(
      "LINE_GROUP",
      "https://pub.example/photos/waipo.jpg",
      "line-token"
    )
  })

  it("does not send an image for ordinary (non-photo) prompts", async () => {
    fake.addPrompt({ text_zh: "普通題目" })

    await askToday(baseEnv, asD1(fake))

    expect(lineClient.pushImage).not.toHaveBeenCalled()
    expect(telegramClient.sendPhoto).not.toHaveBeenCalled()
  })

  it("is idempotent: a second call the same day does not re-ask", async () => {
    fake.addPrompt({ text_zh: "题目" })
    await askToday(baseEnv, asD1(fake))
    vi.clearAllMocks()

    await askToday(baseEnv, asD1(fake))

    expect(lineClient.pushText).not.toHaveBeenCalled()
    expect(fake.sessions).toHaveLength(1)
  })
})

describe("handleMomMessage", () => {
  let fake: FakeD1

  beforeEach(async () => {
    fake = new FakeD1()
    vi.clearAllMocks()
    vi.setSystemTime(new Date("2026-07-06T02:00:00Z")) // 台北 10:00
    const prompt = fake.addPrompt({ text_zh: "题目", follow_up_zh: "還想多說一點嗎？" })
    await repo.createSession(asD1(fake), "2026-07-06", prompt.id)
  })

  it("ignores messages from anyone other than Mom", async () => {
    await handleMomMessage(baseEnv, asD1(fake), "SOMEONE_ELSE", {
      channel: "line",
      kind: "text",
      text: "嗨"
    })

    const session = await repo.getSessionByDate(asD1(fake), "2026-07-06")
    expect(session?.state).toBe("ASKED")
    expect(lineClient.replyText).not.toHaveBeenCalled()
  })

  it("first answer -> FOLLOWED_UP, sends the follow-up via LINE reply (not push), forwards to son", async () => {
    await handleMomMessage(baseEnv, asD1(fake), "MOM_LINE", {
      channel: "line",
      kind: "text",
      text: "蛋餅",
      lineReplyToken: "reply-token-1"
    })

    const session = await repo.getSessionByDate(asD1(fake), "2026-07-06")
    expect(session?.state).toBe("FOLLOWED_UP")
    expect(session?.answer_type).toBe("text")

    expect(lineClient.replyText).toHaveBeenCalledWith(
      "reply-token-1",
      "還想多說一點嗎？",
      "line-token",
      undefined
    )
    // 回應媽媽本人用 reply（免費）；轉送照護者改私訊兒子，避免洗版家庭群組。
    expect(lineClient.pushText).toHaveBeenCalledWith(
      "SON_LINE",
      expect.stringContaining("蛋餅"),
      "line-token"
    )
    expect(telegramClient.sendMessage).not.toHaveBeenCalled()
  })

  it("second answer -> DONE, sends the fixed thank-you", async () => {
    await repo.updateSessionState(asD1(fake), 1, "FOLLOWED_UP")

    await handleMomMessage(baseEnv, asD1(fake), "MOM_LINE", {
      channel: "line",
      kind: "text",
      text: "因為比較好吃",
      lineReplyToken: "reply-token-2"
    })

    const session = await repo.getSessionByDate(asD1(fake), "2026-07-06")
    expect(session?.state).toBe("DONE")
    expect(lineClient.replyText).toHaveBeenCalledWith(
      "reply-token-2",
      "謝謝您，我把這段話收好了 🌼",
      "line-token",
      undefined
    )
  })

  it("decline label -> DECLINED, warm good-night message, no son forward", async () => {
    await handleMomMessage(baseEnv, asD1(fake), "MOM_LINE", {
      channel: "line",
      kind: "text",
      text: "今天不想回答",
      lineReplyToken: "reply-token-3"
    })

    const session = await repo.getSessionByDate(asD1(fake), "2026-07-06")
    expect(session?.state).toBe("DECLINED")
    expect(lineClient.replyText).toHaveBeenCalledWith(
      "reply-token-3",
      expect.stringContaining("早點休息"),
      "line-token",
      undefined
    )
    expect(voiceForward.forwardVoiceToSon).not.toHaveBeenCalled()
  })

  it("skip label -> reassigns a different prompt, stays ASKED", async () => {
    const newPrompt = fake.addPrompt({ text_zh: "換一題後的題目" })

    await handleMomMessage(baseEnv, asD1(fake), "MOM_LINE", {
      channel: "line",
      kind: "text",
      text: "換一題",
      lineReplyToken: "reply-token-4"
    })

    const session = await repo.getSessionByDate(asD1(fake), "2026-07-06")
    expect(session?.state).toBe("ASKED")
    expect(session?.prompt_id).toBe(newPrompt.id)
    expect(lineClient.replyText).toHaveBeenCalledWith(
      "reply-token-4",
      "換一題後的題目",
      "line-token",
      expect.any(Array)
    )
  })

  it("voice answer forwards via the voice pipeline with the right source", async () => {
    await handleMomMessage(baseEnv, asD1(fake), "MOM_TG", {
      channel: "telegram",
      kind: "voice",
      voiceRefId: "file-123",
      durationMs: 15000
    })

    expect(voiceForward.forwardVoiceToSon).toHaveBeenCalledWith(
      baseEnv,
      expect.anything(),
      1,
      { channel: "telegram", refId: "file-123", durationMs: 15000 },
      undefined
    )
  })

  it("free chat: a message after DONE goes to the LLM companion instead of being ignored", async () => {
    await repo.updateSessionState(asD1(fake), 1, "DONE")
    vi.mocked(chat.generateMomReply).mockResolvedValueOnce("是喔？哪一段新聞讓妳最有感覺？")

    await handleMomMessage(baseEnv, asD1(fake), "MOM_LINE", {
      channel: "line",
      kind: "text",
      text: "今天新聞好可怕",
      lineReplyToken: "reply-token-5"
    })

    expect(chat.generateMomReply).toHaveBeenCalledWith(
      baseEnv,
      expect.anything(),
      expect.objectContaining({ mode: "chat", momText: "今天新聞好可怕" })
    )
    expect(chat.recordExchange).toHaveBeenCalledWith(
      expect.anything(),
      "今天新聞好可怕",
      "是喔？哪一段新聞讓妳最有感覺？",
      1
    )
    expect(lineClient.replyText).toHaveBeenCalledWith(
      "reply-token-5",
      "是喔？哪一段新聞讓妳最有感覺？",
      "line-token",
      expect.any(Array)
    )
  })

  it("attaches 小花田's voice to the reply when TTS succeeds", async () => {
    await repo.updateSessionState(asD1(fake), 1, "DONE")
    vi.mocked(chat.generateMomReply).mockResolvedValueOnce("好呀，我們來聊聊")
    vi.mocked(tts.synthesizeToR2).mockResolvedValueOnce({
      url: "https://pub.example/tts/x.wav",
      durationMs: 3000
    })

    await handleMomMessage(baseEnv, asD1(fake), "MOM_LINE", {
      channel: "line",
      kind: "text",
      text: "陪我聊聊",
      lineReplyToken: "reply-token-9"
    })

    expect(lineClient.replyTextWithAudio).toHaveBeenCalledWith(
      "reply-token-9",
      "好呀，我們來聊聊",
      { url: "https://pub.example/tts/x.wav", durationMs: 3000 },
      "line-token",
      expect.any(Array)
    )
    // 因為帶有 lineReplyToken，需驗證 Telegram 語音被正確抑止
    expect(telegramClient.sendVoice).not.toHaveBeenCalled()
    expect(lineClient.replyText).not.toHaveBeenCalled()
  })

  it("free chat still answers with a canned line when the LLM is unavailable", async () => {
    await repo.updateSessionState(asD1(fake), 1, "DONE")

    await handleMomMessage(baseEnv, asD1(fake), "MOM_LINE", {
      channel: "line",
      kind: "text",
      text: "在嗎",
      lineReplyToken: "reply-token-6"
    })

    expect(lineClient.replyText).toHaveBeenCalledWith(
      "reply-token-6",
      expect.stringContaining("我在聽"),
      "line-token",
      expect.any(Array)
    )
  })

  it("chat keeps working while paused (pause only stops the cron asks)", async () => {
    await repo.setConfig(asD1(fake), "paused", "true")

    await handleMomMessage(baseEnv, asD1(fake), "MOM_LINE", {
      channel: "line",
      kind: "text",
      text: "你好",
      lineReplyToken: "reply-token-7"
    })

    expect(lineClient.replyText).toHaveBeenCalled()
  })

  it("first answer uses the LLM contextual follow-up when available", async () => {
    vi.mocked(chat.generateMomReply).mockResolvedValueOnce("稀飯配什麼小菜最好吃？")

    await handleMomMessage(baseEnv, asD1(fake), "MOM_LINE", {
      channel: "line",
      kind: "text",
      text: "稀飯",
      lineReplyToken: "reply-token-8"
    })

    expect(chat.generateMomReply).toHaveBeenCalledWith(
      baseEnv,
      expect.anything(),
      expect.objectContaining({ mode: "follow_up", momText: "稀飯", question: "题目" })
    )
    expect(lineClient.replyText).toHaveBeenCalledWith(
      "reply-token-8",
      "稀飯配什麼小菜最好吃？",
      "line-token",
      undefined
    )
  })

  // 測試收到「點歌」按鈕回傳文字時，是否會將進行中的 Session 標記為婉拒 (DECLINED)，且不向 Telegram 發送重複通知
  it("intercepts MUSIC intent -> sends a random music prompt and changes the session state to DECLINED", async () => {
    fake.addPrompt({
      category: "music",
      text_zh: "🎵 鄧麗君的《我只在乎你》",
      follow_up_zh: "音樂追問"
    })

    await handleMomMessage(baseEnv, asD1(fake), "MOM_LINE", {
      channel: "line",
      kind: "text",
      text: "點歌",
      lineReplyToken: "music-reply-token"
    })

    // 驗證今日出題的 session 狀態自動轉為 DECLINED 婉拒以避免後續對話誤判定
    const session = await repo.getSessionByDate(asD1(fake), "2026-07-06")
    expect(session?.state).toBe("DECLINED")

    expect(lineClient.replyText).toHaveBeenCalledWith(
      "music-reply-token",
      expect.stringContaining("《我只在乎你》"),
      "line-token",
      expect.any(Array)
    )

    // 因為帶有 lineReplyToken，需驗證 Telegram 通知被正確抑止
    expect(telegramClient.sendMessage).not.toHaveBeenCalled()
  })

  // 測試收到「聊天」按鈕回傳文字時，是否會將進行中的 Session 標記為婉拒 (DECLINED)，且不向 Telegram 發送重複通知
  it("intercepts CHAT intent -> sends welcoming greeting and changes the session state to DECLINED", async () => {
    await handleMomMessage(baseEnv, asD1(fake), "MOM_LINE", {
      channel: "line",
      kind: "text",
      text: "聊天",
      lineReplyToken: "chat-reply-token"
    })

    // 驗證今日出題的 session 狀態自動轉為 DECLINED 婉拒以避免後續對話誤判定
    const session = await repo.getSessionByDate(asD1(fake), "2026-07-06")
    expect(session?.state).toBe("DECLINED")

    expect(lineClient.replyText).toHaveBeenCalledWith(
      "chat-reply-token",
      "好呀，想和我聊些什麼呢？用說的也可以喔！🌼",
      "line-token",
      expect.any(Array)
    )

    // 因為帶有 lineReplyToken，需驗證 Telegram 通知被正確抑止
    expect(telegramClient.sendMessage).not.toHaveBeenCalled()
  })

  // 測試收到「🌿 東方智慧」按鈕回傳文字時，是否會隨機抽經典並呼叫 Gemini 回覆，同時將進行中的 Session 標記為婉拒 (DECLINED)
  it("intercepts SUTRA intent -> sends warm scripture explanation and changes the session state to DECLINED", async () => {
    await handleMomMessage(baseEnv, asD1(fake), "MOM_LINE", {
      channel: "line",
      kind: "text",
      text: "🌿 東方智慧",
      lineReplyToken: "sutra-reply-token"
    })

    // 驗證今日出題的 session 狀態自動轉為 DECLINED 婉拒以避免後續對話誤判定
    const session = await repo.getSessionByDate(asD1(fake), "2026-07-06")
    expect(session?.state).toBe("DECLINED")

    expect(chat.pickRandomSutra).toHaveBeenCalled()
    expect(chat.generateSutraReply).toHaveBeenCalledWith(baseEnv, expect.anything(), "《心經》", 1)
    // 回歸你在 LINE 看到的錯誤：聽經不能掉到一般聊天，不然會回「想再多說一點嗎」。
    expect(chat.generateMomReply).not.toHaveBeenCalled()
    expect(lineClient.replyText).toHaveBeenCalledWith(
      "sutra-reply-token",
      "《心經》說：色即是空，溫暖的解釋。",
      "line-token",
      expect.any(Array)
    )

    // 因為帶有 lineReplyToken，需驗證 Telegram 通知被正確抑止
    expect(telegramClient.sendMessage).not.toHaveBeenCalled()
  })

  // 測試收到「🌙 古蘭經的安慰」按鈕回傳文字時，是否會隨機抽經文並呼叫 Gemini 回覆，同時將進行中的 Session 標記為婉拒 (DECLINED)
  it("intercepts QURAN intent -> sends warm Quran verse explanation and changes the session state to DECLINED", async () => {
    await handleMomMessage(baseEnv, asD1(fake), "MOM_LINE", {
      channel: "line",
      kind: "text",
      text: "🌙 古蘭經的安慰",
      lineReplyToken: "quran-reply-token"
    })

    // 驗證今日出題的 session 狀態自動轉為 DECLINED 婉拒以避免後續對話誤判定
    const session = await repo.getSessionByDate(asD1(fake), "2026-07-06")
    expect(session?.state).toBe("DECLINED")

    expect(chat.pickRandomQuranVerse).toHaveBeenCalled()
    expect(chat.generateQuranReply).toHaveBeenCalledWith(
      baseEnv,
      expect.anything(),
      expect.objectContaining({ id: "93-3" }),
      1
    )
    // 古蘭經陪伴不能掉到一般聊天，不然會回罐頭句「想再多說一點嗎」。
    expect(chat.generateMomReply).not.toHaveBeenCalled()
    expect(lineClient.replyText).toHaveBeenCalledWith(
      "quran-reply-token",
      "今天想跟您分享《古蘭經》裡的一句話……",
      "line-token",
      expect.any(Array)
    )

    // 因為帶有 lineReplyToken，需驗證 Telegram 通知被正確抑止
    expect(telegramClient.sendMessage).not.toHaveBeenCalled()
  })

  it("intercepts BIBLE intent -> sends warm Bible verse explanation and changes the session state to DECLINED", async () => {
    await handleMomMessage(baseEnv, asD1(fake), "MOM_LINE", {
      channel: "line",
      kind: "text",
      text: "✝️ 聖經智慧",
      lineReplyToken: "bible-reply-token"
    })

    const session = await repo.getSessionByDate(asD1(fake), "2026-07-06")
    expect(session?.state).toBe("DECLINED")
    expect(chat.pickRandomBibleVerse).toHaveBeenCalled()
    expect(chat.generateBibleReply).toHaveBeenCalledWith(
      baseEnv,
      expect.anything(),
      expect.objectContaining({ id: "isaiah-46-4" }),
      1
    )
    expect(chat.generateMomReply).not.toHaveBeenCalled()
    expect(lineClient.replyText).toHaveBeenCalledWith(
      "bible-reply-token",
      "今天想跟您分享聖經裡的一句話……",
      "line-token",
      expect.any(Array)
    )
  })
})

describe("resendToday — 立即出題不回確認文，直接（重新）推題目", () => {
  let fake: FakeD1

  beforeEach(() => {
    fake = new FakeD1()
    vi.clearAllMocks()
    vi.setSystemTime(new Date("2026-07-06T02:00:00Z"))
  })

  it("asks normally when no session exists yet", async () => {
    fake.addPrompt({ text_zh: "第一題" })

    await resendToday(baseEnv, asD1(fake))

    expect(lineClient.pushText).toHaveBeenCalledWith(
      "LINE_GROUP",
      "第一題",
      "line-token",
      expect.any(Array)
    )
  })

  it("re-pushes today's existing question instead of a no-op message", async () => {
    const prompt = fake.addPrompt({ text_zh: "今天的題目" })
    await repo.createSession(asD1(fake), "2026-07-06", prompt.id)
    vi.clearAllMocks()

    await resendToday(baseEnv, asD1(fake))

    expect(lineClient.pushText).toHaveBeenCalledWith(
      "LINE_GROUP",
      "今天的題目",
      "line-token",
      expect.any(Array)
    )
    expect(fake.sessions).toHaveLength(1) // 不重複開 session
  })
})

describe("pushToMom — LINE reply fallback 與失敗告警", () => {
  let fake: FakeD1

  beforeEach(() => {
    fake = new FakeD1()
    vi.clearAllMocks()
    vi.setSystemTime(new Date("2026-07-06T02:00:00Z"))
  })

  it("falls back from replyTextWithAudio to pushTextWithAudio when replyToken expires", async () => {
    vi.mocked(tts.synthesizeToR2).mockResolvedValueOnce({
      url: "https://pub.example/tts/a.wav",
      durationMs: 2500
    })
    vi.mocked(lineClient.replyTextWithAudio).mockResolvedValueOnce(false)

    const results = await pushToMom(baseEnv, asD1(fake), "嗨", false, "expired-token")

    expect(results).toEqual([true])
    expect(lineClient.replyTextWithAudio).toHaveBeenCalledOnce()
    expect(lineClient.pushTextWithAudio).toHaveBeenCalledWith(
      "LINE_GROUP",
      "嗨",
      { url: "https://pub.example/tts/a.wav", durationMs: 2500 },
      "line-token",
      undefined
    )
  })

  it("falls back from pushTextWithAudio to text-only pushText when audio push fails", async () => {
    vi.mocked(tts.synthesizeToR2).mockResolvedValueOnce({
      url: "https://pub.example/tts/a.wav",
      durationMs: 2500
    })
    vi.mocked(lineClient.pushTextWithAudio).mockResolvedValueOnce(false)

    const results = await pushToMom(baseEnv, asD1(fake), "純文字補送", false)

    expect(results).toEqual([true])
    expect(lineClient.pushTextWithAudio).toHaveBeenCalledOnce()
    expect(lineClient.pushText).toHaveBeenCalledWith(
      "LINE_GROUP",
      "純文字補送",
      "line-token",
      undefined
    )
  })

  it("fires sendOpsAlert in freeChat when both reply and push fail", async () => {
    vi.mocked(lineClient.replyText).mockResolvedValueOnce(false)
    vi.mocked(lineClient.pushText).mockResolvedValueOnce(false)

    await handleMomMessage(baseEnv, asD1(fake), "MOM_LINE", {
      channel: "line",
      kind: "text",
      text: "你好",
      lineReplyToken: "expired-token"
    })

    expect(opsAlert.sendOpsAlert).toHaveBeenCalledWith(
      expect.stringContaining("LINE 訊息送達長輩失敗"),
      baseEnv,
      1
    )
  })

  it("falls back to the originating DM userId instead of leaking to the household LINE group", async () => {
    vi.mocked(lineClient.replyText).mockResolvedValueOnce(false)

    await handleMomMessage(baseEnv, asD1(fake), "MOM_LINE", {
      channel: "line",
      kind: "text",
      text: "私聊測試",
      lineReplyToken: "expired-dm-token",
      lineReplyTargetId: "MOM_LINE"
    })

    expect(lineClient.pushText).toHaveBeenCalledWith(
      "MOM_LINE",
      expect.any(String),
      "line-token",
      expect.any(Array)
    )
    expect(lineClient.pushText).not.toHaveBeenCalledWith(
      "LINE_GROUP",
      expect.anything(),
      expect.anything(),
      expect.anything()
    )
  })

  it("alerts caregivers immediately on elder distress signal while still replying warmly", async () => {
    await handleMomMessage(baseEnv, asD1(fake), "MOM_LINE", {
      channel: "line",
      kind: "text",
      text: "我剛剛在客廳跌倒了",
      lineReplyToken: "distress-reply"
    })

    expect(opsAlert.sendOpsAlert).toHaveBeenCalledWith(
      expect.stringContaining("需要立即關心的訊息"),
      baseEnv,
      1
    )
    expect(lineClient.replyText).toHaveBeenCalledWith(
      "distress-reply",
      expect.any(String),
      "line-token",
      expect.any(Array)
    )
  })
})
