// 檔案用途：多輪長輩語音對練 Playtest 的 CLI 執行入口，支援離線 dry-run 與實機 Gemini 連續對話驗證。
// 所在層：evals/ CLI runner；透過 tsx evals/playtest.ts 執行，排除於 Workers tsconfig 編譯範圍外。
// 主要關聯：evals/playtestCore.ts、src/gemini/client.ts 與 package.json（eval:playtest / eval:playtest:dry）。

import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { callGemini } from "../src/gemini/client"
import {
  formatPlaytestReport,
  hasPlaytestFailure,
  parsePlaytestCliArgs,
  PLAYTEST_SCENARIOS,
  runPlaytestSuite
} from "./playtestCore"

// 與 evals/run.ts 對齊輸出上限，避免 Gemini 動態思考耗盡 token 截斷口語回覆
const PLAYTEST_MAX_OUTPUT_TOKENS = 8192

// 本機未匯出環境變數時自動補讀未進版控的 .dev.vars（不覆蓋既有 env，且絕不印出金鑰值）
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

const main = async (): Promise<void> => {
  loadLocalDevVars(resolve(".dev.vars"))
  const options = parsePlaytestCliArgs(process.argv.slice(2))

  const selectedScenarios = options.scenarioId
    ? PLAYTEST_SCENARIOS.filter((s) => s.id === options.scenarioId)
    : PLAYTEST_SCENARIOS

  if (selectedScenarios.length === 0) {
    throw new Error(`找不到指定的對練劇本：${options.scenarioId}`)
  }

  const geminiApiKey = process.env.GEMINI_API_KEY?.trim() ?? ""
  if (!options.dryRun && !geminiApiKey) {
    throw new Error(
      "實機多輪對練需要設定 GEMINI_API_KEY（可寫在 .dev.vars 或環境變數），或改用 --dry-run"
    )
  }

  const report = await runPlaytestSuite({
    scenarios: selectedScenarios,
    dryRun: options.dryRun,
    model: options.model,
    generateReply: options.dryRun
      ? undefined
      : async ({ scenario, turnIndex, prompt }) =>
          callGemini(prompt, geminiApiKey, options.model, undefined, {
            maxOutputTokens: PLAYTEST_MAX_OUTPUT_TOKENS,
            logLabel: `playtest_${scenario.id}_t${turnIndex}`
          })
  })

  console.log(formatPlaytestReport(report))

  if (hasPlaytestFailure(report)) {
    process.exitCode = 1
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
})
