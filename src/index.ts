// 檔案用途：Hono 應用程式總入口；掛載 HTTP 路由、處理 Cron 排程分發與 Queue consumer 訊息派送。
// 所在層：src/ 應用程式入口層。
// 主要關聯：src/routes/webhookLine.ts、src/routes/health.ts、src/scheduled/ 與 Cloudflare Worker bindings。

import { Hono } from "hono"
import type { Env, HouseholdTaskAction, TaskQueueMessage } from "./config/env"
import { webhookLineRoute } from "./routes/webhookLine"
import { healthRoute } from "./routes/health"
import { voiceCallRoute } from "./routes/voiceCall"
import { securityHeadersMiddleware } from "./routes/securityHeaders"
export { VoiceCallRoom } from "./voice/voiceCallRoom"
import { sendWeeklyDigest } from "./scheduled/weeklyDigest"
import { sendReheGatheringReminder } from "./scheduled/reheGathering"
import { hasEnabledDaytimeCheckIn, sendDaytimeCheckIn } from "./scheduled/daytimeCheckIn"
import { sendDailyVoiceCall, sendOneTimeVoiceCall } from "./scheduled/dailyVoiceCall"
import {
  currentHourTaipei,
  currentMinuteTaipei,
  currentWeekdayTaipei,
  todayDateStr
} from "./domain/time"
import {
  listActiveHouseholdSettings,
  listDueOneTimeVoiceCalls,
  purgeOldChatTurns,
  DEFAULT_HOUSEHOLD_ID,
  type ActiveHouseholdSettings
} from "./db/repo"
import { safeLog } from "./privacy/logGuard"
import { sendOpsAlert } from "./ops/alert"

const app = new Hono<{ Bindings: Env }>()
// 在掛載路由前套用全站安全回應標頭，確保 2xx／4xx／5xx 一律帶防嗅探與防點擊劫持保護。
app.use("*", securityHeadersMiddleware)
app.route("/", webhookLineRoute)
app.route("/", healthRoute)
app.route("/", voiceCallRoute)

const WEEKLY_DIGEST_HOUR = 20
const WEEKLY_DIGEST_WEEKDAY = 0 // Sunday
const CHAT_TURN_PURGE_HOUR = 3
const CHAT_TURN_PURGE_MINUTE = 10
const QUEUE_MAX_ATTEMPTS = 3
const MORNING_REMINDER_HOUR = 8
const MORNING_REMINDER_MINUTE = 30
// 長輩固定 20:00 量完血壓，20:10 避開吃飯、洗澡與週日 20:00 週摘要窗口，每天固定來電關心。
const DAILY_VOICE_CALL_HOUR = 20
const DAILY_VOICE_CALL_MINUTE = 10

const enqueueTasks = async (env: Env, messages: TaskQueueMessage[]): Promise<void> => {
  if (messages.length === 0) return
  if (!env.TASK_QUEUE) {
    // Queue 是 fan-out 的執行邊界；缺 binding 時不能退回同步跑，否則多戶會擠在同一個 cron。
    throw new Error("TASK_QUEUE binding is required for scheduled fan-out")
  }
  // 以 sendBatch 每批上限 100 筆分片送出，避開 Workers 單次執行 50 個併發 subrequests 上限。
  for (let i = 0; i < messages.length; i += 100) {
    await env.TASK_QUEUE.sendBatch(messages.slice(i, i + 100).map((msg) => ({ body: msg })))
  }
}

const enqueueHouseholdTasks = async (
  env: Env,
  action: HouseholdTaskAction,
  householdIds: number[],
  slotKey?: string,
  hour?: number
): Promise<void> => {
  if (householdIds.length === 0) return
  await enqueueTasks(
    env,
    householdIds.map((householdId) => ({
      action,
      householdId,
      ...(hour !== undefined ? { hour } : {}),
      ...(slotKey ? { slotKey } : {})
    }))
  )
  safeLog({ type: `${action}_enqueued`, detail: String(householdIds.length) })
}

