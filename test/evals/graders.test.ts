// 檔案用途：驗證黃金測試集的完整性與 Layer 1 決定性評分器的正反面邊界（敏感詞、Markdown、簡繁、引用與問號上限）。
// 所在層：test/evals/；隨 npm test 於 PR CI 離線執行，不消耗外部 LLM API 額度。
// 主要關聯：evals/cases.ts、evals/graders.ts。

import { describe, expect, it } from "vitest"
import { EVAL_CASES } from "../../evals/cases"
import { runDeterministicGraders } from "../../evals/graders"
import type { EvalCase } from "../../evals/types"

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
  it("contains 22 unique cases with non-empty prompts and passing dry-run samples", () => {
    expect(EVAL_CASES).toHaveLength(22)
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
})
