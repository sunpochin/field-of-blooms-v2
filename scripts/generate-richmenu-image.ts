#!/usr/bin/env tsx
// 檔案用途：將 LINE Rich Menu SVG 轉繪為 PNG 並輸出至 assets/richmenu-default.png。
// 所在層：scripts/ 一次性素材產生工具；與 Worker 線上執行期分離。
// 主要關聯：src/line/richMenu.ts、assets/richmenu-default.png 與 scripts/setup-line-richmenu.ts。
// 由於輸出圖檔已直接進版控、極少重繪，將 sharp 自 devDependencies 移除改採動態載入以精簡安裝體積。
import { writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { RICH_MENU_SIZE, RICH_MENU_COLUMN_WIDTH, RICH_MENU_BUTTONS } from "../src/line/richMenu"

const OUTPUT_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "assets",
  "richmenu-default.png"
)

// 長輩可視性鐵律：大字、高對比、格子之間留白清楚分隔（見 CLAUDE.md 設計鐵律 #5）。
const buildSvg = (): string => {
  const { width, height } = RICH_MENU_SIZE
  const columns = RICH_MENU_BUTTONS.map((button, index) => {
    const x = index * RICH_MENU_COLUMN_WIDTH
    const centerX = x + RICH_MENU_COLUMN_WIDTH / 2
    return `
      <rect x="${x}" y="0" width="${RICH_MENU_COLUMN_WIDTH}" height="${height}" fill="${button.color}" />
      <rect x="${x}" y="0" width="${RICH_MENU_COLUMN_WIDTH}" height="${height}" fill="none" stroke="#ffffff" stroke-width="4" />
      <text x="${centerX}" y="${height / 2 - 40}" font-size="140" text-anchor="middle" dominant-baseline="middle">${button.emoji}</text>
      <text x="${centerX}" y="${height / 2 + 140}" font-size="108" font-family="PingFang TC, Heiti TC, Noto Sans TC, sans-serif" font-weight="800" fill="#ffffff" text-anchor="middle" dominant-baseline="middle">${button.caption}</text>
    `
  }).join("\n")

  return `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">${columns}</svg>`
}

const main = async () => {
  let sharpModule: {
    default: (input: Buffer) => { png: () => { toBuffer: () => Promise<Buffer> } }
  }
  try {
    sharpModule = (await import("sharp")) as typeof sharpModule
  } catch {
    console.error(
      "Missing optional package 'sharp'. Run on demand via:\n" +
        "  npx --package=sharp tsx scripts/generate-richmenu-image.ts\n" +
        "or temporarily install with: npm install --no-save sharp"
    )
    process.exitCode = 1
    return
  }

  const svg = buildSvg()
  const png = await sharpModule.default(Buffer.from(svg)).png().toBuffer()
  await writeFile(OUTPUT_PATH, png)
  console.log(`Rich menu image written to ${OUTPUT_PATH}`)
}

await main()
