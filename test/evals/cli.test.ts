// 檔案用途：驗證 LLM Eval CLI 參數解析、防呆錯誤處理與預設基準線自動解析邏輯。
// 所在層：test/evals/；隨 npm test 於 PR CI 離線執行。
// 主要關聯：evals/cli.ts、evals/run.ts。

import { describe, expect, it } from "vitest"
import { DEFAULT_BASELINE_PATH, parseCliArgs, resolveBaselineChoice } from "../../evals/cli"

describe("parseCliArgs", () => {
  it("uses expected defaults when no flags are provided", () => {
    const parsed = parseCliArgs([])
    expect(parsed).toEqual({
      dryRun: false,
      provider: "gemini",
      model: "gemini-2.5-flash",
      category: undefined,
      caseId: undefined,
      noJudge: false,
      concurrency: 3,
      savePath: undefined,
      baselinePath: undefined,
      autoBaseline: false,
      markdownSummaryPath: undefined,
      lineSummaryPath: undefined,
      notifyTelegram: false
    })
  })

  it("parses --auto-baseline, --markdown-summary, --line-summary, --notify-telegram, --model, --category, --save, and --baseline", () => {
    const parsed = parseCliArgs([
      "--provider",
      "openai",
      "--model",
      "gpt-5.4-mini",
      "--category",
      "scripture",
      "--auto-baseline",
      "--notify-telegram",
      "--baseline",
      "custom.json",
      "--save",
      "out.json",
      "--markdown-summary",
      "evals/results/summary.md",
      "--line-summary",
      "evals/results/line.txt",
      "--no-judge",
      "--concurrency",
      "5"
    ])
    expect(parsed).toEqual({
      dryRun: false,
      provider: "openai",
      model: "gpt-5.4-mini",
      category: "scripture",
      caseId: undefined,
      noJudge: true,
      concurrency: 5,
      savePath: "out.json",
      baselinePath: "custom.json",
      autoBaseline: true,
      markdownSummaryPath: "evals/results/summary.md",
      lineSummaryPath: "evals/results/line.txt",
      notifyTelegram: true
    })
  })

  it("throws when value-taking flags lack values or swallow a subsequent flag", () => {
    expect(() => parseCliArgs(["--model"])).toThrow("Missing or invalid value for --model")
    expect(() => parseCliArgs(["--model", "--dry-run"])).toThrow(
      "Missing or invalid value for --model"
    )
    expect(() => parseCliArgs(["--markdown-summary", "--auto-baseline"])).toThrow(
      "Missing or invalid value for --markdown-summary"
    )
    expect(() => parseCliArgs(["--line-summary", "--auto-baseline"])).toThrow(
      "Missing or invalid value for --line-summary"
    )
    expect(() => parseCliArgs(["--provider", "anthropic"])).toThrow("Invalid --provider")
    expect(() => parseCliArgs(["--category", "unknown"])).toThrow("Invalid --category")
    expect(() => parseCliArgs(["--concurrency", "0"])).toThrow("Invalid --concurrency")
  })
})

describe("resolveBaselineChoice", () => {
  it("prioritizes explicit --baseline over --auto-baseline", () => {
    expect(
      resolveBaselineChoice(
        {
          dryRun: false,
          baselinePath: "evals/results/custom.json",
          autoBaseline: true
        },
        true
      )
    ).toEqual({ path: "evals/results/custom.json" })
  })

  it("selects DEFAULT_BASELINE_PATH when --auto-baseline is enabled and baseline exists", () => {
    expect(
      resolveBaselineChoice(
        {
          dryRun: false,
          baselinePath: undefined,
          autoBaseline: true
        },
        true
      )
    ).toEqual({ path: DEFAULT_BASELINE_PATH })
  })

  it("returns a friendly notice when --auto-baseline is enabled but default baseline is missing", () => {
    const resolved = resolveBaselineChoice(
      {
        dryRun: false,
        baselinePath: undefined,
        autoBaseline: true
      },
      false
    )
    expect(resolved.path).toBeUndefined()
    expect(resolved.notice).toContain("npm run eval:baseline")
  })

  it("skips default baseline in dry-run mode with a notice", () => {
    const resolved = resolveBaselineChoice(
      {
        dryRun: true,
        baselinePath: undefined,
        autoBaseline: true
      },
      true
    )
    expect(resolved.path).toBeUndefined()
    expect(resolved.notice).toContain("dry-run")
  })
})
