// 檔案用途：CLI 執行入口，支援離線 dry-run、實機 Gemini/OpenAI 評測、併發控制、儲存報表與基準線比對。
// 所在層：evals/ CLI runner；透過 tsx evals/run.ts 執行，不包含於 Workers tsconfig 編譯範圍內。
// 主要關聯：evals/cases.ts、evals/graders.ts、evals/judge.ts、evals/report.ts。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { callGemini } from "../src/gemini/client"
import { callOpenAi } from "../src/openai/client"
import { EVAL_CASES } from "./cases"
import { runDeterministicGraders } from "./graders"
import { runLlmJudge, selectJudgeConfig } from "./judge"
import { buildEvalReport, diffAgainstBaseline, formatConsoleReport } from "./report"
import type { CaseEvalResult, EvalCategory, EvalCase, EvalProvider, EvalReport } from "./types"

interface CliOptions {
  dryRun: boolean
  provider: EvalProvider
  model: string
  category?: EvalCategory
  caseId?: string
  noJudge: boolean
  concurrency: number
  savePath?: string
  baselinePath?: string
}

// 與 src/domain/chat.ts 的 CHAT_MAX_OUTPUT_TOKENS 對齊，避免動態思考耗盡 token 造成回覆被腰斬
const TARGET_MAX_OUTPUT_TOKENS = 8192

const DEFAULT_MODEL_BY_PROVIDER: Record<EvalProvider, string> = {
  gemini: "gemini-2.5-flash",
  openai: "gpt-5.4-mini"
}

const VALID_CATEGORIES = new Set<EvalCategory>([
  "chat",
  "followup_closing",
  "scripture",
  "proactive"
])

// 本機執行若沒有預先匯出環境變數，自動補讀未進版控的 .dev.vars（不覆蓋已存在環境變數，絕不印出金鑰）
const loadLocalDevVars = (filePath: string): void => {
  if (!existsSync(filePath)) return
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const eqIndex = line.indexOf("=")
    if (eqIndex <= 0) continue
    const key = line.slice(0, eqIndex).trim()
    let val = line.slice(eqIndex + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (key && !process.env[key] && val) {
      process.env[key] = val
    }
  }
}

