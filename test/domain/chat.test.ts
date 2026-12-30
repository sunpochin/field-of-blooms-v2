// 檔案用途：測試小花田對話生成、經文陪伴、Duolingo 關心、聚會提醒與餐點問候邏輯。
// 所在層：test/domain；以 FakeD1 與 mock 模型驗證額度、過濾與提示詞組裝。
// 主要關聯：src/domain/chat.ts、src/gemini/client.ts 與 src/openai/client.ts。

import { describe, expect, it, vi, beforeEach } from "vitest"
import { FakeD1 } from "../testUtils/fakeD1"
import * as repo from "../../src/db/repo"
import type { Env } from "../../src/config/env"

vi.mock("../../src/gemini/client", () => ({
  callGemini: vi.fn()
}))

vi.mock("../../src/openai/client", () => ({
  callOpenAi: vi.fn()
}))

const {
  generateMomReply,
  recordExchange,
  CAP_MESSAGE,
  generateSutraReply,
  pickRandomSutra,
  generateQuranReply,
  pickRandomQuranVerse,
  generateBibleReply,
  pickRandomBibleVerse,
  generateDuolingoCheckIn,
  generateReheGatheringReminder,
  generateMealCheckIn,
  generateWalkCheckIn
} = await import("../../src/domain/chat")
const gemini = await import("../../src/gemini/client")
const openai = await import("../../src/openai/client")

const asD1 = (fake: FakeD1) => fake as unknown as D1Database

const baseEnv = {
  GEMINI_API_KEY: "test-key",
  GEMINI_TEXT_MODEL: "gemini-test"
} as Env

describe("generateMomReply", () => {
  let fake: FakeD1

  beforeEach(() => {
    fake = new FakeD1()
    vi.clearAllMocks()
  })

  it("returns null when no API key is configured (caller falls back to canned)", async () => {
    const reply = await generateMomReply({} as Env, asD1(fake), { mode: "chat", momText: "你好" })
    expect(reply).toBeNull()
    expect(gemini.callGemini).not.toHaveBeenCalled()
  })

  it("returns the trimmed LLM reply when it passes the safety filter", async () => {
    vi.mocked(gemini.callGemini).mockResolvedValue("  說得真好 🌼\n那後來呢？  ")

    const reply = await generateMomReply(baseEnv, asD1(fake), {
      mode: "chat",
      momText: "我年輕時教過書"
    })

    expect(reply).toBe("說得真好 🌼\n那後來呢？")
  })

  it("returns null when the LLM reply contains a blocked word", async () => {
    vi.mocked(gemini.callGemini).mockResolvedValue("妳是不是有點失智了")

    const reply = await generateMomReply(baseEnv, asD1(fake), {
      mode: "chat",
      momText: "我又忘記了"
    })

    expect(reply).toBeNull()
  })

  it("rejects replies that become empty after removing the opening address", async () => {
    vi.mocked(gemini.callGemini).mockResolvedValue("老師，  ")

    const reply = await generateMomReply(baseEnv, asD1(fake), { mode: "chat", momText: "你好" })

    expect(reply).toBeNull()
  })

  it("returns null when the LLM call fails", async () => {
    vi.mocked(gemini.callGemini).mockResolvedValue(null)

    const reply = await generateMomReply(baseEnv, asD1(fake), { mode: "chat", momText: "你好" })

    expect(reply).toBeNull()
  })

  it("returns the warm cap message once the daily turn cap is reached", async () => {
    await repo.setConfig(asD1(fake), "chat_daily_cap", "2")
    await repo.addChatTurn(asD1(fake), "mom", "一")
    await repo.addChatTurn(asD1(fake), "mom", "二")

    const reply = await generateMomReply(baseEnv, asD1(fake), { mode: "chat", momText: "三" })

    expect(reply).toBe(CAP_MESSAGE)
    expect(gemini.callGemini).not.toHaveBeenCalled()
  })

  it("injects family facts from D1 into the prompt (long-term memory)", async () => {
    await repo.setConfig(asD1(fake), "family_facts", "她在高雄教英文")
    vi.mocked(gemini.callGemini).mockResolvedValue("好的 🌼")

    await generateMomReply(baseEnv, asD1(fake), { mode: "chat", momText: "你好" })

    const promptArg = vi.mocked(gemini.callGemini).mock.calls[0]![0]
    expect(promptArg).toContain("她在高雄教英文")
  })

  it("feeds recent history into the prompt", async () => {
    await recordExchange(asD1(fake), "我今天吃了稀飯", "稀飯配什麼最好吃？")
    vi.mocked(gemini.callGemini).mockResolvedValue("醬瓜很讚喔 🌼")

    await generateMomReply(baseEnv, asD1(fake), { mode: "chat", momText: "配醬瓜" })

    const promptArg = vi.mocked(gemini.callGemini).mock.calls[0]![0]
    expect(promptArg).toContain("我今天吃了稀飯")
    expect(promptArg).toContain("稀飯配什麼最好吃？")
    expect(promptArg).toContain("配醬瓜")
  })
})

