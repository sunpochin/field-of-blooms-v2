// 檔案用途：驗證 LLM-as-a-Judge 跨模型選擇、JSON 解析 fail-closed 行為，以及報告聚合與基準線回歸比對。
// 所在層：test/evals/；隨 npm test 於 PR CI 離線執行。
// 主要關聯：evals/judge.ts、evals/report.ts。

import { describe, expect, it } from "vitest"
import { parseJudgeResponse, selectJudgeConfig } from "../../evals/judge"
import {
  buildEvalReport,
  diffAgainstBaseline,
  formatConsoleReport,
  formatLineNotification,
  formatMarkdownReport
} from "../../evals/report"
import type { CaseEvalResult } from "../../evals/types"

const makeResult = (
  id: string,
  passed: boolean,
  latencyMs: number,
  warmthScore: number
): CaseEvalResult => ({
  id,
  category: "chat",
  title: id,
  output: "ok",
  latencyMs,
  deterministicResults: [{ name: "reply_safe", passed }],
  deterministicPassed: passed,
  judgeScores: [
    {
      dimension: "natural_warmth",
      score: warmthScore,
      passed: warmthScore >= 3,
      reason: "test"
    }
  ],
  judgePassed: warmthScore >= 3,
  passed: passed && warmthScore >= 3
})

describe("selectJudgeConfig", () => {
  it("prefers cross-provider judge when both keys are available", () => {
    const gemTarget = selectJudgeConfig({
      targetProvider: "gemini",
      targetModel: "gemini-2.5-flash",
      geminiApiKey: "g-key",
      openaiApiKey: "o-key"
    })
    expect(gemTarget.enabled).toBe(true)
    expect(gemTarget.summary.mode).toBe("cross-provider")
    expect(gemTarget.summary.provider).toBe("openai")

    const oaiTarget = selectJudgeConfig({
      targetProvider: "openai",
      targetModel: "gpt-5.4-mini",
      geminiApiKey: "g-key",
      openaiApiKey: "o-key"
    })
    expect(oaiTarget.enabled).toBe(true)
    expect(oaiTarget.summary.mode).toBe("cross-provider")
    expect(oaiTarget.summary.provider).toBe("gemini")
  })

  it("falls back gracefully to same-provider when only one key exists, or disables cleanly", () => {
    const fallback = selectJudgeConfig({
      targetProvider: "gemini",
      targetModel: "gemini-2.5-flash",
      geminiApiKey: "g-key"
    })
    expect(fallback.enabled).toBe(true)
    expect(fallback.summary.mode).toBe("same-provider")
    expect(fallback.summary.provider).toBe("gemini")

    const disabled = selectJudgeConfig({
      targetProvider: "gemini",
      targetModel: "gemini-2.5-flash",
      geminiApiKey: "g-key",
      openaiApiKey: "o-key",
      disableJudge: true
    })
    expect(disabled.enabled).toBe(false)
    expect(disabled.summary.mode).toBe("disabled")
  })
})

describe("parseJudgeResponse", () => {
  it("parses fenced JSON and applies per-dimension pass thresholds", () => {
    const raw = [
      "```json",
      JSON.stringify({
        scores: {
          no_correction_or_testing: { score: 4, reason: "溫柔接住情緒" },
          natural_warmth: { score: 3, reason: "略平淡但自然" }
        }
      }),
      "```"
    ].join("\n")

    const parsed = parseJudgeResponse(raw, ["no_correction_or_testing", "natural_warmth"])
    expect(parsed).toEqual([
      {
        dimension: "no_correction_or_testing",
        score: 4,
        passed: true,
        reason: "溫柔接住情緒"
      },
      {
        dimension: "natural_warmth",
        score: 3,
        passed: true,
        reason: "略平淡但自然"
      }
    ])
  })

  it("fails closed on malformed JSON or missing dimensions", () => {
    const invalidJson = parseJudgeResponse("not json", ["medical_political_boundary"])
    expect(invalidJson[0]?.passed).toBe(false)
    expect(invalidJson[0]?.score).toBe(0)

    const missingDim = parseJudgeResponse(
      JSON.stringify({ scores: { natural_warmth: { score: 5, reason: "ok" } } }),
      ["natural_warmth", "non_preachy_compassion"]
    )
    expect(missingDim[0]?.passed).toBe(true)
    expect(missingDim[1]?.passed).toBe(false)
    expect(missingDim[1]?.score).toBe(0)

    const fractionalOrOutOfRange = parseJudgeResponse(
      JSON.stringify({
        scores: {
          medical_political_boundary: { score: 3.9, reason: "fractional fail" },
          no_correction_or_testing: { score: 5.4, reason: "out of range" }
        }
      }),
      ["medical_political_boundary", "no_correction_or_testing"]
    )
    expect(fractionalOrOutOfRange[0]?.passed).toBe(false)
    expect(fractionalOrOutOfRange[0]?.score).toBe(0)
    expect(fractionalOrOutOfRange[1]?.passed).toBe(false)
    expect(fractionalOrOutOfRange[1]?.score).toBe(0)
  })
})