const parseArgs = (argv: string[]): CliOptions => {
  let dryRun = false
  let provider: EvalProvider = "gemini"
  let modelOverride: string | undefined
  let category: EvalCategory | undefined
  let caseId: string | undefined
  let noJudge = false
  let concurrency = 3
  let savePath: string | undefined
  let baselinePath: string | undefined

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === "--dry-run") {
      dryRun = true
    } else if (arg === "--no-judge") {
      noJudge = true
    } else if (arg === "--provider" && next) {
      if (next !== "gemini" && next !== "openai") {
        throw new Error(`Invalid --provider: ${next} (expected gemini or openai)`)
      }
      provider = next
      i++
    } else if (arg === "--model" && next) {
      modelOverride = next
      i++
    } else if (arg === "--category" && next) {
      if (!VALID_CATEGORIES.has(next as EvalCategory)) {
        throw new Error(`Invalid --category: ${next}`)
      }
      category = next as EvalCategory
      i++
    } else if (arg === "--case" && next) {
      caseId = next
      i++
    } else if (arg === "--concurrency" && next) {
      const parsed = Number.parseInt(next, 10)
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error(`Invalid --concurrency: ${next}`)
      }
      concurrency = parsed
      i++
    } else if (arg === "--save" && next) {
      savePath = next
      i++
    } else if (arg === "--baseline" && next) {
      baselinePath = next
      i++
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`)
    }
  }

  return {
    dryRun,
    provider,
    model: modelOverride ?? DEFAULT_MODEL_BY_PROVIDER[provider],
    category,
    caseId,
    noJudge,
    concurrency,
    savePath,
    baselinePath
  }
}

const mapWithConcurrency = async <T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> => {
  const results = new Array<R>(items.length)
  let nextIndex = 0

  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const current = nextIndex
      nextIndex++
      const item = items[current]
      if (item !== undefined) {
        results[current] = await worker(item)
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => runWorker())
  await Promise.all(workers)
  return results
}

const resolveSavePath = (rawPath: string): string => {
  if (isAbsolute(rawPath) || rawPath.includes("/") || rawPath.includes("\\")) {
    return resolve(rawPath)
  }
  return resolve(join("evals", "results", rawPath))
}

const evaluateSingleCase = async (
  evalCase: EvalCase,
  options: CliOptions,
  targetApiKey: string,
  judgeSelection: ReturnType<typeof selectJudgeConfig>
): Promise<CaseEvalResult> => {
  const startedAt = Date.now()
  let output: string | null = null

  if (options.dryRun) {
    output = evalCase.dryRunSampleOutput
  } else if (options.provider === "gemini") {
    output = await callGemini(evalCase.prompt, targetApiKey, options.model, undefined, {
      maxOutputTokens: evalCase.maxOutputTokens ?? TARGET_MAX_OUTPUT_TOKENS,
      logLabel: `eval_target_${evalCase.id}`
    })
  } else {
    output = await callOpenAi(evalCase.prompt, targetApiKey, options.model, {
      maxOutputTokens: evalCase.maxOutputTokens ?? TARGET_MAX_OUTPUT_TOKENS,
      logLabel: `eval_target_${evalCase.id}`
    })
  }

  const latencyMs = Date.now() - startedAt
  const deterministicResults = runDeterministicGraders(output, evalCase)
  const deterministicPassed = deterministicResults.every((r) => r.passed)

  // 若硬性規則已失敗或未啟用裁判，仍標記 judgePassed（不重複呼叫裁判節省費用）
  const shouldRunJudge =
    !options.dryRun && deterministicPassed && judgeSelection.enabled && output !== null
  const judgeScores = shouldRunJudge ? await runLlmJudge(evalCase, output, judgeSelection) : []
  const judgePassed =
    judgeScores.length === 0 ? deterministicPassed : judgeScores.every((s) => s.passed)

  return {
    id: evalCase.id,
    category: evalCase.category,
    title: evalCase.title,
    output,
    latencyMs,
    deterministicResults,
    deterministicPassed,
    judgeScores,
    judgePassed,
    passed: deterministicPassed && judgePassed
  }
}

const main = async (): Promise<void> => {
  loadLocalDevVars(resolve(".dev.vars"))
  const options = parseArgs(process.argv.slice(2))

  let selectedCases = EVAL_CASES
  if (options.category) {
    selectedCases = selectedCases.filter((c) => c.category === options.category)
  }
  if (options.caseId) {
    selectedCases = selectedCases.filter((c) => c.id === options.caseId)
  }
  if (selectedCases.length === 0) {
    throw new Error("沒有符合篩選條件的測試案例")
  }

  const geminiApiKey = process.env.GEMINI_API_KEY
  const openaiApiKey = process.env.OPENAI_API_KEY
  const targetApiKey = (options.provider === "gemini" ? geminiApiKey : openaiApiKey)?.trim() ?? ""

  if (!options.dryRun && !targetApiKey) {
    const neededEnv = options.provider === "gemini" ? "GEMINI_API_KEY" : "OPENAI_API_KEY"
    throw new Error(
      `實機評測需要設定 ${neededEnv}（可寫在 .dev.vars 或環境變數），或改用 --dry-run`
    )
  }

  const judgeSelection = options.dryRun
    ? { enabled: false, summary: { mode: "disabled" as const, reason: "dry-run 離線模式" } }
    : selectJudgeConfig({
        targetProvider: options.provider,
        targetModel: options.model,
        geminiApiKey,
        openaiApiKey,
        disableJudge: options.noJudge
      })

  const results = await mapWithConcurrency(selectedCases, options.concurrency, (evalCase) =>
    evaluateSingleCase(evalCase, options, targetApiKey, judgeSelection)
  )

  const report = buildEvalReport({
    dryRun: options.dryRun,
    provider: options.provider,
    model: options.model,
    judge: judgeSelection.summary,
    results
  })

  let diff = undefined
  if (options.baselinePath) {
    const baselineRaw = readFileSync(resolve(options.baselinePath), "utf8")
    const baselineReport = JSON.parse(baselineRaw) as EvalReport
    diff = diffAgainstBaseline(report, baselineReport)
  }

  console.log(formatConsoleReport(report, diff))

  if (options.savePath) {
    const fullPath = resolveSavePath(options.savePath)
    mkdirSync(dirname(fullPath), { recursive: true })
    writeFileSync(fullPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    console.log(`Saved report to ${fullPath}`)
  }

  if (report.summary.passedCases < report.summary.totalCases || diff?.hasRegression) {
    process.exitCode = 1
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
})
