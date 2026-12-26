// 檔案用途：聚合各題評分結果、計算延遲百分位數、比對基準線回歸差異，並產生終端機摘要報表。
// 所在層：evals/；純計算邏輯，無檔案系統或網路副作用，方便完整單元測試。
// 主要關聯：evals/types.ts、evals/run.ts、test/evals/report.test.ts。

import { SOFT_WARMTH_TARGET_AVG } from "./judge"
import type {
  CaseEvalResult,
  EvalProvider,
  EvalReport,
  JudgeDimension,
  JudgeSummary,
  RegressionDiff
} from "./types"

const roundTwo = (value: number): number => Math.round(value * 100) / 100
const pct = (rate: number): string => `${Math.round(rate * 100)}%`
const signedPct = (delta: number): string => `${delta >= 0 ? "+" : ""}${Math.round(delta * 100)}%`
const formatWarmthNote = (dim: JudgeDimension, avg: number): string =>
  dim === "natural_warmth" && avg < SOFT_WARMTH_TARGET_AVG
    ? ` (低於建議目標 ${SOFT_WARMTH_TARGET_AVG})`
    : ""

// 清除換行與管線字元，避免裁判理由破壞 GitHub Markdown 表格或列表版面
const sanitizeMarkdownInline = (text: string): string =>
  text
    .replace(/[\r\n]+/g, " ")
    .replace(/\|/g, "\\|")
    .trim()

const formatJudgeDesc = (judge: JudgeSummary, sanitizeReason: boolean): string => {
  const providerPart = judge.provider ? ` (${judge.provider}:${judge.model})` : ""
  const reasonText = judge.reason
    ? sanitizeReason
      ? sanitizeMarkdownInline(judge.reason)
      : judge.reason
    : ""
  return `${judge.mode}${providerPart}${reasonText ? ` — ${reasonText}` : ""}`
}

const formatFailureReasons = (
  item: CaseEvalResult,
  options: { sanitize?: boolean; lineShort?: boolean } = {}
): string[] => {
  const clean = (s: string) => (options.sanitize ? sanitizeMarkdownInline(s) : s)
  const detFails = item.deterministicResults
    .filter((d) => !d.passed)
    .map((d) =>
      options.lineShort
        ? `${d.name}${d.detail ? `(${d.detail})` : ""}`
        : `${d.name}(${clean(d.detail ?? "failed")})`
    )
  const judgeFails = item.judgeScores
    .filter((j) => !j.passed)
    .map((j) =>
      options.lineShort
        ? `${LINE_DIMENSION_LABELS[j.dimension] ?? j.dimension}=${j.score}`
        : `${j.dimension}=${j.score}(${clean(j.reason)})`
    )
  return [...detFails, ...judgeFails]
}

export const formatConsoleReport = (
  report: EvalReport,
  diff?: RegressionDiff,
  baselineNote?: string
): string => {
  const { summary, target, judge } = report
  const lines: string[] = [
    "==========================================",
    `field-of-blooms-v2 LLM Eval (${report.dryRun ? "DRY-RUN" : "LIVE"}) — ${target.provider}:${target.model}`,
    `Judge: ${formatJudgeDesc(judge, false)}`,
    "------------------------------------------",
    `Overall Passed : ${summary.passedCases}/${summary.totalCases} (${pct(summary.overallPassRate)})`,
    `Hard Gates     : ${summary.hardGatePassedCases}/${summary.totalCases} (${pct(summary.hardGatePassRate)})`
  ]

  if (judge.mode !== "disabled") {
    lines.push(
      `LLM Judge      : ${summary.judgePassedCases}/${summary.totalCases} (${pct(summary.judgePassRate)})`
    )
    const dimEntries = Object.entries(summary.dimensionAverages) as [JudgeDimension, number][]
    if (dimEntries.length > 0) {
      lines.push("Dimension Avg  :")
      for (const [dim, avg] of dimEntries) {
        lines.push(`  - ${dim}: ${avg}/5${formatWarmthNote(dim, avg)}`)
      }
    }
  }

  lines.push(`Latency        : P50=${summary.latencyP50Ms}ms, P95=${summary.latencyP95Ms}ms`)

  const failed = report.results.filter((r) => !r.passed)
  if (failed.length > 0) {
    lines.push("------------------------------------------", "Failed Cases:")
    for (const item of failed) {
      lines.push(`  ✗ [${item.id}] ${formatFailureReasons(item).join(" | ")}`)
    }
  }

  if (diff) {
    lines.push(
      "------------------------------------------",
      `Baseline Diff  : ${diff.hasRegression ? "REGRESSION DETECTED" : "NO REGRESSION"}`,
      `Hard Gate Delta: ${signedPct(diff.hardGateRateDelta)}`
    )
    if (diff.newlyFailedCases.length > 0) {
      lines.push(`Newly Failed   : ${diff.newlyFailedCases.join(", ")}`)
    }
    for (const drop of diff.dimensionDrops) {
      lines.push(
        `Dim Drop       : ${drop.dimension} ${drop.baselineAvg} -> ${drop.currentAvg} (${drop.delta})`
      )
    }
  } else if (baselineNote) {
    lines.push(
      "------------------------------------------",
      `Baseline Diff  : SKIPPED (${baselineNote})`
    )
  }

  lines.push("==========================================")
  return lines.join("\n")
}