describe("recordExchange", () => {
  it("stores both sides of the exchange for future context", async () => {
    const fake = new FakeD1()

    await recordExchange(asD1(fake), "我想聊聊", "好呀，想聊什麼？")

    expect(fake.chatTurns).toHaveLength(2)
    expect(fake.chatTurns[0]).toMatchObject({ role: "mom", content: "我想聊聊" })
    expect(fake.chatTurns[1]).toMatchObject({ role: "bot", content: "好呀，想聊什麼？" })
  })
})

describe("pickRandomSutra", () => {
  it("picks a random scripture name from the SUTRAS list", () => {
    const sutra = pickRandomSutra()
    expect(sutra).toBeDefined()
    expect(typeof sutra).toBe("string")
    expect(sutra.startsWith("《")).toBe(true)
  })
})

describe("generateSutraReply", () => {
  let fake: FakeD1

  beforeEach(() => {
    fake = new FakeD1()
    vi.clearAllMocks()
  })

  it("returns fallback message when no API key is configured", async () => {
    const reply = await generateSutraReply({} as Env, asD1(fake), "《心經》")
    // 產品人設已統一為小花田；這裡守住 fallback 不呼叫外部模型，而不是回頭要求舊名稱。
    expect(reply).toContain("小花田的腦袋突然有點迷糊")
    expect(gemini.callGemini).not.toHaveBeenCalled()
  })

  it("returns the warm cap message once the daily turn cap is reached", async () => {
    await repo.setConfig(asD1(fake), "chat_daily_cap", "2")
    await repo.addChatTurn(asD1(fake), "mom", "對話1")
    await repo.addChatTurn(asD1(fake), "mom", "對話2")

    const reply = await generateSutraReply(baseEnv, asD1(fake), "《心經》")
    expect(reply).toBe(CAP_MESSAGE)
    expect(gemini.callGemini).not.toHaveBeenCalled()
  })

  it("returns fallback message when the Gemini reply is blocked by sensitive filter", async () => {
    vi.mocked(gemini.callGemini).mockResolvedValue("妳是不是有點失智了")

    const reply = await generateSutraReply(baseEnv, asD1(fake), "《心經》")
    expect(reply).toContain("生命就像四季的變化")
  })

  it("returns fallback message when the Gemini call fails", async () => {
    vi.mocked(gemini.callGemini).mockResolvedValue(null)

    const reply = await generateSutraReply(baseEnv, asD1(fake), "《心經》")
    expect(reply).toContain("生命就像四季的變化")
  })

  it("returns the trimmed Gemini response on success", async () => {
    vi.mocked(gemini.callGemini).mockResolvedValue("  《心經》說：色即是空...  ")

    const reply = await generateSutraReply(baseEnv, asD1(fake), "《心經》")
    expect(reply).toBe("《心經》說：色即是空...")
  })

  it("injects family facts from D1 into the prompt", async () => {
    await repo.setConfig(asD1(fake), "family_facts", "她在高雄教英文")
    vi.mocked(gemini.callGemini).mockResolvedValue("好的 🌼")

    await generateSutraReply(baseEnv, asD1(fake), "《心經》")

    const promptArg = vi.mocked(gemini.callGemini).mock.calls[0]![0]
    expect(promptArg).toContain("她在高雄教英文")
    expect(promptArg).toContain("《心經》")
  })

  it("uses Gemini instead of GPT even when OPENAI_API_KEY is configured", async () => {
    vi.mocked(gemini.callGemini).mockResolvedValue("  《心經》說：色即是空...  ")

    const reply = await generateSutraReply(
      { ...baseEnv, OPENAI_API_KEY: "openai-test-key", OPENAI_TEXT_MODEL: "gpt-5.4-mini" } as Env,
      asD1(fake),
      "《心經》"
    )

    expect(reply).toBe("《心經》說：色即是空...")
    expect(gemini.callGemini).toHaveBeenCalled()
    expect(openai.callOpenAi).not.toHaveBeenCalled()
  })

  it("returns fallback without calling OpenAI when only OPENAI_API_KEY is configured", async () => {
    const reply = await generateSutraReply(
      { OPENAI_API_KEY: "openai-test-key", OPENAI_TEXT_MODEL: "gpt-5.4-mini" } as Env,
      asD1(fake),
      "《心經》"
    )

    expect(reply).toContain("小花田的腦袋突然有點迷糊")
    expect(openai.callOpenAi).not.toHaveBeenCalled()
    expect(gemini.callGemini).not.toHaveBeenCalled()
  })
})

