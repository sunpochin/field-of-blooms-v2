// 檔案用途：接收並驗證 LINE Webhook 事件，分流至管理指令、長輩對話流程或家人語音信箱。
// 所在層：src/routes；Worker HTTP 入口路由之一。
// 主要關聯：src/domain/dailyFlow.ts、src/domain/familyMailbox.ts 與 src/domain/adminCommands.ts。

import { Hono } from "hono"
import type { Env } from "../config/env"
import { verifyLineSignature } from "../line/signature"
import { parseAudioEvents, parseOtherEvents, parseTextEvents } from "../line/eventParser"
import type { LineWebhookBody } from "../line/types"
import { replyText } from "../line/client"
import { handleAdminCommand } from "../domain/adminCommands"
import { handleMomMessage } from "../domain/dailyFlow"
import { handleFamilyMailboxMessage } from "../domain/familyMailbox"
import { resolveIdentity } from "../domain/userResolver"
import { classifyIntent, isSharedFeatureIntent } from "../domain/stateMachine"
import { sendOpsAlert } from "../ops/alert"
import { safeLog } from "../privacy/logGuard"
import * as repo from "../db/repo"

// 只有在家庭尚未綁定群組時自動記錄；已綁定後不允許其他群組訊息靜默覆寫，防止群組劫持。
const bindLineGroupIfUnset = async (
  db: D1Database,
  groupId: string,
  householdId: number
): Promise<void> => {
  try {
    const existing = await repo.getLineGroupId(db, householdId)
    if (!existing) {
      await repo.setLineGroupId(db, groupId, householdId)
    } else if (existing !== groupId) {
      safeLog({ type: "line_group_id_change_ignored" })
    }
  } catch {
    // 記住群組是加值功能；D1 短暫故障時仍要先用 LINE reply 回應當下訊息。
    safeLog({ type: "line_group_id_store_failed" })
  }
}

export const webhookLineRoute = new Hono<{ Bindings: Env }>()

webhookLineRoute.post("/webhook/line", async (c) => {
  const signature = c.req.header("x-line-signature") ?? null
  const rawBody = await c.req.text()

  const isValid = await verifyLineSignature(rawBody, signature, c.env.LINE_CHANNEL_SECRET)
  if (!isValid) {
    safeLog({ type: "line_webhook_invalid_signature", status: 401 })
    return c.text("invalid signature", 401)
  }

  const body = JSON.parse(rawBody) as LineWebhookBody
  const env = c.env

  for (const event of parseTextEvents(body)) {
    if (!event.userId) continue

    // 只記 userId 不記內容：新使用者（你或媽媽）第一次傳訊息時，
    // 用 `wrangler tail` 看這行就能取得要填進 secrets 的 userId。
    safeLog({ type: "line_message_received", detail: event.userId })

    c.executionCtx.waitUntil(
      (async () => {
        try {
          const identity = await resolveIdentity(env, env.DB, "line", event.userId!)
          if (event.groupId && identity) {
            await bindLineGroupIfUnset(env.DB, event.groupId, identity.householdId)
          }
          const adminReply = await handleAdminCommand(
            env,
            env.DB,
            "line",
            event.userId!,
            event.text,
            {
              householdId: identity?.householdId,
              canAdmin: identity?.canAdmin,
              lineGroupId: event.groupId
            }
          )
          // null = 不是指令，交給一般訊息流程；"" = 已處理但不需回話（例如立即出題）
          if (adminReply !== null) {
            if (adminReply !== "" && event.replyToken)
              await replyText(event.replyToken, adminReply, env.LINE_CHANNEL_ACCESS_TOKEN)
            return
          }

          if (!identity) return

          const intent = classifyIntent(event.text)
          // LINE 群組沒有可靠的 rich menu；家人代按「聽經/點歌/聊天」時也要回在當下聊天室，
          // 否則會被家人信箱轉送給媽媽，按鈕體驗就斷掉。
          if (identity.role === "elder" || isSharedFeatureIntent(intent)) {
            await handleMomMessage(
              env,
              env.DB,
              event.userId!,
              {
                channel: "line",
                kind: "text",
                text: event.text,
                lineReplyToken: event.replyToken,
                // 保留原始來源聊天室（群組優先，否則為私聊 userId），避免 replyToken 過期退回 push 時誤發到別處
                lineReplyTargetId: event.groupId ?? event.userId
              },
              identity.householdId,
              true
            )
          } else if (!event.groupId) {
            // 只有在 1 對 1 私聊傳給 bot 時才當作「家人語音信箱」轉交；
            // 若是在同一個家庭群組聊天，長輩已經直接看得到，不重複重播洗版。
            await handleFamilyMailboxMessage(
              env,
              env.DB,
              {
                channel: "line",
                kind: "text",
                text: event.text,
                senderLabel: identity.label
              },
              identity.householdId
            )
          }
        } catch {
          safeLog({ type: "line_text_event_failed" })
          await sendOpsAlert("LINE 文字訊息處理失敗", env)
        }
      })()
    )
  }

  for (const event of parseAudioEvents(body)) {
    if (!event.userId) continue

    safeLog({ type: "line_message_received", detail: event.userId })

    c.executionCtx.waitUntil(
      (async () => {
        try {
          const identity = await resolveIdentity(env, env.DB, "line", event.userId!)
          if (!identity) return
          if (event.groupId) {
            await bindLineGroupIfUnset(env.DB, event.groupId, identity.householdId)
          }

          if (identity.role === "elder") {
            await handleMomMessage(
              env,
              env.DB,
              event.userId!,
              {
                channel: "line",
                kind: "voice",
                voiceRefId: event.messageId,
                durationMs: event.durationMs ?? 0,
                lineReplyToken: event.replyToken,
                lineReplyTargetId: event.groupId ?? event.userId
              },
              identity.householdId,
              true
            )
          } else if (!event.groupId) {
            // 只有私聊傳給 bot 的家人語音才走信箱轉送；群組內的自然語音不回音重播。
            await handleFamilyMailboxMessage(
              env,
              env.DB,
              {
                channel: "line",
                kind: "voice",
                voiceRefId: event.messageId,
                durationMs: event.durationMs ?? 0,
                senderLabel: identity.label
              },
              identity.householdId
            )
          }
        } catch {
          safeLog({ type: "line_audio_event_failed" })
          await sendOpsAlert("LINE 語音訊息處理失敗", env)
        }
      })()
    )
  }

  for (const event of parseOtherEvents(body)) {
    if (!event.userId) continue

    safeLog({ type: "line_message_received", detail: event.userId })

    c.executionCtx.waitUntil(
      (async () => {
        try {
          const identity = await resolveIdentity(env, env.DB, "line", event.userId!)
          // 只接住長輩傳的貼圖／照片，避免家人在群組貼圖時觸發小花田插話。
          if (!identity || identity.role !== "elder") return
          if (event.groupId) {
            await bindLineGroupIfUnset(env.DB, event.groupId, identity.householdId)
          }

          await handleMomMessage(
            env,
            env.DB,
            event.userId!,
            {
              channel: "line",
              kind: "other",
              lineReplyToken: event.replyToken,
              lineReplyTargetId: event.groupId ?? event.userId
            },
            identity.householdId,
            true
          )
        } catch {
          safeLog({ type: "line_other_event_failed" })
          await sendOpsAlert("LINE 貼圖／照片訊息處理失敗", env)
        }
      })()
    )
  }

  return c.text("ok", 200)
})
