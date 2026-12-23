import { Hono } from "hono"
import type { Env } from "../config/env"
import { verifyTelegramSecret } from "../telegram/secret"
import { parseTextEvent, parseVoiceEvent } from "../telegram/eventParser"
import type { TelegramUpdate } from "../telegram/types"
import { sendMessage } from "../telegram/client"
import { handleAdminCommand } from "../domain/adminCommands"
import { handleMomMessage } from "../domain/dailyFlow"
import { handleFamilyMailboxMessage } from "../domain/familyMailbox"
import { resolveIdentity } from "../domain/userResolver"
import { classifyIntent, isSharedFeatureIntent } from "../domain/stateMachine"
import { sendOpsAlert } from "../ops/alert"
import { safeLog } from "../privacy/logGuard"
import { isTelegramNotificationsEnabled } from "../domain/memberDelivery"

export const webhookTelegramRoute = new Hono<{ Bindings: Env }>()

webhookTelegramRoute.post("/webhook/telegram", async (c) => {
  const secretHeader = c.req.header("x-telegram-bot-api-secret-token") ?? null
  const isValid = verifyTelegramSecret(secretHeader, c.env.TELEGRAM_WEBHOOK_SECRET)
  if (!isValid) {
    safeLog({ type: "telegram_webhook_invalid_secret", status: 401 })
    return c.text("invalid secret", 401)
  }

  const update = (await c.req.json()) as TelegramUpdate
  const env = c.env
  if (!isTelegramNotificationsEnabled(env)) return c.text("telegram paused", 200)

  const textEvent = parseTextEvent(update)
  if (textEvent) {
    // 只記 chat id 不記內容，供首次串接時從 log 取得要填進 secrets 的 id
    safeLog({ type: "telegram_message_received", detail: textEvent.chatId })
    c.executionCtx.waitUntil(
      (async () => {
        try {
          const identity = await resolveIdentity(env, env.DB, "telegram", textEvent.chatId)
          const adminReply = await handleAdminCommand(
            env,
            env.DB,
            "telegram",
            textEvent.chatId,
            textEvent.text,
            {
              householdId: identity?.householdId,
              canAdmin: identity?.canAdmin
            }
          )
          // null = 不是指令，交給一般訊息流程；"" = 已處理但不需回話（例如立即出題）
          if (adminReply !== null) {
            // 依使用者需求暫時拿掉發到 Telegram bot 的訊息（之後還會補回來）。
            // 這裡將 sendMessage 註解保留，避免在此期間向 Telegram bot 發送訊息，日後需恢復時取消註解即可。
            // if (adminReply !== "")
            //   await sendMessage(textEvent.chatId, adminReply, env.TELEGRAM_BOT_TOKEN)
            return
          }

          if (!identity) return

          const intent = classifyIntent(textEvent.text)
          // Telegram 群組鍵盤也可能由照護者代按；固定功能鍵要在群組直接回覆，不走家人信箱。
          if (identity.role === "elder" || isSharedFeatureIntent(intent)) {
            await handleMomMessage(
              env,
              env.DB,
              textEvent.chatId,
              {
                channel: "telegram",
                kind: "text",
                text: textEvent.text
              },
              identity.householdId,
              true
            )
          } else {
            await handleFamilyMailboxMessage(
              env,
              env.DB,
              {
                channel: "telegram",
                kind: "text",
                text: textEvent.text,
                senderLabel: identity.label
              },
              identity.householdId
            )
          }
        } catch {
          safeLog({ type: "telegram_text_event_failed" })
          await sendOpsAlert("Telegram 文字訊息處理失敗", env)
        }
      })()
    )
  }

  const voiceEvent = parseVoiceEvent(update)
  if (voiceEvent) {
    safeLog({ type: "telegram_message_received", detail: voiceEvent.chatId })
    c.executionCtx.waitUntil(
      (async () => {
        try {
          const identity = await resolveIdentity(env, env.DB, "telegram", voiceEvent.chatId)
          if (!identity) return

          if (identity.role === "elder") {
            await handleMomMessage(
              env,
              env.DB,
              voiceEvent.chatId,
              {
                channel: "telegram",
                kind: "voice",
                voiceRefId: voiceEvent.fileId,
                durationMs: voiceEvent.durationMs
              },
              identity.householdId,
              true
            )
          } else {
            // Telegram voice 是 ogg：信箱只轉給媽媽 Telegram，不硬塞 LINE audio。
            await handleFamilyMailboxMessage(
              env,
              env.DB,
              {
                channel: "telegram",
                kind: "voice",
                voiceRefId: voiceEvent.fileId,
                durationMs: voiceEvent.durationMs,
                senderLabel: identity.label
              },
              identity.householdId
            )
          }
        } catch {
          safeLog({ type: "telegram_voice_event_failed" })
          await sendOpsAlert("Telegram 語音訊息處理失敗", env)
        }
      })()
    )
  }

  return c.text("ok", 200)
})