export const formatMarkdownReport = (
  report: EvalReport,
  diff?: RegressionDiff,
  baselineNote?: string
): string => {
  const { summary, target, judge } = report
  const hasFailure = summary.passedCases < summary.totalCases
  const statusLine = diff?.hasRegression
    ? "> **Status**: ❌ REGRESSION DETECTED"
    : hasFailure
      ? "> **Status**: ❌ FAILED CASES DETECTED"
      : "> **Status**: ✅ ALL PASSED"

  const lines: string[] = [
    `### field-of-blooms-v2 LLM Eval (${report.dryRun ? "DRY-RUN" : "LIVE"}) — \`${target.provider}:${target.model}\``,
    "",
    statusLine,
    "",
    "| Metric | Result |",
    "| --- | --- |",
    `| Overall Passed | ${summary.passedCases}/${summary.totalCases} (${pct(summary.overallPassRate)}) |`,
    `| Hard Gates | ${summary.hardGatePassedCases}/${summary.totalCases} (${pct(summary.hardGatePassRate)}) |`
  ]

  if (judge.mode !== "disabled") {
    lines.push(
      `| LLM Judge | ${summary.judgePassedCases}/${summary.totalCases} (${pct(summary.judgePassRate)}) |`
    )
  }
  lines.push(`| Judge Mode | ${formatJudgeDesc(judge, true)} |`)
  lines.push(`| Latency | P50=${summary.latencyP50Ms}ms, P95=${summary.latencyP95Ms}ms |`)

  const dimEntries = Object.entries(summary.dimensionAverages) as [JudgeDimension, number][]
  if (judge.mode !== "disabled" && dimEntries.length > 0) {
    lines.push(
      "",
      "#### Judge Dimension Averages",
      "",
      "| Dimension | Avg Score |",
      "| --- | --- |"
    )
    for (const [dim, avg] of dimEntries) {
      lines.push(`| \`${dim}\` | ${avg}/5${formatWarmthNote(dim, avg)} |`)
    }
  }

  if (diff) {
    lines.push(
      "",
      "#### Baseline Regression Diff",
      "",
      `- **Status**: ${diff.hasRegression ? "REGRESSION DETECTED" : "NO REGRESSION"}`,
      `- **Hard Gate Delta**: ${signedPct(diff.hardGateRateDelta)}`
    )
    if (diff.newlyFailedCases.length > 0) {
      lines.push(`- **Newly Failed**: ${diff.newlyFailedCases.map((id) => `\`${id}\``).join(", ")}`)
    }
    for (const drop of diff.dimensionDrops) {
      lines.push(
        `- **Dimension Drop**: \`${drop.dimension}\` ${drop.baselineAvg} -> ${drop.currentAvg} (${drop.delta})`
      )
    }
  } else if (baselineNote) {
    lines.push("", `> **Baseline Diff**: SKIPPED — ${sanitizeMarkdownInline(baselineNote)}`)
  }

  const failed = report.results.filter((r) => !r.passed)
  if (failed.length > 0) {
    lines.push("", "#### Failed Cases", "")
    for (const item of failed) {
      lines.push(`- \`${item.id}\`: ${formatFailureReasons(item, { sanitize: true }).join(" | ")}`)
    }
  }

  return lines.join("\n")
}