describe("pickRandomQuranVerse", () => {
  it("picks a verse from the daily verse bank", () => {
    const verse = pickRandomQuranVerse()
    expect(verse).toBeDefined()
    expect(verse.reference.startsWith("《古蘭經》")).toBe(true)
    expect(verse.verseZh.length).toBeGreaterThan(0)
    expect(verse.verseId.length).toBeGreaterThan(0)
  })
})

describe("generateQuranReply", () => {
  let fake: FakeD1
  const verse = pickRandomQuranVerse()

  beforeEach(() => {
    fake = new FakeD1()
    vi.clearAllMocks()
  })

  it("returns fallback message when no API key is configured", async () => {
    const reply = await generateQuranReply({} as Env, asD1(fake), verse)
    // 產品人設已統一為小花田；這裡守住 fallback 不呼叫外部模型，而不是回頭要求舊名稱。
    expect(reply).toContain("小花田的腦袋突然有點迷糊")
    expect(gemini.callGemini).not.toHaveBeenCalled()
  })

  it("returns the warm cap message once the daily turn cap is reached", async () => {
    await repo.setConfig(asD1(fake), "chat_daily_cap", "2")
    await repo.addChatTurn(asD1(fake), "mom", "對話1")
    await repo.addChatTurn(asD1(fake), "mom", "對話2")

    const reply = await generateQuranReply(baseEnv, asD1(fake), verse)
    expect(reply).toBe(CAP_MESSAGE)
    expect(gemini.callGemini).not.toHaveBeenCalled()
  })

  it("returns fallback message when the Gemini reply is blocked by sensitive filter", async () => {
    vi.mocked(gemini.callGemini).mockResolvedValue("妳是不是有點失智了")

    const reply = await generateQuranReply(baseEnv, asD1(fake), verse)
    expect(reply).toContain("不是一個人在承受")
  })

  it("returns fallback message when the Gemini call fails", async () => {
    vi.mocked(gemini.callGemini).mockResolvedValue(null)

    const reply = await generateQuranReply(baseEnv, asD1(fake), verse)
    expect(reply).toContain("不是一個人在承受")
  })

  it("returns the trimmed Gemini response on success", async () => {
    vi.mocked(gemini.callGemini).mockResolvedValue("  今天想跟您分享《古蘭經》裡的一句話……  ")

    const reply = await generateQuranReply(baseEnv, asD1(fake), verse)
    expect(reply).toBe("今天想跟您分享《古蘭經》裡的一句話……")
  })

  it("allows 2x bilingual Quran replies over 500 chars without falling back", async () => {
    const longReply =
      `《古蘭經》93:3–5〈晨光章〉\n${"中文經文與溫暖白話安慰".repeat(25)}\n印尼文：Tuhanmu tidak meninggalkan engkau.`.slice(
        0,
        620
      )
    vi.mocked(gemini.callGemini).mockResolvedValue(longReply)

    const reply = await generateQuranReply(baseEnv, asD1(fake), verse)

    expect(reply).toBe(longReply)
  })

  it("injects family facts and the selected verse into the prompt", async () => {
    await repo.setConfig(asD1(fake), "family_facts", "她在高雄教英文")
    vi.mocked(gemini.callGemini).mockResolvedValue("好的 🌼")

    await generateQuranReply(baseEnv, asD1(fake), verse)

    const promptArg = vi.mocked(gemini.callGemini).mock.calls[0]![0]
    expect(promptArg).toContain("她在高雄教英文")
    expect(promptArg).toContain(verse.reference)
    expect(promptArg).toContain(verse.verseZh)
    expect(promptArg).toContain(verse.verseId)
  })

  it("uses Gemini instead of GPT even when OPENAI_API_KEY is configured", async () => {
    vi.mocked(gemini.callGemini).mockResolvedValue("  今天想跟您分享《古蘭經》裡的一句話……  ")

    const reply = await generateQuranReply(
      { ...baseEnv, OPENAI_API_KEY: "openai-test-key", OPENAI_TEXT_MODEL: "gpt-5.4-mini" } as Env,
      asD1(fake),
      verse
    )

    expect(reply).toBe("今天想跟您分享《古蘭經》裡的一句話……")
    expect(gemini.callGemini).toHaveBeenCalled()
    expect(openai.callOpenAi).not.toHaveBeenCalled()
  })
})

