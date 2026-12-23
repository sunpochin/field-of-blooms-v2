#!/usr/bin/env tsx
// 建立／更新 LINE Rich Menu 並設為全體使用者的預設選單。
// 需要先跑過 generate-richmenu-image.ts 產生 assets/richmenu-default.png。
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { RICH_MENU_SIZE, buildRichMenuAreas } from "../src/line/richMenu"

const IMAGE_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "assets",
  "richmenu-default.png"
)
const RICH_MENU_NAME = "field-of-blooms-default"

const token = process.env.LINE_CHANNEL_ACCESS_TOKEN

const fail = (message: string): never => {
  console.error(message)
  process.exit(1)
}

if (!token) fail("Missing LINE_CHANNEL_ACCESS_TOKEN")

const authHeaders = { Authorization: `Bearer ${token}` }

const callLineApi = async (url: string, init: RequestInit, what: string): Promise<Response> => {
  const response = await fetch(url, init)
  if (!response.ok) {
    const body = await response.text().catch(() => "")
    fail(`${what} failed: HTTP ${response.status} ${body}`)
  }
  return response
}

// 舊的預設選單留著會一直佔用扣打，也可能跟新版按鈕衝突；先清掉同名的舊選單。
const deleteExistingMenus = async (): Promise<void> => {
  const response = await callLineApi(
    "https://api.line.me/v2/bot/richmenu/list",
    { headers: authHeaders },
    "List rich menus"
  )
  const { richmenus } = (await response.json()) as {
    richmenus: { richMenuId: string; name: string }[]
  }
  const stale = richmenus.filter((menu) => menu.name === RICH_MENU_NAME)
  for (const menu of stale) {
    await callLineApi(
      `https://api.line.me/v2/bot/richmenu/${menu.richMenuId}`,
      { method: "DELETE", headers: authHeaders },
      `Delete rich menu ${menu.richMenuId}`
    )
  }
}

const createRichMenu = async (): Promise<string> => {
  const response = await callLineApi(
    "https://api.line.me/v2/bot/richmenu",
    {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        size: RICH_MENU_SIZE,
        selected: true,
        name: RICH_MENU_NAME,
        chatBarText: "選單",
        areas: buildRichMenuAreas()
      })
    },
    "Create rich menu"
  )
  const { richMenuId } = (await response.json()) as { richMenuId: string }
  return richMenuId
}

const uploadImage = async (richMenuId: string): Promise<void> => {
  const image = await readFile(IMAGE_PATH)
  await callLineApi(
    `https://api-data.line.me/v2/bot/richmenu/${richMenuId}/content`,
    {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "image/png" },
      body: new Uint8Array(image)
    },
    "Upload rich menu image"
  )
}

const setAsDefault = async (richMenuId: string): Promise<void> => {
  await callLineApi(
    `https://api.line.me/v2/bot/user/all/richmenu/${richMenuId}`,
    { method: "POST", headers: authHeaders },
    "Set default rich menu"
  )
}

const main = async () => {
  await deleteExistingMenus()
  const richMenuId = await createRichMenu()
  await uploadImage(richMenuId)
  await setAsDefault(richMenuId)
  console.log(`Rich menu ${richMenuId} created and set as default for all users.`)
}

await main()