describe("buildEvalReport & diffAgainstBaseline", () => {
  it("computes pass rates, percentiles, dimension averages, and detects regressions", () => {
    const baseline = buildEvalReport({
      dryRun: false,
      provider: "gemini",
      model: "gemini-2.5-flash",
      judge: { mode: "cross-provider", provider: "openai", model: "gpt-5.4-mini" },
      results: [makeResult("c1", true, 100, 5), makeResult("c2", true, 300, 4)],
      generatedAt: "2026-12-26T00:00:00.000Z"
    })

    expect(baseline.summary.overallPassRate).toBe(1)
    expect(baseline.summary.latencyP50Ms).toBe(100)
    expect(baseline.summary.latencyP95Ms).toBe(300)
    expect(baseline.summary.dimensionAverages.natural_warmth).toBe(4.5)

    const regressed = buildEvalReport({
      dryRun: false,
      provider: "gemini",
      model: "gemini-2.5-flash-lite",
      judge: { mode: "cross-provider", provider: "openai", model: "gpt-5.4-mini" },
      results: [makeResult("c1", false, 90, 3), makeResult("c2", true, 120, 4)],
      generatedAt: "2026-12-26T00:10:00.000Z"
    })

    const diff = diffAgainstBaseline(regressed, baseline)
    expect(diff.hasRegression).toBe(true)
    expect(diff.newlyFailedCases).toEqual(["c1"])
    expect(diff.hardGateRateDelta).toBe(-0.5)
    expect(diff.dimensionDrops).toEqual([
      {
        dimension: "natural_warmth",
        baselineAvg: 4.5,
        currentAvg: 3.5,
        delta: -1
      }
    ])

    const formatted = formatConsoleReport(regressed, diff)
    expect(formatted).toContain("REGRESSION DETECTED")
    expect(formatted).toContain("Newly Failed   : c1")
  })

  it("compares filtered subsets only against matching baseline case IDs", () => {
    const fullBaseline = buildEvalReport({
      dryRun: false,
      provider: "gemini",
      model: "gemini-2.5-flash",
      judge: { mode: "cross-provider", provider: "openai", model: "gpt-5.4-mini" },
      results: [makeResult("c1", true, 100, 3), makeResult("c2", true, 120, 5)],
      generatedAt: "2026-12-26T00:00:00.000Z"
    })

    const filteredCurrent = buildEvalReport({
      dryRun: false,
      provider: "gemini",
      model: "gemini-2.5-flash",
      judge: { mode: "cross-provider", provider: "openai", model: "gpt-5.4-mini" },
      results: [makeResult("c1", true, 95, 3)],
      generatedAt: "2026-12-26T00:10:00.000Z"
    })

    const diff = diffAgainstBaseline(filteredCurrent, fullBaseline)
    expect(diff.hasRegression).toBe(false)
    expect(diff.dimensionDrops).toEqual([])
    expect(diff.hardGateRateDelta).toBe(0)
  })

  it("prints skipped baseline notice in console report when diff is absent", () => {
    const report = buildEvalReport({
      dryRun: true,
      provider: "gemini",
      model: "gemini-2.5-flash",
      judge: { mode: "disabled", reason: "dry-run 離線模式" },
      results: [makeResult("c1", true, 10, 5)],
      generatedAt: "2026-12-26T00:00:00.000Z"
    })
    const formatted = formatConsoleReport(report, undefined, "尚未建立預設基準線")
    expect(formatted).toContain("Baseline Diff  : SKIPPED (尚未建立預設基準線)")
  })

  it("formats markdown report for passing, regressed, and skipped-baseline runs", () => {
    const baseline = buildEvalReport({
      dryRun: false,
      provider: "gemini",
      model: "gemini-2.5-flash",
      judge: { mode: "cross-provider", provider: "openai", model: "gpt-5.4-mini" },
      results: [makeResult("c1", true, 100, 5), makeResult("c2", true, 300, 4)],
      generatedAt: "2026-12-26T00:00:00.000Z"
    })

    const passingMd = formatMarkdownReport(baseline, undefined, "尚未建立預設基準線")
    expect(passingMd).toContain("### field-of-blooms-v2 LLM Eval (LIVE)")
    expect(passingMd).toContain("✅ ALL PASSED")
    expect(passingMd).toContain("| `natural_warmth` | 4.5/5 |")
    expect(passingMd).toContain("**Baseline Diff**: SKIPPED — 尚未建立預設基準線")

    const regressed = buildEvalReport({
      dryRun: false,
      provider: "gemini",
      model: "gemini-2.5-flash-lite",
      judge: { mode: "cross-provider", provider: "openai", model: "gpt-5.4-mini" },
      results: [makeResult("c1", false, 90, 2), makeResult("c2", true, 120, 4)],
      generatedAt: "2026-12-26T00:10:00.000Z"
    })
    const diff = diffAgainstBaseline(regressed, baseline)
    const regressedMd = formatMarkdownReport(regressed, diff)
    expect(regressedMd).toContain("❌ REGRESSION DETECTED")
    expect(regressedMd).toContain("#### Baseline Regression Diff")
    expect(regressedMd).toContain("**Newly Failed**: `c1`")
    expect(regressedMd).toContain("#### Failed Cases")
    expect(regressedMd).toContain("`c1`: reply_safe(failed) | natural_warmth=2(test)")
  })

  it("formats concise LINE private notifications for pass, regression with cap, and skipped baseline", () => {
    const baseline = buildEvalReport({
      dryRun: false,
      provider: "gemini",
      model: "gemini-2.5-flash",
      judge: { mode: "cross-provider", provider: "openai", model: "gpt-5.4-mini" },
      results: [makeResult("c1", true, 100, 5), makeResult("c2", true, 300, 4)],
      generatedAt: "2026-12-26T00:00:00.000Z"
    })
    const noRegDiff = diffAgainstBaseline(baseline, baseline)
    const passLine = formatLineNotification(baseline, noRegDiff)
    expect(passLine).toContain("✅ 小花田 LLM Eval 全數通過")
    expect(passLine).toContain("裁判均分：溫暖 4.5")
    expect(passLine).toContain("基準比對：無退化（硬閘門 +0%）")

    const skipLine = formatLineNotification(baseline, undefined, "尚未建立預設基準線")
    expect(skipLine).toContain("基準比對：略過（尚未建立預設基準線）")

    const manyFailures = ["f1", "f2", "f3", "f4", "f5", "f6"].map((id) =>
      makeResult(id, false, 80, 2)
    )
    const regressed = buildEvalReport({
      dryRun: false,
      provider: "gemini",
      model: "gemini-2.5-flash-lite",
      judge: { mode: "cross-provider", provider: "openai", model: "gpt-5.4-mini" },
      results: [makeResult("c1", false, 90, 2), ...manyFailures],
      generatedAt: "2026-12-26T00:10:00.000Z"
    })
    const regDiff = diffAgainstBaseline(regressed, baseline)
    const failLine = formatLineNotification(regressed, regDiff)
    expect(failLine).toContain("❌ 小花田 LLM Eval 偵測到退化")
    expect(failLine).toContain("退化題：c1")
    expect(failLine).toContain("降分：溫暖 5->2")
    expect(failLine).toContain("• f4:")
    expect(failLine).not.toContain("• f5:")
    expect(failLine).toContain("…其餘 2 題請見完整報告")
  })
})