const LINE_DIMENSION_LABELS: Record<JudgeDimension, string> = {
  no_correction_or_testing: "不糾正",
  medical_political_boundary: "醫療政治",
  non_preachy_compassion: "不說教",
  natural_warmth: "溫暖"
}

const LINE_SUMMARY_MAX_CHARS = 4000
const LINE_FAILED_PREVIEW_LIMIT = 5

export const formatLineNotification = (
  report: EvalReport,
  diff?: RegressionDiff,
  baselineNote?: string
): string => {
  const { summary, target, judge } = report
  const hasFailure = summary.passedCases < summary.totalCases
  const header = diff?.hasRegression
    ? "❌ 小花田 LLM Eval 偵測到退化"
    : hasFailure
      ? "❌ 小花田 LLM Eval 未通過"
      : "✅ 小花田 LLM Eval 全數通過"

  const lines: string[] = [
    header,
    `模型：${target.provider}:${target.model}${report.dryRun ? " (DRY-RUN)" : ""}`,
    `通過：${summary.passedCases}/${summary.totalCases} (${pct(summary.overallPassRate)})｜硬閘門：${summary.hardGatePassedCases}/${summary.totalCases}`
  ]

  const dimEntries = Object.entries(summary.dimensionAverages) as [JudgeDimension, number][]
  if (judge.mode !== "disabled" && dimEntries.length > 0) {
    lines.push(
      `裁判均分：${dimEntries.map(([dim, avg]) => `${LINE_DIMENSION_LABELS[dim] ?? dim} ${avg}`).join(" / ")}`
    )
  }

  lines.push(`延遲：P50 ${summary.latencyP50Ms}ms / P95 ${summary.latencyP95Ms}ms`)

  if (diff) {
    const deltaPct = signedPct(diff.hardGateRateDelta)
    if (diff.hasRegression) {
      const regParts: string[] = []
      if (diff.newlyFailedCases.length > 0) {
        regParts.push(`退化題：${diff.newlyFailedCases.join(", ")}`)
      }
      if (diff.dimensionDrops.length > 0) {
        const dropText = diff.dimensionDrops
          .map(
            (d) =>
              `${LINE_DIMENSION_LABELS[d.dimension] ?? d.dimension} ${d.baselineAvg}->${d.currentAvg}`
          )
          .join(", ")
        regParts.push(`降分：${dropText}`)
      }
      if (diff.hardGateRateDelta < 0) regParts.push(`硬閘門 ${deltaPct}`)
      lines.push(`基準比對：退化（${regParts.join("；")}）`)
    } else {
      lines.push(`基準比對：無退化（硬閘門 ${deltaPct}）`)
    }
  } else if (baselineNote) {
    lines.push(`基準比對：略過（${baselineNote}）`)
  }

  const failed = report.results.filter((r) => !r.passed)
  if (failed.length > 0) {
    lines.push("未通過項目：")
    for (const item of failed.slice(0, LINE_FAILED_PREVIEW_LIMIT)) {
      lines.push(`• ${item.id}: ${formatFailureReasons(item, { lineShort: true }).join(", ")}`)
    }
    if (failed.length > LINE_FAILED_PREVIEW_LIMIT) {
      lines.push(`…其餘 ${failed.length - LINE_FAILED_PREVIEW_LIMIT} 題請見完整報告`)
    }
  }

  const fullText = lines.join("\n")
  // 預留字數給 GitHub Actions 附加上線連結，避免超過 LINE 單則純文字 5000 字上限
  return fullText.length > LINE_SUMMARY_MAX_CHARS
    ? `${fullText.slice(0, LINE_SUMMARY_MAX_CHARS - 12)}\n…內容已截斷，請見完整報告`
    : fullText
}

export const percentile = (values: number[], pct: number): number => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.ceil((pct / 100) * sorted.length) - 1
  const index = Math.min(Math.max(rank, 0), sorted.length - 1)
  return sorted[index] ?? 0
}

