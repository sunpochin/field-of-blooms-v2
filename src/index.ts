// 檔案用途：Hono 應用程式總入口；掛載 HTTP 路由、處理 Cron 排程分發與 Queue consumer 訊息派送。
// 所在層：src/ 應用程式入口層。
// 主要關聯：各 routes (webhookLine, webhookTelegram 等)、src/scheduled 與 Cloudflare Worker runtime bindings。

import { Hono } from "hono"
import type { Env, TaskQueueMessage } from "./config/env"
import { webhookLineRoute } from "./routes/webhookLine"
import { webhookTelegramRoute } from "./routes/webhookTelegram"
import { healthRoute } from "./routes/health"
import { speakerTurnRoute } from "./routes/speakerTurn"
import { sendWeeklyDigest } from "./scheduled/weeklyDigest"
import { sendBibleWisdom } from "./scheduled/bibleWisdom"
import { sendQuranWisdom } from "./scheduled/quranWisdom"
import { sendDuolingoCheckIn } from "./scheduled/duolingoCheckIn"
import { sendReheGatheringReminder } from "./scheduled/reheGathering"
import { hasEnabledDaytimeCheckIn, sendDaytimeCheckIn } from "./scheduled/daytimeCheckIn"
import {
  currentHourTaipei,
  currentMinuteTaipei,
  currentWeekdayTaipei,
  todayDateStr
} from "./domain/time"
import {
  listActiveHouseholdSettings,
  purgeOldChatTurns,
  DEFAULT_HOUSEHOLD_ID,
  type ActiveHouseholdSettings
} from "./db/repo"
import { safeLog } from "./privacy/logGuard"
import { sendOpsAlert } from "./ops/alert"

const app = new Hono<{ Bindings: Env }>()
app.route("/", webhookLineRoute)
app.route("/", webhookTelegramRoute)
app.route("/", healthRoute)
app.route("/", speakerTurnRoute)

const WEEKLY_DIGEST_HOUR = 20
const WEEKLY_DIGEST_WEEKDAY = 0 // Sunday
// 每天台北時間凌晨 03:10 清理一次過期對話即可，避免原本「每小時 :10 分都清理」造成不必要的 D1 掃描與與其他整點衝突。
const CHAT_TURN_PURGE_HOUR = 3
const CHAT_TURN_PURGE_MINUTE = 10
const QUEUE_MAX_ATTEMPTS = 3
// 早上 8:30 為固定晨間窗口（符合條件的家庭送聚會提醒，其餘且啟用 8 時段的家庭送白天關心）。
const MORNING_REMINDER_HOUR = 8
const MORNING_REMINDER_MINUTE = 30

const enqueueTasks = async (env: Env, messages: TaskQueueMessage[]): Promise<void> => {
  if (messages.length === 0) return
  if (!env.TASK_QUEUE) {
    // Queue 是 fan-out 的執行邊界；缺 binding 時不能退回同步跑，否則多戶會擠在同一個 cron。
    throw new Error("TASK_QUEUE binding is required for scheduled fan-out")
  }
  // 為了避免家庭數量過多時，同時發送 send 請求會觸發 Cloudflare Workers 單次併發最多 50 個子請求 (concurrent subrequests) 的限制，
  // 這裡使用 Cloudflare Queues 支援的 sendBatch 大量發送 API，並以官方單次最高限制 100 條為一組分片發送，既安全又節省操作成本。
  for (let i = 0; i < messages.length; i += 100) {
    const chunk = messages.slice(i, i + 100)
    await env.TASK_QUEUE.sendBatch(chunk.map((msg) => ({ body: msg })))
  }
}

const enqueueHouseholdTasks = async (
  env: Env,
  action: TaskQueueMessage["action"],
  householdIds: number[],
  slotKey?: string
): Promise<void> => {
  if (action === "purgeOldChatTurns") return
  await enqueueTasks(
    env,
    householdIds.map((householdId) => ({ action, householdId, ...(slotKey ? { slotKey } : {}) }))
  )
  if (householdIds.length > 0) {
    safeLog({ type: `${action}_enqueued`, detail: String(householdIds.length) })
  }
}