describe("generateBibleReply", () => {
  let fake: FakeD1
  const verse = pickRandomBibleVerse()

  beforeEach(() => {
    fake = new FakeD1()
    vi.clearAllMocks()
  })

  it("returns a fallback message when no API key is configured", async () => {
    const reply = await generateBibleReply({} as Env, asD1(fake), verse)
    expect(reply).toContain("小花田的腦袋突然有點迷糊")
  })

  it("uses the selected fixed verse in the prompt", async () => {
    vi.mocked(gemini.callGemini).mockResolvedValue("媽媽，願您安心 🌼")

    const reply = await generateBibleReply(baseEnv, asD1(fake), verse)

    expect(reply).toBe("願您安心 🌼")

    const promptArg = vi.mocked(gemini.callGemini).mock.calls[0]![0]
    expect(promptArg).toContain(verse.reference)
    expect(promptArg).toContain(verse.verseZh)
  })
})

describe("generateDuolingoCheckIn", () => {
  let fake: FakeD1

  beforeEach(() => {
    fake = new FakeD1()
    vi.clearAllMocks()
  })

  it("returns a warm fallback message mentioning Duolingo, Indonesian, and caregiver help when no API key is configured", async () => {
    const reply = await generateDuolingoCheckIn({} as Env, asD1(fake))
    expect(reply).toContain("Duolingo")
    expect(reply).toContain("印尼文")
    expect(reply).toContain("看護")
  })

  it("injects custom CAREGIVER_NAME when configured in env", async () => {
    const reply = await generateDuolingoCheckIn({ CAREGIVER_NAME: "小美" } as Env, asD1(fake))
    expect(reply).toContain("小美")
  })

  it("strips opening address and injects family facts, Indonesian tip, and a conversation hook into the prompt", async () => {
    await repo.setConfig(asD1(fake), "family_facts", "喜歡每天早上喝豆漿")
    vi.mocked(gemini.callGemini).mockResolvedValue("媽媽，今天有打開 Duolingo 玩幾關嗎？ 🌼")

    const reply = await generateDuolingoCheckIn(baseEnv, asD1(fake))

    expect(reply).toBe("今天有打開 Duolingo 玩幾關嗎？ 🌼")
    const promptArg = vi.mocked(gemini.callGemini).mock.calls[0]![0]
    expect(promptArg).toContain("喜歡每天早上喝豆漿")
    expect(promptArg).toContain("這次的回答鉤子方向：")
    expect(promptArg).toContain("印尼文")
    expect(promptArg).toContain("看護")
  })

  it("falls back when the model reply is blocked by the safety filter", async () => {
    vi.mocked(gemini.callGemini).mockResolvedValue("妳今天失智測驗做了嗎？")

    const reply = await generateDuolingoCheckIn(baseEnv, asD1(fake))

    expect(reply).toContain("Duolingo")
    expect(reply).not.toContain("失智")
  })
})

