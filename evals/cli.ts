// 檔案用途：解析 LLM Eval CLI 參數與預設基準線策略的純函式模組。
// 所在層：evals/；不包含 node:* 或 process 等 Node 專屬 API，以維持 tsconfig.json（僅排除 evals/run.ts）型別檢查與單元測試相容。
// 主要關聯：evals/run.ts、evals/types.ts 與 test/evals/cli.test.ts。

import type { EvalCategory, EvalProvider } from "./types"

export const DEFAULT_BASELINE_PATH = "evals/baselines/default.json"

export const DEFAULT_MODEL_BY_PROVIDER: Record<EvalProvider, string> = {
  gemini: "gemini-2.5-flash",
  openai: "gpt-5.4-mini"
}

export interface CliOptions {
  dryRun: boolean
  provider: EvalProvider
  model: string
  category?: EvalCategory
  caseId?: string
  noJudge: boolean
  concurrency: number
  savePath?: string
  baselinePath?: string
  autoBaseline: boolean
  markdownSummaryPath?: string
  lineSummaryPath?: string
  notifyTelegram: boolean
}

const VALID_CATEGORIES = new Set<EvalCategory>([
  "chat",
  "followup_closing",
  "scripture",
  "proactive"
])

// 避免缺漏參數值時不小心把下一個 `--flag` 當成値吃進去
const requireFlagValue = (flag: string, next: string | undefined): string => {
  if (!next || next.startsWith("--")) {
    throw new Error(`Missing or invalid value for ${flag}`)
  }
  return next
}

export const parseCliArgs = (argv: string[]): CliOptions => {
  let dryRun = false
  let provider: EvalProvider = "gemini"
  let modelOverride: string | undefined
  let category: EvalCategory | undefined
  let caseId: string | undefined
  let noJudge = false
  let concurrency = 3
  let savePath: string | undefined
  let baselinePath: string | undefined
  let autoBaseline = false
  let markdownSummaryPath: string | undefined
  let lineSummaryPath: string | undefined
  let notifyTelegram = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === "--dry-run") {
      dryRun = true
    } else if (arg === "--no-judge") {
      noJudge = true
    } else if (arg === "--auto-baseline") {
      autoBaseline = true
    } else if (arg === "--notify-telegram") {
      notifyTelegram = true
    } else if (arg === "--provider") {
      const value = requireFlagValue(arg, next)
      if (value !== "gemini" && value !== "openai") {
        throw new Error(`Invalid --provider: ${value} (expected gemini or openai)`)
      }
      provider = value
      i++
    } else if (arg === "--model") {
      modelOverride = requireFlagValue(arg, next)
      i++
    } else if (arg === "--category") {
      const value = requireFlagValue(arg, next)
      if (!VALID_CATEGORIES.has(value as EvalCategory)) {
        throw new Error(`Invalid --category: ${value}`)
      }
      category = value as EvalCategory
      i++
    } else if (arg === "--case") {
      caseId = requireFlagValue(arg, next)
      i++
    } else if (arg === "--concurrency") {
      const value = requireFlagValue(arg, next)
      const parsed = Number.parseInt(value, 10)
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error(`Invalid --concurrency: ${value}`)
      }
      concurrency = parsed
      i++
    } else if (arg === "--save") {
      savePath = requireFlagValue(arg, next)
      i++
    } else if (arg === "--baseline") {
      baselinePath = requireFlagValue(arg, next)
      i++
    } else if (arg === "--markdown-summary") {
      markdownSummaryPath = requireFlagValue(arg, next)
      i++
    } else if (arg === "--line-summary") {
      lineSummaryPath = requireFlagValue(arg, next)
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
    baselinePath,
    autoBaseline,
    markdownSummaryPath,
    lineSummaryPath,
    notifyTelegram
  }
}

export const resolveBaselineChoice = (
  options: Pick<CliOptions, "dryRun" | "baselinePath" | "autoBaseline">,
  defaultBaselineExists: boolean
): { path?: string; notice?: string } => {
  // 使用者明確指定基準線時一律優先採納，方便手動比對任意歷史報表
  if (options.baselinePath) {
    return { path: options.baselinePath }
  }

  if (options.autoBaseline) {
    if (options.dryRun) {
      return {
        notice: "dry-run 模式略過預設基準線比對（若需強制比對請明確傳入 --baseline）"
      }
    }
    if (defaultBaselineExists) {
      return { path: DEFAULT_BASELINE_PATH }
    }
    return {
      notice:
        "尚未建立預設基準線 (evals/baselines/default.json)，本次略過回歸比對；可執行 npm run eval:baseline 建立"
    }
  }

  return {}
}