// Cron 只負責判斷時間與 enqueue；真正出題/摘要/提醒由 Queue consumer fan-out，避免單一 cron 卡住多戶。
// 必須以 event.scheduledTime 換算台北時間，避免 Cloudflare 尖峰延遲超過 60 秒時漏掉整點／8:30 提醒。
export const runScheduled = async (env: Env, scheduledDate: Date = new Date()): Promise<void> => {
  const hour = currentHourTaipei(scheduledDate)
  const minute = currentMinuteTaipei(scheduledDate)
  const slotKey = `${todayDateStr(scheduledDate)}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`

  if (hour === CHAT_TURN_PURGE_HOUR && minute === CHAT_TURN_PURGE_MINUTE) {
    // 清理排進 Queue，讓 cron 本身不執行可能變慢的 D1 寫入。
    await enqueueTasks(env, [{ action: "purgeOldChatTurns" }])
    return
  }

  const weekday = currentWeekdayTaipei(scheduledDate)
  const isMorningSlot = hour === MORNING_REMINDER_HOUR && minute === MORNING_REMINDER_MINUTE
  const isWholeHour = minute === 0

  if (!isMorningSlot && !isWholeHour) return

  // 一次批次載入所有未暫停家庭與設定，避免同一輪 cron 重複查 D1。
  const activeHouseholds: ActiveHouseholdSettings[] = await listActiveHouseholdSettings(env.DB)

  if (isMorningSlot) {
    const gatheringIds: number[] = []
    const morningDaytimeIds: number[] = []

    for (const { householdId, settings } of activeHouseholds) {
      if (settings.enableGatheringReminder && settings.gatheringWeekdays.includes(weekday)) {
        gatheringIds.push(householdId)
      } else if (
        settings.daytimeCheckInHours.includes(MORNING_REMINDER_HOUR) &&
        hasEnabledDaytimeCheckIn(settings)
      ) {
        morningDaytimeIds.push(householdId)
      }
    }

    await enqueueHouseholdTasks(env, "sendReheGatheringReminder", gatheringIds, slotKey)
    await enqueueTasks(
      env,
      morningDaytimeIds.map((householdId) => ({
        action: "sendDaytimeCheckIn",
        householdId,
        hour,
        slotKey
      }))
    )
    if (morningDaytimeIds.length > 0) {
      safeLog({ type: "sendDaytimeCheckIn_enqueued", detail: String(morningDaytimeIds.length) })
    }
    return
  }

  if (hour === WEEKLY_DIGEST_HOUR && weekday === WEEKLY_DIGEST_WEEKDAY) {
    await enqueueHouseholdTasks(
      env,
      "sendWeeklyDigest",
      activeHouseholds.map((h) => h.householdId),
      slotKey
    )
  }

  // 8 點固定在 08:30 窗口派送（聚會或晨間關心），08:00 整點不重複派送。
  if (hour !== MORNING_REMINDER_HOUR) {
    const daytimeIds = activeHouseholds
      .filter(
        ({ settings }) =>
          settings.daytimeCheckInHours.includes(hour) && hasEnabledDaytimeCheckIn(settings)
      )
      .map((h) => h.householdId)

    await enqueueTasks(
      env,
      daytimeIds.map((householdId) => ({
        action: "sendDaytimeCheckIn",
        householdId,
        hour,
        slotKey
      }))
    )
    if (daytimeIds.length > 0) {
      safeLog({ type: "sendDaytimeCheckIn_enqueued", detail: String(daytimeIds.length) })
    }
  }
}

export default {
  fetch: app.fetch,
  queue: async (batch: MessageBatch<TaskQueueMessage>, env: Env): Promise<void> => {
    for (const message of batch.messages) {
      try {
        if (message.body.action === "sendWeeklyDigest") {
          await sendWeeklyDigest(env, env.DB, message.body.householdId, message.body.slotKey)
        } else if (message.body.action === "sendReheGatheringReminder") {
          await sendReheGatheringReminder(
            env,
            env.DB,
            message.body.householdId,
            undefined,
            message.body.slotKey
          )
        } else if (message.body.action === "sendDaytimeCheckIn") {
          await sendDaytimeCheckIn(
            env,
            env.DB,
            message.body.householdId,
            message.body.hour,
            message.body.slotKey
          )
        } else if (message.body.action === "sendDuolingoCheckIn") {
          // 保留歷史隊列訊息相容性，若有未處理完的 Duolingo 任務仍可安全消費
          await sendDuolingoCheckIn(env, env.DB, message.body.householdId)
        } else if (message.body.action === "sendQuranWisdom") {
          // 保留歷史隊列訊息相容性，若有未處理完的古蘭經任務仍可安全消費
          await sendQuranWisdom(env, env.DB, message.body.householdId)
        } else if (message.body.action === "sendBibleWisdom") {
          // 保留歷史隊列訊息相容性，若有未處理完的聖經任務仍可安全消費
          await sendBibleWisdom(env, env.DB, message.body.householdId)
        } else {
          // 清理不是家庭任務；放進同一條 Queue，可確保 cron 本身仍維持很薄。
          await purgeOldChatTurns(env.DB)
        }
        message.ack()
      } catch {
        // 單筆失敗只 retry 該筆訊息，不影響同批其他正常家庭訊息；達重試上限時主動告警。
        const attempts = message.attempts ?? 1
        safeLog({ type: "queue_message_failed", detail: message.body.action, status: attempts })
        message.retry?.()
        if (attempts >= QUEUE_MAX_ATTEMPTS) {
          const householdId =
            "householdId" in message.body ? message.body.householdId : DEFAULT_HOUSEHOLD_ID
          await sendOpsAlert(
            `排程任務重試後仍失敗（${message.body.action}），請檢查 LINE 額度或 Worker logs`,
            env,
            householdId
          )
        }
      }
    }
  },
  scheduled: async (event: ScheduledEvent, env: Env, ctx: ExecutionContext) => {
    const scheduledDate =
      typeof event.scheduledTime === "number" && event.scheduledTime > 0
        ? new Date(event.scheduledTime)
        : new Date()
    ctx.waitUntil(
      runScheduled(env, scheduledDate).catch(async () => {
        // 最外層排程失敗代表 digest/Duolingo 關心都可能沒跑，必須主動告警。
        safeLog({ type: "scheduled_dispatch_failed" })
        await sendOpsAlert("小花田排程總入口執行失敗，請檢查 Worker logs", env)
      })
    )
  }
}
