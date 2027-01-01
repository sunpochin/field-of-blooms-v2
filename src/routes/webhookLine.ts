// 檔案用途：接收並驗證 LINE Webhook 事件，分流至管理指令、長輩對話流程或家人語音信箱。
// 所在層：src/routes；Worker HTTP 入口路由之一。
// 主要關聯：src/domain/dailyFlow.ts、src/domain/familyMailbox.ts 與 src/domain/adminCommands.ts。

import { Hono } from "hono"
import type { Env } from "../config/env"
import { verifyLineSignature } from "../line/signature"
import { parseAudioEvents, parseOtherEvents, parseTextEvents } from "../line/eventParser"
import type { LineWebhookBody } from "../line/types"
import { replyText } from "../line/client"
import { handleAdminCommand, isAdmin } from "../domain/adminCommands"
import { handleMomMessage } from "../domain/dailyFlow"
import { handleFamilyMailboxMessage } from "../domain/familyMailbox"
import { handleAdminNonImageWhileDrafting, handleAdminPhotoUpload } from "../domain/photoPrompts"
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

// 統一封裝 webhook 非同步處理、userId 安全日誌（不記內容）與失敗告警，避免三種訊息型別重複樣板。
const dispatchUserEvent = (
  waitUntil: (promise: Promise<unknown>) => void,
  env: Env,
  userId: string | undefined,
  errorLogType: string,
  alertSummary: string,
  task: (validUserId: string) => Promise<void>
): void => {
  if (!userId) return
  safeLog({ type: "line_message_received", detail: userId })
  waitUntil(
    task(userId).catch(async () => {
      safeLog({ type: errorLogType })
      await sendOpsAlert(alertSummary, env)
    })
  )
}

export const webhookLineRoute = new Hono<{ Bindings: Env }>()

webhookLineRoute.post("/webhook/line", async (c) => {
  const signature = c.req.header("x-line-signature") ?? null
  const rawBody = await c.req.text()

  if (!(await verifyLineSignature(rawBody, signature, c.env.LINE_CHANNEL_SECRET))) {
    safeLog({ type: "line_webhook_invalid_signature", status: 401 })
    return c.text("invalid signature", 401)
  }

  const body = JSON.parse(rawBody) as LineWebhookBody
  const env = c.env
  const waitUntil = (p: Promise<unknown>) => c.executionCtx.waitUntil(p)

  for (const event of parseTextEvents(body)) {
    dispatchUserEvent(
      waitUntil,
      env,
      event.userId,
      "line_text_event_failed",
      "LINE 文字訊息處理失敗",
      async (userId) => {
        const identity = await resolveIdentity(env, env.DB, "line", userId)
        if (event.groupId && identity) {
          await bindLineGroupIfUnset(env.DB, event.groupId, identity.householdId)
        }
        const adminReply = await handleAdminCommand(env, env.DB, "line", userId, event.text, {
          householdId: identity?.householdId,
          role: identity?.role,
          canAdmin: identity?.canAdmin,
          lineGroupId: event.groupId,
          lineRoomId: event.roomId
        })
        // null = 不是指令，交給一般訊息流程；"" = 已處理但不需回話（例如立即出題）
        if (adminReply !== null) {
          if (adminReply !== "" && event.replyToken) {
            await replyText(event.replyToken, adminReply, env.LINE_CHANNEL_ACCESS_TOKEN)
          }
          return
        }
        if (!identity) return

        // 群組與多人聊天室無 rich menu，家人代按「聽經/點歌/聊天」時也要回在當下聊天室，避免走入信箱轉送。
        if (identity.role === "elder" || isSharedFeatureIntent(classifyIntent(event.text))) {
          await handleMomMessage(
            env,
            env.DB,
            userId,
            {
              channel: "line",
              kind: "text",
              text: event.text,
              lineReplyToken: event.replyToken,
              lineReplyTargetId: event.groupId ?? event.roomId ?? userId
            },
            identity.householdId,
            true
          )
        } else if (!event.groupId && !event.roomId) {
          // 僅 1 對 1 私聊傳給 bot 才當作家人信箱轉交；群組與多人聊天室對話長輩已直接看得到，不回音洗版。
          await handleFamilyMailboxMessage(
            env,
            env.DB,
            { channel: "line", kind: "text", text: event.text, senderLabel: identity.label },
            identity.householdId
          )
        }
      }
    )
  }

  for (const event of parseAudioEvents(body)) {
    dispatchUserEvent(
      waitUntil,
      env,
      event.userId,
      "line_audio_event_failed",
      "LINE 語音訊息處理失敗",
      async (userId) => {
        const identity = await resolveIdentity(env, env.DB, "line", userId)
        if (!identity) return
        if (event.groupId) await bindLineGroupIfUnset(env.DB, event.groupId, identity.householdId)

        if (identity.role === "elder") {
          await handleMomMessage(
            env,
            env.DB,
            userId,
            {
              channel: "line",
              kind: "voice",
              voiceRefId: event.messageId,
              durationMs: event.durationMs ?? 0,
              lineReplyToken: event.replyToken,
              lineReplyTargetId: event.groupId ?? event.roomId ?? userId
            },
            identity.householdId,
            true
          )
        } else if (!event.groupId && !event.roomId) {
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
      }
    )
  }

  for (const event of parseOtherEvents(body)) {
    dispatchUserEvent(
      waitUntil,
      env,
      event.userId,
      "line_other_event_failed",
      "LINE 貼圖／照片訊息處理失敗",
      async (userId) => {
        const identity = await resolveIdentity(env, env.DB, "line", userId)
        if (!identity) return
        if (event.groupId) await bindLineGroupIfUnset(env.DB, event.groupId, identity.householdId)

        if (identity.role === "elder") {
          await handleMomMessage(
            env,
            env.DB,
            userId,
            {
              channel: "line",
              kind: "other",
              lineReplyToken: event.replyToken,
              lineReplyTargetId: event.groupId ?? event.roomId ?? userId
            },
            identity.householdId,
            true
          )
          return
        }

        // 群組與多人聊天室內家人貼圖／照片屬於日常交流，絕不插話；僅 1 對 1 私聊才承接管理員新增老照片懷舊題。
        if (event.groupId || event.roomId) return
        const isAuthorized = Boolean(identity.canAdmin || isAdmin(env, "line", userId))

        if (event.messageType === "image" && event.messageId) {
          await handleAdminPhotoUpload(env, env.DB, {
            householdId: identity.householdId,
            senderId: userId,
            messageId: event.messageId,
            replyToken: event.replyToken,
            isAuthorized
          })
          return
        }

        if (isAuthorized) {
          await handleAdminNonImageWhileDrafting(
            env,
            env.DB,
            identity.householdId,
            userId,
            event.replyToken
          )
        }
      }
    )
  }

  return c.text("ok", 200)
})