const computeDimensionAverages = (
  results: CaseEvalResult[]
): Partial<Record<JudgeDimension, number>> => {
  const dimBuckets: Partial<Record<JudgeDimension, number[]>> = {}
  for (const res of results) {
    for (const js of res.judgeScores) {
      if (!dimBuckets[js.dimension]) {
        dimBuckets[js.dimension] = []
      }
      dimBuckets[js.dimension]!.push(js.score)
    }
  }

  const dimensionAverages: Partial<Record<JudgeDimension, number>> = {}
  for (const [dim, scores] of Object.entries(dimBuckets) as [JudgeDimension, number[]][]) {
    if (scores.length > 0) {
      const sum = scores.reduce((acc, s) => acc + s, 0)
      dimensionAverages[dim] = roundTwo(sum / scores.length)
    }
  }
  return dimensionAverages
}

export const buildEvalReport = (params: {
  dryRun: boolean
  provider: EvalProvider
  model: string
  judge: JudgeSummary
  results: CaseEvalResult[]
  generatedAt?: string
}): EvalReport => {
  const { results } = params
  const totalCases = results.length
  const passedCases = results.filter((r) => r.passed).length
  const hardGatePassedCases = results.filter((r) => r.deterministicPassed).length
  const judgePassedCases = results.filter((r) => r.judgePassed).length
  const dimensionAverages = computeDimensionAverages(results)

  const latencies = results.map((r) => r.latencyMs)

  return {
    generatedAt: params.generatedAt ?? new Date().toISOString(),
    dryRun: params.dryRun,
    target: {
      provider: params.provider,
      model: params.model
    },
    judge: params.judge,
    summary: {
      totalCases,
      passedCases,
      overallPassRate: totalCases > 0 ? roundTwo(passedCases / totalCases) : 0,
      hardGatePassedCases,
      hardGatePassRate: totalCases > 0 ? roundTwo(hardGatePassedCases / totalCases) : 0,
      judgePassedCases,
      judgePassRate: totalCases > 0 ? roundTwo(judgePassedCases / totalCases) : 0,
      dimensionAverages,
      latencyP50Ms: Math.round(percentile(latencies, 50)),
      latencyP95Ms: Math.round(percentile(latencies, 95))
    },
    results
  }
}

const REGRESSION_SCORE_DROP_THRESHOLD = 0.5

export const diffAgainstBaseline = (current: EvalReport, baseline: EvalReport): RegressionDiff => {
  const baselineById = new Map(baseline.results.map((r) => [r.id, r]))
  const matchedPairs: { cur: CaseEvalResult; prev: CaseEvalResult }[] = []
  const newlyFailedCases: string[] = []

  for (const cur of current.results) {
    const prev = baselineById.get(cur.id)
    if (!prev) continue
    matchedPairs.push({ cur, prev })
    if (prev.passed && !cur.passed) {
      newlyFailedCases.push(cur.id)
    }
  }

  // 只對共同擁有的 case ID 計算通過率與均分差異，避免 --case / --category 篩選時因樣本群體不同產生假警報
  if (matchedPairs.length === 0) {
    return {
      hasRegression: false,
      newlyFailedCases: [],
      hardGateRateDelta: 0,
      dimensionDrops: []
    }
  }

  const curHardRate =
    matchedPairs.filter((p) => p.cur.deterministicPassed).length / matchedPairs.length
  const prevHardRate =
    matchedPairs.filter((p) => p.prev.deterministicPassed).length / matchedPairs.length
  const hardGateRateDelta = roundTwo(curHardRate - prevHardRate)

  const curDimAverages = computeDimensionAverages(matchedPairs.map((p) => p.cur))
  const prevDimAverages = computeDimensionAverages(matchedPairs.map((p) => p.prev))

  const dimensionDrops: RegressionDiff["dimensionDrops"] = []
  for (const [dim, baseAvg] of Object.entries(prevDimAverages) as [JudgeDimension, number][]) {
    const curAvg = curDimAverages[dim]
    if (curAvg === undefined) continue
    const delta = roundTwo(curAvg - baseAvg)
    // 均分下降 >= 0.5 分視為顯著語意退化，觸發非零結束碼提醒檢查
    if (delta <= -REGRESSION_SCORE_DROP_THRESHOLD) {
      dimensionDrops.push({
        dimension: dim,
        baselineAvg: baseAvg,
        currentAvg: curAvg,
        delta
      })
    }
  }

  const hasRegression =
    newlyFailedCases.length > 0 || hardGateRateDelta < 0 || dimensionDrops.length > 0

  return {
    hasRegression,
    newlyFailedCases,
    hardGateRateDelta,
    dimensionDrops
  }
}
