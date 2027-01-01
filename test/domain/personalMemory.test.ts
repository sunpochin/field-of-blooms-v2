// 檔案用途：驗證語音通話結束後個人延續記憶的萃取、敏感詞／求救紅旗詞／避開主題雙重過濾、跨人跨戶隔離與 safeLog 零原文洩漏。
// 所在層：test/domain；以 FakeD1 與模擬 Gemini 回應進行離線決定性驗證。
// 主要關聯：src/domain/personalMemory.ts、src/db/repo.ts 與 src/privacy/sensitiveFilter.ts。

import { beforeEach, describe, expect, it, vi } from "vitest"
import { FakeD1 } from "../testUtils/fakeD1"
import * as repo from "../../src/db/repo"

vi.mock("../../src/gemini/client", () => ({
  callGemini: vi.fn()
}))

const geminiClient = await import("../../src/gemini/client")
const { extractAndSavePersonalMemories, parseExtractedMemoriesJson, sanitizePersonalMemoryItem } =
  await import("../../src/domain/personalMemory")

const asD1 = (fake: FakeD1) => fake as unknown as D1Database

describe("personalMemory domain", () => {
  let fake: FakeD1

  beforeEach(() => {
    fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    fake.addHousehold({ id: 2 })
    vi.clearAllMocks()
  })

  it("blocks sensitive words, distress signals, memory-quiz hooks, and household avoidTopics in sanitizePersonalMemoryItem", () => {
    expect(
      sanitizePersonalMemoryItem(
        {
          topic: "**陽台九層塔**",
          summary: "長得很茂盛，打算週末摘下來煎蛋。",
          followUpHook: "上次聽您說陽台九層塔長得好茂盛，這兩天有摘來煎蛋嗎"
        },
        { avoidTopics: ["股票"], nowIso: "2027-01-01T12:00:00.000Z" }
      )
    ).toEqual({
      topic: "陽台九層塔",
      summary: "長得很茂盛，打算週末摘下來煎蛋。",
      followUpHook: "上次聽您說陽台九層塔長得好茂盛，這兩天有摘來煎蛋嗎",
      updatedAt: "2027-01-01T12:00:00.000Z"
    })

    // 命中照護禁詞（失智／退化）
    expect(
      sanitizePersonalMemoryItem({
        topic: "記憶狀態",
        summary: "最近好像有點認知退化"
      })
    ).toBeNull()

    // 命中急迫求救紅旗詞（跌倒／胸痛）
    expect(
      sanitizePersonalMemoryItem({
        topic: "浴室狀況",
        summary: "昨天差點在浴室跌倒"
      })
    ).toBeNull()

    // 命中考問語氣（還記得／忘了嗎）
    expect(
      sanitizePersonalMemoryItem({
        topic: "台南旅行",
        summary: "以前去過台南赤崁樓",
        followUpHook: "您還記得上次說去台南哪裡玩嗎"
      })
    ).toBeNull()

    // 命中家庭避開主題（不分大小寫，即使落在超長截斷後段也必須先攔截）
    expect(
      sanitizePersonalMemoryItem(
        {
          topic: "投資心得",
          summary: `${"閒聊日常".repeat(35)}台積電股票跌很多`
        },
        { avoidTopics: ["股票"] }
      )
    ).toBeNull()
  })

  it("parses fenced or plain JSON without throwing on malformed model output", () => {
    const fenced =
      '```json\n{"memories":[{"topic":"麻油雞麵線","summary":"冬天喜歡加老薑跟米酒"}]}\n```'
    const parsed = parseExtractedMemoriesJson(fenced, { nowIso: "2027-01-01T12:00:00.000Z" })
    expect(parsed).toEqual([
      {
        topic: "麻油雞麵線",
        summary: "冬天喜歡加老薑跟米酒",
        updatedAt: "2027-01-01T12:00:00.000Z"
      }
    ])
    expect(parseExtractedMemoriesJson("not-json")).toEqual([])
    expect(parseExtractedMemoriesJson('{"memories":"invalid"}')).toEqual([])
  })

  it("skips extraction on short greetings, distress calls, or avoidTopics-only turns without calling Gemini", async () => {
    const db = asD1(fake)
    await repo.addHouseholdAvoidTopic(db, 1, "股票")

    const shortRes = await extractAndSavePersonalMemories({
      env: { GEMINI_API_KEY: "gem-key" },
      db,
      householdId: 1,
      turns: [{ role: "mom", content: "喂你好，先掛囉" }]
    })
    expect(shortRes.status).toBe("skipped_too_short")

    const distressRes = await extractAndSavePersonalMemories({
      env: { GEMINI_API_KEY: "gem-key" },
      db,
      householdId: 1,
      turns: [{ role: "mom", content: "我剛剛在客廳跌倒站不起來，膝蓋好痛需要幫忙" }]
    })
    expect(distressRes.status).toBe("skipped_distress")

    const avoidOnlyRes = await extractAndSavePersonalMemories({
      env: { GEMINI_API_KEY: "gem-key" },
      db,
      householdId: 1,
      turns: [{ role: "mom", content: "今天看電視都在講股票大跌的事情讓我心情很煩" }]
    })
    expect(avoidOnlyRes.status).toBe("skipped_too_short")
    expect(geminiClient.callGemini).not.toHaveBeenCalled()
  })

  it("extracts and isolates memories per (householdId, subjectKey), fails safely on error, and never logs raw text", async () => {
    const db = asD1(fake)
    await repo.addHouseholdAvoidTopic(db, 1, "老王借錢")
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})

    try {
      vi.mocked(geminiClient.callGemini).mockResolvedValueOnce(
        JSON.stringify({
          memories: [
            {
              topic: "麻油雞秘訣",
              summary: "喜歡先把老薑用黑麻油慢慢煸香再加米酒",
              followUpHook: "上次聽您說老薑要用黑麻油慢慢煸香，最近天冷還有煮麻油料理嗎"
            },
            {
              topic: "老王借錢往事",
              summary: "提到以前老王借錢沒還的事情"
            }
          ]
        })
      )

      const res1 = await extractAndSavePersonalMemories({
        env: { GEMINI_API_KEY: "gem-key" },
        db,
        householdId: 1,
        subjectKey: "elder",
        turns: [
          {
            role: "mom",
            content: "今天晚餐煮了麻油雞麵線，老薑一定要先用黑麻油慢慢煸到微焦才會香。"
          },
          { role: "bot", content: "聽起來超香的！" }
        ],
        nowIso: "2027-01-01T13:00:00.000Z"
      })
      expect(res1).toEqual({ status: "saved", savedCount: 1, totalCount: 1 })

      // 同戶不同通話者（tester-2）寫入各自記憶，互不混雜。
      vi.mocked(geminiClient.callGemini).mockResolvedValueOnce(
        JSON.stringify({
          memories: [
            {
              topic: "週末騎單車",
              summary: "喜歡沿著河濱公園騎單車吹風"
            }
          ]
        })
      )
      await extractAndSavePersonalMemories({
        env: { GEMINI_API_KEY: "gem-key" },
        db,
        householdId: 1,
        subjectKey: "tester-2",
        turns: [{ role: "mom", content: "我週末早上都去河濱公園騎單車運動一個小時。" }],
        nowIso: "2027-01-01T14:00:00.000Z"
      })

      expect((await repo.getPersonalMemories(db, 1, "elder")).map((m) => m.topic)).toEqual([
        "麻油雞秘訣"
      ])
      expect((await repo.getPersonalMemories(db, 1, "tester-2")).map((m) => m.topic)).toEqual([
        "週末騎單車"
      ])
      expect(await repo.getPersonalMemories(db, 2, "elder")).toEqual([])

      // 模型失敗時 fail-safe 回傳 extract_failed，不拋出例外且不損壞既有記憶。
      vi.mocked(geminiClient.callGemini).mockRejectedValueOnce(new Error("network down"))
      const errRes = await extractAndSavePersonalMemories({
        env: { GEMINI_API_KEY: "gem-key" },
        db,
        householdId: 1,
        subjectKey: "elder",
        turns: [{ role: "mom", content: "今天下午在陽台幫薄荷澆水，葉子長得很翠綠。" }]
      })
      expect(errRes.status).toBe("extract_failed")
      expect((await repo.getPersonalMemories(db, 1, "elder")).map((m) => m.topic)).toEqual([
        "麻油雞秘訣"
      ])

      // 驗證所有 safeLog 輸出絕不含逐字稿或記憶主題／摘要原文。
      const loggedText = logSpy.mock.calls.map((args) => args.join(" ")).join("\n")
      expect(loggedText).not.toContain("麻油雞")
      expect(loggedText).not.toContain("黑麻油")
      expect(loggedText).not.toContain("河濱公園")
      expect(loggedText).not.toContain("老王借錢")
    } finally {
      logSpy.mockRestore()
    }
  })

  it("rejects in-flight extraction results when clearPersonalMemories runs while Gemini is pending", async () => {
    const db = asD1(fake)
    await repo.savePersonalMemories(db, 1, "elder", [
      {
        topic: "舊記憶九層塔",
        summary: "先前的舊記憶",
        updatedAt: "2027-01-01T10:00:00.000Z"
      }
    ])

    let resolveGemini: ((value: string | null) => void) | undefined
    vi.mocked(geminiClient.callGemini).mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveGemini = resolve
        })
    )

    const pendingExtraction = extractAndSavePersonalMemories({
      env: { GEMINI_API_KEY: "gem-key" },
      db,
      householdId: 1,
      subjectKey: "elder",
      turns: [{ role: "mom", content: "今天晚餐煮了麻油雞麵線，湯頭加老薑特別香。" }],
      nowIso: "2027-01-01T15:00:00.000Z"
    })

    // 等待進入 callGemini 後，模擬管理員於 LINE 私訊下達「清除記憶」
    await new Promise((r) => setTimeout(r, 10))
    expect(await repo.clearPersonalMemories(db, 1, "elder")).toBe(true)
    expect(await repo.getPersonalMemories(db, 1, "elder")).toEqual([])

    resolveGemini?.(
      JSON.stringify({
        memories: [{ topic: "麻油雞麵線", summary: "清除前那通電話聊到的麻油雞" }]
      })
    )
    const outcome = await pendingExtraction
    expect(outcome).toEqual({ status: "skipped_cleared", savedCount: 0, totalCount: 0 })
    // 確認飛行中的舊萃取不會把已清除的記憶列重新寫回
    expect(await repo.getPersonalMemories(db, 1, "elder")).toEqual([])
  })
})
