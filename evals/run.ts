// 檔案用途：CLI 執行入口，支援離線 dry-run、實機 Gemini/OpenAI 評測、併發控制、儲存報表與基準線比對。
// 所在層：evals/ CLI runner；透過 tsx evals/run.ts 執行，不包含於 Workers tsconfig 編譯範圍內。
// 主要關聯：evals/cases.ts、evals/graders.ts、evals/judge.ts、evals/report.ts。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { callGemini } from "../src/gemini/client"
import { callOpenAi } from "../src/openai/client"
import { EVAL_CASES } from "./cases"
import { parseCliArgs, resolveBaselineChoice, type CliOptions } from "./cli"
import { runDeterministicGraders } from "./graders"
import { runLlmJudge, selectJudgeConfig } from "./judge"
import {
  buildEvalReport,
  diffAgainstBaseline,
  formatConsoleReport,
  formatLineNotification,
  formatMarkdownReport
} from "./report"
import type { CaseEvalResult, EvalCase, EvalReport } from "./types"

// 與 src/domain/chat.ts 的 CHAT_MAX_OUTPUT_TOKENS 對齊，避免動態思考耗盡 token 造成回覆被腰斬
const TARGET_MAX_OUTPUT_TOKENS = 8192

// Worker 主程式已移除暫停中的 Telegram 通道，評測通知獨立內聯最小 sendMessage 避免反向依賴 src/。
const sendTelegramMessage = async (
  chatId: string,
  text: string,
  botToken: string
): Promise<boolean> => {
  const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 4050) })
  })
  return response.ok
}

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

const isWithinDirectory = (targetPath: string, directoryPath: string): boolean => {
  const rel = relative(resolve(directoryPath), resolve(targetPath))
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

const main = async (): Promise<void> => {
  loadLocalDevVars(resolve(".dev.vars"))
  const options = parseCliArgs(process.argv.slice(2))

  // 保護追蹤版控的正式基準線目錄，避免 dry-run 假範例意外覆寫實機基準
  if (options.dryRun && options.savePath) {
    const resolvedSave = resolveSavePath(options.savePath)
    if (isWithinDirectory(resolvedSave, resolve("evals", "baselines"))) {
      throw new Error(
        "dry-run 結果不得寫入正式基準線目錄 evals/baselines/，請改存至 evals/results/ 或以實機執行 npm run eval:baseline"
      )
    }
  }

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

  const telegramBotToken = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? ""
  const telegramChatId = process.env.SON_TELEGRAM_CHAT_ID?.trim() ?? ""
  // 跑昂貴實機推論前先檢查通知設定，缺少時立即失敗避免白花 API 額度
  if (options.notifyTelegram && (!telegramBotToken || !telegramChatId)) {
    throw new Error(
      "啟用 --notify-telegram 需要設定 TELEGRAM_BOT_TOKEN 與 SON_TELEGRAM_CHAT_ID（可寫在 .dev.vars 或環境變數）"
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

  const defaultBaselineExists = existsSync(resolve("evals", "baselines", "default.json"))
  const baselineChoice = resolveBaselineChoice(options, defaultBaselineExists)
  let baselineNote = baselineChoice.notice
  let diff = undefined

  if (baselineChoice.path) {
    const baselineRaw = readFileSync(resolve(baselineChoice.path), "utf8")
    const baselineReport = JSON.parse(baselineRaw) as EvalReport
    // 僅針對自動選用的預設基準線檢查 dryRun 誤存防呆；手動指定 --baseline 則尊重使用者意圖
    if (!options.baselinePath && baselineReport.dryRun) {
      baselineNote =
        "預設基準線為 dry-run 報表，已略過比對；請以 npm run eval:baseline 重新產生實機基準線"
    } else {
      diff = diffAgainstBaseline(report, baselineReport)
    }
  }

  console.log(formatConsoleReport(report, diff, baselineNote))

  if (options.markdownSummaryPath) {
    const summaryFullPath = resolve(options.markdownSummaryPath)
    mkdirSync(dirname(summaryFullPath), { recursive: true })
    writeFileSync(summaryFullPath, `${formatMarkdownReport(report, diff, baselineNote)}\n`, "utf8")
    console.log(`Saved markdown summary to ${summaryFullPath}`)
  }

  if (options.lineSummaryPath) {
    const lineFullPath = resolve(options.lineSummaryPath)
    mkdirSync(dirname(lineFullPath), { recursive: true })
    writeFileSync(lineFullPath, `${formatLineNotification(report, diff, baselineNote)}\n`, "utf8")
    console.log(`Saved LINE summary to ${lineFullPath}`)
  }

  if (options.savePath) {
    const fullPath = resolveSavePath(options.savePath)
    mkdirSync(dirname(fullPath), { recursive: true })
    writeFileSync(fullPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    console.log(`Saved report to ${fullPath}`)
  }

  if (options.notifyTelegram) {
    const telegramText = formatLineNotification(report, diff, baselineNote)
    let sent = false
    try {
      sent = await sendTelegramMessage(telegramChatId, telegramText, telegramBotToken)
    } catch {
      // Telegram API URL 本身包含 bot token，網路錯誤不可印出 error 或 URL
      sent = false
    }
    if (sent) {
      console.log("Sent Telegram eval summary to SON_TELEGRAM_CHAT_ID")
    } else {
      console.error(
        "Failed to send Telegram eval summary (check TELEGRAM_BOT_TOKEN / SON_TELEGRAM_CHAT_ID)"
      )
      process.exitCode = 1
    }
  }

  if (report.summary.passedCases < report.summary.totalCases || diff?.hasRegression) {
    process.exitCode = 1
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
})
