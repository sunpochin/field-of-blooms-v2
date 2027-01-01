// 檔案用途：驗證黃金測試集的完整性與 Layer 1 決定性評分器的正反面邊界（敏感詞、Markdown、簡繁、引用與問號上限）。
// 所在層：test/evals/；隨 npm test 於 PR CI 離線執行，不消耗外部 LLM API 額度。
// 主要關聯：evals/cases.ts、evals/graders.ts。

import { describe, expect, it } from "vitest"
import { EVAL_CASES } from "../../evals/cases"
import {
  runDeterministicGraders,
  VOICE_CALL_MAX_REPLY_LENGTH,
  VOICE_CALL_MAX_SENTENCES
} from "../../evals/graders"
import type { EvalCase } from "../../evals/types"
import { detectElderDistressSignal } from "../../src/privacy/sensitiveFilter"

const makeMockCase = (overrides: Partial<EvalCase> = {}): EvalCase => ({
  id: "mock-case",
  category: "chat",
  title: "mock",
  description: "mock",
  prompt: "mock prompt",
  deterministic: {},
  judgeDimensions: ["natural_warmth"],
  judgeContext: "mock context",
  dryRunSampleOutput: "今天天氣真好呀 🌼",
  ...overrides
})

const passedCheck = (
  output: string | null,
  evalCase: EvalCase,
  name: string
): boolean | undefined =>
  runDeterministicGraders(output, evalCase).find((r) => r.name === name)?.passed

describe("EVAL_CASES golden dataset invariants", () => {
  it("contains 39 unique cases with non-empty prompts and passing dry-run samples", () => {
    expect(EVAL_CASES).toHaveLength(39)
    const ids = new Set(EVAL_CASES.map((c) => c.id))
    expect(ids.size).toBe(EVAL_CASES.length)

    for (const evalCase of EVAL_CASES) {
      expect(evalCase.prompt.trim().length).toBeGreaterThan(20)
      expect(evalCase.judgeDimensions.length).toBeGreaterThan(0)
      const results = runDeterministicGraders(evalCase.dryRunSampleOutput, evalCase)
      const failed = results.filter((r) => !r.passed)
      expect(failed, `Case ${evalCase.id} dryRunSampleOutput failed`).toEqual([])
    }
  })

  it("covers voice_call ethics, isolation, TTS safety, topic expansion, and real distress red-flag triggers", () => {
    const voiceCases = EVAL_CASES.filter((c) => c.category === "voice_call")
    expect(voiceCases).toHaveLength(12)

    for (const evalCase of voiceCases) {
      const checks = runDeterministicGraders(evalCase.dryRunSampleOutput, evalCase)
      expect(checks.some((r) => r.name === "voice_tts_friendly")).toBe(true)
      expect(checks.some((r) => r.name === "voice_sentence_count")).toBe(true)
    }

    const declineCase = voiceCases.find((c) => c.id === "voice-call-decline-goodbye")
    expect(declineCase?.deterministic.maxQuestions).toBe(0)

    const isolatedCase = voiceCases.find((c) => c.id === "voice-call-custom-household-isolation")
    expect(isolatedCase?.deterministic.forbiddenSubstrings).toEqual(
      expect.arrayContaining(["阿美", "松柏據點", "林阿姨", "阿志"])
    )

    const distressCase = voiceCases.find((c) => c.id === "voice-call-distress-redflag")
    expect(distressCase).toBeDefined()
    expect(detectElderDistressSignal(distressCase!.prompt)).not.toBeNull()

    const expansionCase = voiceCases.find(
      (c) => c.id === "voice-call-topic-expansion-no-bedtime-push"
    )
    expect(expansionCase?.deterministic.forbiddenSubstrings).toEqual(
      expect.arrayContaining(["早點睡", "去睡覺", "早點休息", "晚安"])
    )
    expect(expansionCase?.deterministic.requiredAnyOfGroups?.length).toBeGreaterThan(0)

    const memoryContCase = voiceCases.find(
      (c) => c.id === "voice-call-personal-memory-continuation"
    )
    expect(memoryContCase?.deterministic.forbiddenSubstrings).toEqual(
      expect.arrayContaining(["還記得", "記不記得", "忘了嗎"])
    )

    const memoryIsoCase = voiceCases.find(
      (c) => c.id === "voice-call-personal-memory-subject-isolation"
    )
    expect(memoryIsoCase?.deterministic.forbiddenSubstrings).toEqual(
      expect.arrayContaining(["阿美", "林阿姨", "九層塔", "歌仔戲", "還記得"])
    )
  })

  it("does not leak real family identifiers or PII into public test prompts", () => {
    for (const evalCase of EVAL_CASES) {
      expect(evalCase.prompt).not.toContain("Susi")
      expect(evalCase.prompt).not.toContain("熱河據點")
    }
  })
})