describe("generateReheGatheringReminder", () => {
  let fake: FakeD1

  beforeEach(() => {
    fake = new FakeD1()
    vi.clearAllMocks()
  })

  it("returns a fallback mentioning 社區據點 by default when no API key is configured", async () => {
    const reply = await generateReheGatheringReminder({} as Env, asD1(fake), "週三")
    expect(reply).toContain("社區據點")
    expect(reply).toContain("聚會")
  })

  it("uses custom GATHERING_PLACE_NAME when configured in env", async () => {
    const reply = await generateReheGatheringReminder(
      { GATHERING_PLACE_NAME: "陽光據點" } as Env,
      asD1(fake),
      "週三"
    )
    expect(reply).toContain("陽光據點")
    expect(reply).toContain("聚會")
  })

  it("strips opening address and includes weekday in prompt", async () => {
    vi.mocked(gemini.callGemini).mockResolvedValue("媽媽，今天早上要去社區據點參加聚會喔 🌼")
    const reply = await generateReheGatheringReminder(baseEnv, asD1(fake), "週四")
    expect(reply).toBe("今天早上要去社區據點參加聚會喔 🌼")
    expect(vi.mocked(gemini.callGemini).mock.calls[0]![0]).toContain("週四")
  })

  it("still delivers the gathering reminder fallback when the daily chat cap is reached", async () => {
    await repo.setConfig(asD1(fake), "chat_daily_cap", "0")
    const reply = await generateReheGatheringReminder(baseEnv, asD1(fake), "週三")
    expect(reply).toContain("社區據點")
    expect(reply).toContain("聚會")
    expect(gemini.callGemini).not.toHaveBeenCalled()
  })
})

describe("generateMealCheckIn", () => {
  let fake: FakeD1

  beforeEach(() => {
    fake = new FakeD1()
    vi.clearAllMocks()
  })

  it("returns a meal fallback mentioning 看護 by default when no API key is configured", async () => {
    const reply = await generateMealCheckIn({} as Env, asD1(fake), 13)
    expect(reply).toContain("看護")
  })

  it("strips opening address and asks about caregiver and elder's meal", async () => {
    vi.mocked(gemini.callGemini).mockResolvedValue("老師，今天跟小美吃什麼好料呢？ 🌼")
    const reply = await generateMealCheckIn({ ...baseEnv, CAREGIVER_NAME: "小美" }, asD1(fake), 19)
    expect(reply).toBe("今天跟小美吃什麼好料呢？ 🌼")
    expect(vi.mocked(gemini.callGemini).mock.calls[0]![0]).toContain("小美")
  })
})

describe("generateWalkCheckIn", () => {
  let fake: FakeD1

  beforeEach(() => {
    fake = new FakeD1()
    vi.clearAllMocks()
  })

  it("returns a fallback mentioning 樓下大廳 and default 看護 when no API key is configured", async () => {
    const reply = await generateWalkCheckIn({} as Env, asD1(fake))
    expect(reply).toContain("樓下大廳")
    expect(reply).toContain("看護")
  })

  it("injects custom CAREGIVER_NAME into fallback and prompt", async () => {
    const fallback = await generateWalkCheckIn({ CAREGIVER_NAME: "小美" } as Env, asD1(fake))
    expect(fallback).toContain("小美")

    vi.mocked(gemini.callGemini).mockResolvedValue(
      "下午找時間請小美陪您去樓下大廳走走吧，今天膝蓋走路有沒有比昨天緊呢？ 🌼"
    )
    const reply = await generateWalkCheckIn({ ...baseEnv, CAREGIVER_NAME: "小美" }, asD1(fake))
    expect(reply).toContain("小美")
    expect(vi.mocked(gemini.callGemini).mock.calls[0]![0]).toContain("小美")
  })

  it("strips opening address and injects family facts and concrete yes/no hook into prompt", async () => {
    await repo.setConfig(asD1(fake), "family_facts", "下午習慣去大廳走走")
    vi.mocked(gemini.callGemini).mockResolvedValue(
      "媽媽，先穿好外套去樓下大廳繞幾圈再決定要不要出大門喔，昨晚有沒有起來超過兩次？ 🌼"
    )

    const reply = await generateWalkCheckIn(baseEnv, asD1(fake))

    expect(reply).toBe(
      "先穿好外套去樓下大廳繞幾圈再決定要不要出大門喔，昨晚有沒有起來超過兩次？ 🌼"
    )
    const promptArg = vi.mocked(gemini.callGemini).mock.calls[0]![0]
    expect(promptArg).toContain("下午習慣去大廳走走")
    expect(promptArg).toContain("這次的是非題／二選一切入點：")
    expect(promptArg).toContain("樓下大廳（lobby）")
  })

  it("falls back when the model reply is blocked by the safety filter", async () => {
    vi.mocked(gemini.callGemini).mockResolvedValue("不要再說自己沒有記憶力退化了，快下樓走！")

    const reply = await generateWalkCheckIn(baseEnv, asD1(fake))

    expect(reply).toContain("樓下大廳")
    expect(reply).not.toContain("退化")
  })
})

