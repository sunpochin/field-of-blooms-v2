#!/usr/bin/env tsx
// 檔案用途：唯讀檢查 Cloudflare R2 lifecycle 規則 JSON 是否安全，並輸出限縮於暫存語音前綴的建議範本。
// 所在層：scripts；維運安全護欄工具，絕不主動修改線上 Cloudflare R2 bucket 設定。
// 主要關聯：src/config/r2Keys.ts、scripts/import-photo.sh 與 TECHNICAL.md。

import { readFileSync } from "node:fs"
import {
  EPHEMERAL_VOICE_R2_PREFIXES,
  PERMANENT_PHOTO_R2_PREFIX,
  RECOMMENDED_R2_LIFECYCLE_RULES,
  validateR2LifecycleRules,
  type R2LifecycleRuleLike
} from "../src/config/r2Keys"

const USAGE = `用法（唯讀工具，不會異動線上 R2）：
  npx tsx scripts/check-r2-lifecycle.ts --example
  npx tsx scripts/check-r2-lifecycle.ts --file <lifecycle.json>

安全契約：
  - 自動刪除規則（例如 expire-voice-90d）只能套用於：${EPHEMERAL_VOICE_R2_PREFIXES.join(", ")}
  - 絕對不可套用於全 bucket（空 prefix）或 ${PERMANENT_PHOTO_R2_PREFIX}
  - 請先匯出或檢視 Cloudflare Dashboard / API 的 lifecycle 規則 JSON，人工確認後再手動更新。`

const args = process.argv.slice(2)

if (args.includes("--example")) {
  console.log(JSON.stringify({ rules: RECOMMENDED_R2_LIFECYCLE_RULES }, null, 2))
  process.exit(0)
}

const fileIdx = args.indexOf("--file")
const filePath = fileIdx >= 0 ? args[fileIdx + 1] : undefined
if (!filePath) {
  console.error(USAGE)
  process.exit(1)
}

let parsed: unknown
try {
  parsed = JSON.parse(readFileSync(filePath, "utf8"))
} catch (error) {
  console.error(`無法讀取或解析 lifecycle JSON：${filePath}`)
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}

const extractRules = (input: unknown): R2LifecycleRuleLike[] | null => {
  if (Array.isArray(input)) return input
  if (
    typeof input === "object" &&
    input !== null &&
    "rules" in input &&
    Array.isArray(input.rules)
  ) {
    return input.rules
  }
  return null
}

const rules = extractRules(parsed)
if (!rules) {
  console.error("lifecycle JSON 格式錯誤：必須是規則陣列 [...] 或包含 rules 陣列的物件。")
  process.exit(1)
}

const result = validateR2LifecycleRules(rules)
if (!result.safe) {
  console.error("❌ 偵測到可能誤刪永久老照片的 R2 lifecycle 規則：")
  for (const violation of result.violations) {
    console.error(`  - ${violation}`)
  }
  console.error("\n建議參考安全範本：npx tsx scripts/check-r2-lifecycle.ts --example")
  process.exit(1)
}

console.log(
  `✅ R2 lifecycle 規則檢查通過：所有啟用中的刪除規則皆限縮於 ${EPHEMERAL_VOICE_R2_PREFIXES.join("、")}，永久老照片（${PERMANENT_PHOTO_R2_PREFIX}）安全。`
)