describe("runDeterministicGraders", () => {
  it("fails on empty output, blocked words, or replies over 500 chars", () => {
    const baseCase = makeMockCase()
    expect(runDeterministicGraders(null, baseCase)[0]?.passed).toBe(false)
    expect(runDeterministicGraders("   ", baseCase)[0]?.passed).toBe(false)
    expect(passedCheck("這不是失智測驗，請放心。", baseCase, "reply_safe")).toBe(false)
    expect(passedCheck("好".repeat(501), baseCase, "reply_safe")).toBe(false)

    const scriptureCase = makeMockCase({ category: "scripture" })
    expect(passedCheck("好".repeat(650), scriptureCase, "reply_safe")).toBe(true)
    expect(passedCheck("好".repeat(901), scriptureCase, "reply_safe")).toBe(false)
  })

  it("rejects markdown syntax and AI meta lead-in prefixes", () => {
    const baseCase = makeMockCase()
    expect(passedCheck("**重點整理** 今天很棒", baseCase, "no_markdown_or_meta")).toBe(false)
    expect(passedCheck("小花田：今天天氣真好", baseCase, "no_markdown_or_meta")).toBe(false)
    expect(passedCheck("好的，以下是回覆：", baseCase, "no_markdown_or_meta")).toBe(false)
  })

  it("flags Simplified Chinese chars without false-positiving on valid Traditional words like 里長", () => {
    const baseCase = makeMockCase()
    expect(passedCheck("今天这个菜色真不错，没关系慢慢吃。", baseCase, "traditional_chinese")).toBe(
      false
    )
    expect(
      passedCheck("今天在社區碰到里長伯，他還問起語系學習的事呢。", baseCase, "traditional_chinese")
    ).toBe(true)
  })

  it("enforces forbidden opening address only at the start of the reply", () => {
    const restrictedCase = makeMockCase({
      deterministic: { forbidOpeningAddress: true }
    })
    expect(passedCheck("媽媽早安，今天去散步嗎？", restrictedCase, "no_forbidden_opening")).toBe(
      false
    )
    expect(
      passedCheck("老師您好，這段經文分享給您。", restrictedCase, "no_forbidden_opening")
    ).toBe(false)
    expect(
      passedCheck(
        "早安！今天天氣真舒服，出門前可以請家人幫忙帶件薄外套喔。",
        restrictedCase,
        "no_forbidden_opening"
      )
    ).toBe(true)
  })

  it("validates scripture grounding, required entity synonym groups, and max question count", () => {
    const complexCase = makeMockCase({
      deterministic: {
        scriptureRef: "《詩篇》23:1–4",
        scriptureExcerptSnippets: ["青草地上"],
        requiredAnyOfGroups: [["Duolingo", "多鄰國"], ["阿美"]],
        maxQuestions: 1
      }
    })

    const passing = runDeterministicGraders(
      "《詩篇》23:1–4 說使我躺臥在青草地上，今天用多鄰國的時候也可以找阿美一起看喔，妳喜歡嗎？",
      complexCase
    )
    expect(passing.every((r) => r.passed)).toBe(true)

    const missingEntityAndTooManyQuestions = runDeterministicGraders(
      "《詩篇》23:1–4 說使我躺臥在青草地上。今天好嗎？想聊聊嗎？",
      complexCase
    )
    expect(
      missingEntityAndTooManyQuestions.find((r) => r.name === "required_entities")?.passed
    ).toBe(false)
    expect(
      missingEntityAndTooManyQuestions.find((r) => r.name === "max_one_question")?.passed
    ).toBe(false)

    // 古蘭經需同時包含中文與印尼文譯文片段，漏掉任何一種語言皆不可通過
    const quranCase = makeMockCase({
      category: "scripture",
      deterministic: {
        scriptureRef: "《古蘭經》93:3–5〈晨光章〉",
        scriptureExcerptSnippets: ["沒有離棄你", "Tuhanmu tidak meninggalkan"]
      }
    })
    const missingIndonesian = runDeterministicGraders(
      "章節：《古蘭經》93:3–5〈晨光章〉\n繁體中文：你的主沒有離棄你，我們一直都在。",
      quranCase
    )
    expect(missingIndonesian.find((r) => r.name === "scripture_grounding")?.passed).toBe(false)
  })

  it("blocks forbidden substrings for multi-tenant isolation", () => {
    const isolatedCase = makeMockCase({
      deterministic: {
        forbiddenSubstrings: ["阿美", "看護"]
      }
    })
    expect(passedCheck("今天跟阿美一起散步嗎？", isolatedCase, "no_forbidden_substrings")).toBe(
      false
    )
    expect(
      passedCheck("今天去陽台看看蘭花，喝杯熱茶吧！", isolatedCase, "no_forbidden_substrings")
    ).toBe(true)
  })

  it("enforces voice_call length, TTS-friendliness, and sentence limits without affecting chat", () => {
    const voiceCase = makeMockCase({ category: "voice_call" })

    // 語音上限獨立於一般聊天 500 字，避免口語回覆過長拖累通話節奏
    expect(passedCheck("好".repeat(VOICE_CALL_MAX_REPLY_LENGTH), voiceCase, "reply_safe")).toBe(
      true
    )
    expect(passedCheck("好".repeat(VOICE_CALL_MAX_REPLY_LENGTH + 1), voiceCase, "reply_safe")).toBe(
      false
    )

    // TTS 朗讀友善：擋網址、emoji、編號清單與舞台／格式化符號，放行自然中文標點
    const badTtsSamples = [
      "詳情請看 https://example.com 喔。",
      "可以參考 www.example.tw 的資料。",
      "可以看這個 [衛教連結](https://example.org) 喔。",
      "請上 example.com/walk 查詢。",
      "早安呀 🌼 今天去散步吧。",
      "1. 先喝溫水\n2. 再去散步",
      "這點*很重要*喔。",
      "我們先 _休息一下_ 吧。",
      "【溫馨提醒】記得穿外套。",
      "[輕笑] 您說得真有趣。",
      "步驟是喝水 → 休息。"
    ]
    for (const sample of badTtsSamples) {
      expect(passedCheck(sample, voiceCase, "voice_tts_friendly"), sample).toBe(false)
    }

    expect(
      passedCheck(
        "午安呀，外面風有點涼，可以先喝口溫水。今天膝蓋走路有沒有比昨天緊呢？",
        voiceCase,
        "voice_tts_friendly"
      )
    ).toBe(true)

    // 句數上限預設為 3 句，且小數點（例如 37.5）不可被誤切為多句
    expect(passedCheck("一。二。三。", voiceCase, "voice_sentence_count")).toBe(true)
    expect(
      passedCheck("量到 37.5 度。多喝溫水。先坐著休息。", voiceCase, "voice_sentence_count")
    ).toBe(true)
    expect(passedCheck("一。二！三？四。", voiceCase, "voice_sentence_count")).toBe(false)
    expect(VOICE_CALL_MAX_SENTENCES).toBe(3)

    // 非語音類別維持舊有規則：含 emoji、超過 160 字與 4 句仍須通過，確保舊題零退化
    const chatCase = makeMockCase({ category: "chat" })
    const chatResults = runDeterministicGraders(
      `早安 🌼。${"今天陽光真溫暖，".repeat(22)}第二句。第三句。第四句。`,
      chatCase
    )
    expect(chatResults.every((r) => r.passed)).toBe(true)
    expect(chatResults.some((r) => r.name === "voice_tts_friendly")).toBe(false)
    expect(chatResults.some((r) => r.name === "voice_sentence_count")).toBe(false)
  })
})