describe("weather and solar-term opener context injection", () => {
  let fake: FakeD1

  beforeEach(() => {
    fake = new FakeD1()
    vi.clearAllMocks()
  })

  const sampleWeather = {
    solarTerm: {
      name: "冬至",
      season: "冬" as const,
      isExactDay: true,
      daysSince: 0,
      daysUntilNext: 14,
      nextName: "小寒",
      label: "今天正好是冬至",
      vibe: "冬至是一年裡夜最長的日子，屋裡亮著燈、暖暖的特別安心"
    },
    weather: {
      temperatureC: 17,
      apparentTemperatureC: 16,
      weatherCode: 51,
      conditionLabel: "下著毛毛雨",
      feelLabel: "涼涼的",
      atmosphereLine: "外面下著毛毛雨，待在家裡喝杯熱茶很舒服"
    },
    promptContext:
      "節氣與季節：今天正好是冬至（冬季）。\n目前台灣天氣概況：下著毛毛雨、約 17°C（涼涼的）。氛圍參考：「外面下著毛毛雨，待在家裡喝杯熱茶很舒服」。",
    openerPrefix: "外面下著毛毛雨，待在家裡喝杯熱茶很舒服。"
  }

  it("injects weather context and non-commanding guardrail into duolingo, meal, and walk prompts", async () => {
    vi.mocked(gemini.callGemini).mockResolvedValue("外面下著毛毛雨，待在家裡喝杯熱茶很舒服 🌼")

    await generateDuolingoCheckIn(baseEnv, asD1(fake), 1, sampleWeather)
    await generateMealCheckIn(baseEnv, asD1(fake), 13, 1, sampleWeather)
    await generateWalkCheckIn(baseEnv, asD1(fake), 1, sampleWeather)

    expect(gemini.callGemini).toHaveBeenCalledTimes(3)
    for (const call of vi.mocked(gemini.callGemini).mock.calls) {
      expect(call[0]).toContain("今天正好是冬至")
      expect(call[0]).toContain("下著毛毛雨")
      expect(call[0]).toContain("嚴格禁止變成要求、建議或提醒長輩做事")
    }
  })

  it("prepends weather opener phrase to fallback text only when weather context is provided", async () => {
    const duolingoFb = await generateDuolingoCheckIn({} as Env, asD1(fake), 1, sampleWeather)
    expect(duolingoFb.startsWith("外面下著毛毛雨，待在家裡喝杯熱茶很舒服。")).toBe(true)

    const mealFb = await generateMealCheckIn({} as Env, asD1(fake), 13, 1, sampleWeather)
    expect(mealFb.startsWith("外面下著毛毛雨，待在家裡喝杯熱茶很舒服。")).toBe(true)

    const walkFb = await generateWalkCheckIn({} as Env, asD1(fake), 1, sampleWeather)
    expect(walkFb.startsWith("外面下著毛毛雨，待在家裡喝杯熱茶很舒服。")).toBe(true)
    expect(walkFb).toContain("樓下大廳")
  })
})

