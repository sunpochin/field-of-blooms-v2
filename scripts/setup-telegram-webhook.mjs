#!/usr/bin/env node

// 公開 repo 不寫死真實部署網域，由執行環境傳入 WORKER_URL
const env = process.env
const token = env.TELEGRAM_BOT_TOKEN
const webhookSecret = env.TELEGRAM_WEBHOOK_SECRET
const rawWorkerUrl = env.WORKER_URL?.trim() ?? ""
const notifyChatId = env.TELEGRAM_NOTIFY_CHAT_ID

const fail = (message) => {
  console.error(message)
  process.exit(1)
}

if (!token) fail("Missing TELEGRAM_BOT_TOKEN")
if (!webhookSecret) fail("Missing TELEGRAM_WEBHOOK_SECRET")
if (!rawWorkerUrl) fail("Missing WORKER_URL (e.g. https://your-worker.workers.dev)")

const workerUrl = rawWorkerUrl.replace(/\/+$/, "")

const apiUrl = (method) => `https://api.telegram.org/bot${token}/${method}`

const callTelegram = async (method, body) => {
  const response = await fetch(apiUrl(method), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  })
  const json = await response.json().catch(() => null)
  if (!response.ok || !json?.ok) {
    const description = json?.description ?? `HTTP ${response.status}`
    fail(`Telegram ${method} failed: ${description}`)
  }
  return json.result
}

const webhookUrl = `${workerUrl}/webhook/telegram`

// Telegram 的 webhook secret 是唯一能證明請求真的來自 Telegram 的防線；
// token 只放在環境變數與 Cloudflare secret，避免被寫進 repo 或 shell command。
const me = await callTelegram("getMe", {})
await callTelegram("setWebhook", {
  url: webhookUrl,
  secret_token: webhookSecret,
  allowed_updates: ["message"]
})

if (notifyChatId) {
  await callTelegram("sendMessage", {
    chat_id: notifyChatId,
    text: `小花田 Telegram webhook 已設定完成。\nBot: @${me.username}\nWebhook: ${webhookUrl}`
  })
}

console.log(`Telegram bot @${me.username} is connected to ${webhookUrl}`)