// Cron 只負責依 event.scheduledTime 換算台北時間與 enqueue；真正外部呼叫交由 Queue fan-out。
export const runScheduled = async (env: Env, scheduledDate: Date = new Date()): Promise<void> => {
  const hour = currentHourTaipei(scheduledDate)
  const minute = currentMinuteTaipei(scheduledDate)
  const slotKey = `${todayDateStr(scheduledDate)}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`

  let cachedActiveHouseholds: ActiveHouseholdSettings[] | null = null
  const loadActiveHouseholds = async (): Promise<ActiveHouseholdSettings[]> => {
    if (!cachedActiveHouseholds) {
      cachedActiveHouseholds = await listActiveHouseholdSettings(env.DB)
    }
    return cachedActiveHouseholds
  }

  // 記錄本輪已派送一次性預約來電的家庭，避免 20:10 同戶重複派送每日固定來電而互相覆寫 pendingRing。
  const oneTimeVoiceCallHouseholdIds = new Set<number>()
  // 在任何既有 early return 之前先檢查到期的一次性預約來電，避免被非整點／晨間／晚間來電分支吃掉。
  if (minute % 10 === 0) {
    const dueCalls = await listDueOneTimeVoiceCalls(env.DB, slotKey)
    if (dueCalls.length > 0) {
      const activeIds = new Set((await loadActiveHouseholds()).map((h) => h.householdId))
      const runnableCalls = dueCalls.filter((call) => activeIds.has(call.householdId))
      for (const call of runnableCalls) {
        oneTimeVoiceCallHouseholdIds.add(call.householdId)
      }
      await enqueueTasks(
        env,
        runnableCalls.map((call) => ({
          action: "sendOneTimeVoiceCall",
          householdId: call.householdId,
          slotKey: call.slotKey
        }))
      )
      if (runnableCalls.length > 0) {
        safeLog({ type: "sendOneTimeVoiceCall_enqueued", detail: String(runnableCalls.length) })
      }
    }
  }

  if (hour === CHAT_TURN_PURGE_HOUR && minute === CHAT_TURN_PURGE_MINUTE) {
    await enqueueTasks(env, [{ action: "purgeOldChatTurns" }])
    return
  }

  const weekday = currentWeekdayTaipei(scheduledDate)
  const isMorningSlot = hour === MORNING_REMINDER_HOUR && minute === MORNING_REMINDER_MINUTE
  const isDailyVoiceCallSlot = hour === DAILY_VOICE_CALL_HOUR && minute === DAILY_VOICE_CALL_MINUTE
  if (!isMorningSlot && !isDailyVoiceCallSlot && minute !== 0) return

  // 一次批次載入所有未暫停家庭與設定，避免同一輪 cron 重複查 D1。
  const activeHouseholds = await loadActiveHouseholds()

  if (isDailyVoiceCallSlot) {
    const callIds = activeHouseholds
      .filter(
        ({ householdId, settings }) =>
          settings.enableDailyVoiceCall && !oneTimeVoiceCallHouseholdIds.has(householdId)
      )
      .map((h) => h.householdId)
    await enqueueHouseholdTasks(env, "sendDailyVoiceCall", callIds, slotKey)
    return
  }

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
    await enqueueHouseholdTasks(env, "sendDaytimeCheckIn", morningDaytimeIds, slotKey, hour)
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
    await enqueueHouseholdTasks(env, "sendDaytimeCheckIn", daytimeIds, slotKey, hour)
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
        } else if (message.body.action === "sendDailyVoiceCall") {
          await sendDailyVoiceCall(env, env.DB, message.body.householdId, message.body.slotKey)
        } else if (message.body.action === "sendOneTimeVoiceCall") {
          await sendOneTimeVoiceCall(env, env.DB, message.body.householdId, message.body.slotKey)
        } else if (message.body.action === "purgeOldChatTurns") {
          await purgeOldChatTurns(env.DB)
        } else {
          // 舊版本遺留或無法辨識的佇列任務直接記錄並 ack，避免無限重試與告警。
          safeLog({ type: "queue_unknown_action", detail: String(message.body.action) })
        }
        message.ack()
      } catch {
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
        safeLog({ type: "scheduled_dispatch_failed" })
        await sendOpsAlert("小花田排程總入口執行失敗，請檢查 Worker logs", env)
      })
    )
  }
}