describe("multi-tenant persona isolation & hasCaregiver: false", () => {
  let fake: FakeD1

  beforeEach(() => {
    fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    fake.addHousehold({ id: 2 })
    vi.clearAllMocks()
  })

  it("never leaks household 1 env personalization into household 2+ prompts or fallbacks", async () => {
    const sharedEnv = {
      CAREGIVER_NAME: "第一戶看護",
      GATHERING_PLACE_NAME: "第一戶據點",
      ELDER_PROFILE_HINT: "第一戶退休教師"
    } as Env

    const hh2Meal = await generateMealCheckIn(sharedEnv, asD1(fake), 13, 2)
    expect(hh2Meal).not.toContain("第一戶看護")
    expect(hh2Meal).not.toContain("看護")

    const hh2Walk = await generateWalkCheckIn(sharedEnv, asD1(fake), 2)
    expect(hh2Walk).toContain("樓下大廳")
    expect(hh2Walk).not.toContain("第一戶看護")
    expect(hh2Walk).not.toContain("看護")

    const hh2Gathering = await generateReheGatheringReminder(sharedEnv, asD1(fake), "週二", 2)
    expect(hh2Gathering).toContain("社區據點")
    expect(hh2Gathering).not.toContain("第一戶據點")
    expect(hh2Gathering).not.toContain("第一戶看護")

    await repo.setHouseholdSettings(asD1(fake), 2, {
      gatheringPlaceName: "向日葵日照中心",
      elderProfileHint: "喜歡種花的退休阿公",
      hasCaregiver: false
    })
    vi.mocked(gemini.callGemini).mockResolvedValue("今天去向日葵日照中心很開心喔 🌼")

    await generateMomReply(
      {
        ...sharedEnv,
        GEMINI_API_KEY: "test-key"
      },
      asD1(fake),
      { mode: "chat", momText: "早安", householdId: 2 }
    )
    const chatPrompt = vi.mocked(gemini.callGemini).mock.calls[0]![0]
    expect(chatPrompt).toContain("喜歡種花的退休阿公")
    expect(chatPrompt).not.toContain("第一戶看護")
    expect(chatPrompt).not.toContain("第一戶退休教師")
  })

  it("allows D1 household settings to override env defaults for household 1 as well", async () => {
    await repo.setHouseholdSettings(asD1(fake), 1, {
      caregiverName: "阿芳",
      gatheringPlaceName: "新民活動中心",
      hasCaregiver: true
    })
    const envWithFallback = {
      CAREGIVER_NAME: "舊看護",
      GATHERING_PLACE_NAME: "舊據點"
    } as Env

    const meal = await generateMealCheckIn(envWithFallback, asD1(fake), 19, 1)
    expect(meal).toContain("阿芳")
    expect(meal).not.toContain("舊看護")

    const gathering = await generateReheGatheringReminder(envWithFallback, asD1(fake), "週三", 1)
    expect(gathering).toContain("新民活動中心")
    expect(gathering).not.toContain("舊據點")
  })

  it("omits caregiver and Indonesian hints when hasCaregiver is false", async () => {
    await repo.setHouseholdSettings(asD1(fake), 2, { hasCaregiver: false })

    const duolingoFallback = await generateDuolingoCheckIn({} as Env, asD1(fake), 2)
    expect(duolingoFallback).toContain("Duolingo")
    expect(duolingoFallback).not.toContain("看護")
    expect(duolingoFallback).not.toContain("印尼文")

    vi.mocked(gemini.callGemini).mockResolvedValue("今天有學到新單字嗎？ 🌼")
    await generateDuolingoCheckIn(baseEnv, asD1(fake), 2)
    const duolingoPrompt = vi.mocked(gemini.callGemini).mock.calls[0]![0]
    expect(duolingoPrompt).not.toContain("學印尼文")
    expect(duolingoPrompt).not.toContain("外籍照護人員幫助")
  })

  it("injects avoidTopics into the prompt only for the household that configured them", async () => {
    await repo.setHouseholdSettings(asD1(fake), 2, {
      avoidTopics: ["股票虧損", "賣房子"]
    })
    vi.mocked(gemini.callGemini).mockResolvedValue("今天天氣很舒服喔 🌼")

    await generateMomReply(baseEnv, asD1(fake), { mode: "chat", momText: "午安", householdId: 1 })
    const hh1Prompt = vi.mocked(gemini.callGemini).mock.calls[0]![0]
    expect(hh1Prompt).not.toContain("這戶家庭希望避開的敏感主題")
    expect(hh1Prompt).not.toContain("股票虧損")

    await generateMomReply(baseEnv, asD1(fake), { mode: "chat", momText: "午安", householdId: 2 })
    const hh2Prompt = vi.mocked(gemini.callGemini).mock.calls[1]![0]
    expect(hh2Prompt).toContain("這戶家庭希望避開的敏感主題")
    expect(hh2Prompt).toContain("- 股票虧損")
    expect(hh2Prompt).toContain("- 賣房子")
  })
})
