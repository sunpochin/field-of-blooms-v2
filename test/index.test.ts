// 檔案用途：驗證 Worker 入口排程調度（runScheduled）與 Queue consumer 任務分發邏輯。
// 所在層：test/ 整合測試層。
// 主要關聯：src/index.ts、src/scheduled 各任務模組與 FakeD1。

import { describe, expect, it, vi, beforeEach } from "vitest"
import { FakeD1 } from "./testUtils/fakeD1"
import * as repo from "../src/db/repo"
import type { Env, TaskQueueMessage } from "../src/config/env"

vi.mock("../src/scheduled/weeklyDigest", () => ({
  sendWeeklyDigest: vi.fn().mockResolvedValue(undefined)
}))
vi.mock("../src/scheduled/reheGathering", () => ({
  sendReheGatheringReminder: vi.fn().mockResolvedValue(undefined)
}))
vi.mock("../src/scheduled/daytimeCheckIn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/scheduled/daytimeCheckIn")>()
  return {
    ...actual,
    sendDaytimeCheckIn: vi.fn().mockResolvedValue(undefined)
  }
})
vi.mock("../src/scheduled/dailyVoiceCall", () => ({
  sendDailyVoiceCall: vi.fn().mockResolvedValue(undefined),
  sendOneTimeVoiceCall: vi.fn().mockResolvedValue(undefined)
}))
vi.mock("../src/ops/alert", () => ({ sendOpsAlert: vi.fn().mockResolvedValue(undefined) }))

const workerModule = await import("../src/index")
const { runScheduled } = workerModule
const digestModule = await import("../src/scheduled/weeklyDigest")
const reheGatheringModule = await import("../src/scheduled/reheGathering")
const daytimeCheckInModule = await import("../src/scheduled/daytimeCheckIn")
const dailyVoiceCallModule = await import("../src/scheduled/dailyVoiceCall")
const opsAlert = await import("../src/ops/alert")

const asD1 = (fake: FakeD1) => fake as unknown as D1Database
const fakeQueue = () => ({
  sent: [] as unknown[],
  async send(message: unknown) {
    this.sent.push(message)
  },
  async sendBatch(messages: Array<{ body: unknown }>) {
    for (const msg of messages) {
      this.sent.push(msg.body)
    }
  }
})

describe("runScheduled — 每 10 分鐘一次的 dispatcher 只負責 Queue fan-out", () => {
  let fake: FakeD1
  let env: Env
  let queue: ReturnType<typeof fakeQueue>

  beforeEach(() => {
    fake = new FakeD1()
    queue = fakeQueue()
    env = { DB: asD1(fake), TASK_QUEUE: queue } as unknown as Env
    vi.clearAllMocks()
  })

  it("enqueues chat turn purge only at Taipei 03:10, not at other hours", async () => {
    fake.addHousehold({ id: 1 })
    vi.setSystemTime(new Date("2026-07-05T19:10:00Z")) // 台北 03:10
    await runScheduled(env)
    expect(queue.sent).toEqual([{ action: "purgeOldChatTurns" }])

    queue.sent.length = 0
    vi.setSystemTime(new Date("2026-07-06T02:10:00Z")) // 台北 10:10 不應重複清理
    await runScheduled(env)
    expect(queue.sent).toEqual([])
  })

  it("enqueues Rehe gathering reminder at 08:30 on Wed/Thu and daytime check-in on other mornings", async () => {
    fake.addHousehold({ id: 1 })
    vi.setSystemTime(new Date("2026-07-08T00:30:00Z")) // 台北 週三 08:30
    await runScheduled(env)
    expect(queue.sent).toEqual([
      { action: "sendReheGatheringReminder", householdId: 1, slotKey: "2026-07-08T08:30" }
    ])

    queue.sent.length = 0
    vi.setSystemTime(new Date("2026-07-09T00:30:00Z")) // 台北 週四 08:30
    await runScheduled(env)
    expect(queue.sent).toEqual([
      { action: "sendReheGatheringReminder", householdId: 1, slotKey: "2026-07-09T08:30" }
    ])

    queue.sent.length = 0
    vi.setSystemTime(new Date("2026-07-06T00:30:00Z")) // 台北 週一 08:30
    await runScheduled(env)
    expect(queue.sent).toEqual([
      { action: "sendDaytimeCheckIn", householdId: 1, hour: 8, slotKey: "2026-07-06T08:30" }
    ])
  })

  it("enqueues daytime check-in at 13:00 and 16:00, and stays quiet at 10:00, 19:00, and 22:00", async () => {
    fake.addHousehold({ id: 1 })
    vi.setSystemTime(new Date("2026-07-06T02:00:00Z")) // 台北 10:00（已移至 8:30）
    await runScheduled(env)
    expect(queue.sent).toEqual([])

    queue.sent.length = 0
    vi.setSystemTime(new Date("2026-07-06T05:00:00Z")) // 台北 13:00
    await runScheduled(env)
    expect(queue.sent).toEqual([
      { action: "sendDaytimeCheckIn", householdId: 1, hour: 13, slotKey: "2026-07-06T13:00" }
    ])

    queue.sent.length = 0
    vi.setSystemTime(new Date("2026-07-06T08:00:00Z")) // 台北 16:00
    await runScheduled(env)
    expect(queue.sent).toEqual([
      { action: "sendDaytimeCheckIn", householdId: 1, hour: 16, slotKey: "2026-07-06T16:00" }
    ])

    queue.sent.length = 0
    vi.setSystemTime(new Date("2026-07-06T11:00:00Z")) // 台北 19:00（預設家庭已移除，避免撞到 20:00 量血壓與 20:10 來電）
    await runScheduled(env)
    expect(queue.sent).toEqual([])

    queue.sent.length = 0
    vi.setSystemTime(new Date("2026-07-06T14:00:00Z")) // 台北 22:00，夜間不推送
    await runScheduled(env)
    expect(queue.sent).toEqual([])
  })

  it("enqueues daily voice call only at Taipei 20:10 for opted-in active households", async () => {
    fake.addHousehold({ id: 1 }) // 預設 enableDailyVoiceCall = true
    fake.addHousehold({ id: 2 }) // 第 2 戶預設 enableDailyVoiceCall = false
    fake.addHousehold({
      id: 3,
      settings_json: JSON.stringify({ enableDailyVoiceCall: true })
    })
    fake.addHousehold({
      id: 4,
      paused: 1,
      settings_json: JSON.stringify({ enableDailyVoiceCall: true })
    })

    vi.setSystemTime(new Date("2026-07-06T12:10:00Z")) // 台北 20:10
    await runScheduled(env)
    expect(queue.sent).toEqual([
      { action: "sendDailyVoiceCall", householdId: 1, slotKey: "2026-07-06T20:10" },
      { action: "sendDailyVoiceCall", householdId: 3, slotKey: "2026-07-06T20:10" }
    ])

    // 週日 20:00 只派送週摘要，不重複混入 20:10 來電
    queue.sent.length = 0
    vi.setSystemTime(new Date("2026-07-05T12:00:00Z")) // 台北 週日 20:00
    await runScheduled(env)
    expect(
      queue.sent.every((msg) => (msg as { action: string }).action === "sendWeeklyDigest")
    ).toBe(true)
  })

  it("fans out morning gathering and daytime check-ins across households using per-household settings", async () => {
    fake.addHousehold({ id: 1 }) // 預設：週三/週四 8:30 聚會；8/13/16 白天關心；20:10 晚間來電
    fake.addHousehold({
      id: 2,
      settings_json: JSON.stringify({
        enableGatheringReminder: false,
        daytimeCheckInHours: [8, 19],
        enableMealCheckIn: true
      })
    })
    fake.addHousehold({
      id: 3,
      settings_json: JSON.stringify({
        enableGatheringReminder: true,
        gatheringWeekdays: [2],
        enableDuolingo: false,
        enableMealCheckIn: false,
        enabledWisdomTraditions: [],
        daytimeCheckInHours: [13]
      })
    })
    fake.addHousehold({ id: 4, paused: 1 })

    // 週三 08:30：第 1 戶走聚會提醒、第 2 戶走晨間關心、第 3 戶沒有啟用晨間關心也不在週二聚會、第 4 戶暫停
    vi.setSystemTime(new Date("2026-07-08T00:30:00Z"))
    await runScheduled(env)
    expect(queue.sent).toEqual([
      { action: "sendReheGatheringReminder", householdId: 1, slotKey: "2026-07-08T08:30" },
      { action: "sendDaytimeCheckIn", householdId: 2, hour: 8, slotKey: "2026-07-08T08:30" }
    ])

    // 週二 08:30：第 3 戶走聚會提醒、第 1 與第 2 戶走晨間關心
    queue.sent.length = 0
    vi.setSystemTime(new Date("2026-07-07T00:30:00Z"))
    await runScheduled(env)
    expect(queue.sent).toEqual([
      { action: "sendReheGatheringReminder", householdId: 3, slotKey: "2026-07-07T08:30" },
      { action: "sendDaytimeCheckIn", householdId: 1, hour: 8, slotKey: "2026-07-07T08:30" },
      { action: "sendDaytimeCheckIn", householdId: 2, hour: 8, slotKey: "2026-07-07T08:30" }
    ])

    // 週二 13:00：只有第 1 戶有有效日間關心（第 3 戶雖排 13:00 但所有日間關心項目皆停用）
    queue.sent.length = 0
    vi.setSystemTime(new Date("2026-07-07T05:00:00Z"))
    await runScheduled(env)
    expect(queue.sent).toEqual([
      { action: "sendDaytimeCheckIn", householdId: 1, hour: 13, slotKey: "2026-07-07T13:00" }
    ])
  })

  it("enqueues the weekly digest only on Sunday 20:00", async () => {
    fake.addHousehold({ id: 1 })
    fake.addHousehold({ id: 2, paused: 1 })
    fake.addHousehold({ id: 3 })
    vi.setSystemTime(new Date("2026-07-05T12:00:00Z")) // 2026-07-05 is a Sunday, 台北 20:00
    await runScheduled(env)
    expect(queue.sent).toEqual([
      { action: "sendWeeklyDigest", householdId: 1, slotKey: "2026-07-05T20:00" },
      { action: "sendWeeklyDigest", householdId: 3, slotKey: "2026-07-05T20:00" }
    ])
    expect(digestModule.sendWeeklyDigest).not.toHaveBeenCalled()
  })

  it("does nothing on an off-the-grid tick", async () => {
    vi.setSystemTime(new Date("2026-07-06T05:30:00Z")) // 台北 13:30
    await runScheduled(env)
    expect(queue.sent).toEqual([])
    expect(digestModule.sendWeeklyDigest).not.toHaveBeenCalled()
    expect(reheGatheringModule.sendReheGatheringReminder).not.toHaveBeenCalled()
    expect(daytimeCheckInModule.sendDaytimeCheckIn).not.toHaveBeenCalled()
  })

  it("enqueues due one-time voice calls on 10-minute ticks without disrupting daily or morning slots", async () => {
    fake.addHousehold({ id: 1 })
    fake.addHousehold({ id: 2 })
    fake.addHousehold({ id: 3, paused: 1 })
    const db = asD1(fake)

    // 非整點 13:30 到期仍要派送，且跳過暫停中的第 3 戶。
    await repo.setOneTimeVoiceCallSchedule(db, 1, {
      slotKey: "2026-07-06T13:30",
      reason: "午後問候"
    })
    await repo.setOneTimeVoiceCallSchedule(db, 2, {
      slotKey: "2026-07-06T13:20",
      reason: "補撥"
    })
    await repo.setOneTimeVoiceCallSchedule(db, 3, {
      slotKey: "2026-07-06T13:30",
      reason: "暫停戶"
    })

    vi.setSystemTime(new Date("2026-07-06T05:30:00Z")) // 台北 13:30
    await runScheduled(env)
    expect(queue.sent).toEqual([
      { action: "sendOneTimeVoiceCall", householdId: 2, slotKey: "2026-07-06T13:20" },
      { action: "sendOneTimeVoiceCall", householdId: 1, slotKey: "2026-07-06T13:30" }
    ])

    // 與 20:10 每日固定來電同一 tick 時，兩者都必須照常派送，互不干擾。
    queue.sent.length = 0
    await repo.setOneTimeVoiceCallSchedule(db, 2, {
      slotKey: "2026-07-06T20:10",
      reason: "臨時加撥"
    })
    await repo.clearOneTimeVoiceCallSchedule(db, 1)
    vi.setSystemTime(new Date("2026-07-06T12:10:00Z")) // 台北 20:10
    await runScheduled(env)
    expect(queue.sent).toEqual([
      { action: "sendOneTimeVoiceCall", householdId: 2, slotKey: "2026-07-06T20:10" },
      { action: "sendDailyVoiceCall", householdId: 1, slotKey: "2026-07-06T20:10" }
    ])
  })

  it("prefers one-time booking over daily voice call for the same household at 20:10", async () => {
    fake.addHousehold({ id: 1 }) // enableDailyVoiceCall = true
    fake.addHousehold({
      id: 4,
      settings_json: JSON.stringify({ enableDailyVoiceCall: true })
    })
    const db = asD1(fake)
    await repo.setOneTimeVoiceCallSchedule(db, 1, {
      slotKey: "2026-07-06T20:10",
      reason: "專屬主題來電"
    })

    vi.setSystemTime(new Date("2026-07-06T12:10:00Z")) // 台北 20:10
    await runScheduled(env)
    expect(queue.sent).toEqual([
      { action: "sendOneTimeVoiceCall", householdId: 1, slotKey: "2026-07-06T20:10" },
      { action: "sendDailyVoiceCall", householdId: 4, slotKey: "2026-07-06T20:10" }
    ])
  })
})

describe("queue consumer", () => {
  it("dispatches Rehe gathering reminder and daytime check-in messages", async () => {
    const messages = [
      {
        body: { action: "sendReheGatheringReminder", householdId: 7, slotKey: "2026-07-08T08:30" },
        ack: vi.fn(),
        retry: vi.fn()
      },
      {
        body: {
          action: "sendDaytimeCheckIn",
          householdId: 7,
          hour: 13,
          slotKey: "2026-07-08T13:00"
        },
        ack: vi.fn(),
        retry: vi.fn()
      },
      {
        body: {
          action: "sendDailyVoiceCall",
          householdId: 1,
          slotKey: "2026-07-08T20:10"
        },
        ack: vi.fn(),
        retry: vi.fn()
      },
      {
        body: {
          action: "sendOneTimeVoiceCall",
          householdId: 2,
          slotKey: "2026-07-08T14:30"
        },
        ack: vi.fn(),
        retry: vi.fn()
      }
    ]
    await workerModule.default.queue(
      { messages } as unknown as MessageBatch<TaskQueueMessage>,
      { DB: {} as D1Database } as Env
    )
    expect(reheGatheringModule.sendReheGatheringReminder).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      7,
      undefined,
      "2026-07-08T08:30"
    )
    expect(daytimeCheckInModule.sendDaytimeCheckIn).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      7,
      13,
      "2026-07-08T13:00"
    )
    expect(dailyVoiceCallModule.sendDailyVoiceCall).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      1,
      "2026-07-08T20:10"
    )
    expect(dailyVoiceCallModule.sendOneTimeVoiceCall).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      2,
      "2026-07-08T14:30"
    )
    expect(messages.every((m) => m.ack.mock.calls.length === 1)).toBe(true)
  })

  it("isolates failing queue messages, calls retry, and alerts ops on final attempt", async () => {
    vi.mocked(daytimeCheckInModule.sendDaytimeCheckIn).mockRejectedValueOnce(
      new Error("push failed")
    )
    const failing = {
      body: { action: "sendDaytimeCheckIn", householdId: 7, hour: 13, slotKey: "2026-07-08T13:00" },
      attempts: 3,
      ack: vi.fn(),
      retry: vi.fn()
    }
    const healthy = {
      body: { action: "purgeOldChatTurns" },
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn()
    }

    await workerModule.default.queue(
      { messages: [failing, healthy] } as unknown as MessageBatch<TaskQueueMessage>,
      { DB: asD1(new FakeD1()) } as Env
    )

    expect(failing.ack).not.toHaveBeenCalled()
    expect(failing.retry).toHaveBeenCalledOnce()
    expect(healthy.ack).toHaveBeenCalledOnce()
    expect(opsAlert.sendOpsAlert).toHaveBeenCalledWith(
      expect.stringContaining("排程任務重試後仍失敗"),
      expect.anything(),
      7
    )
  })

  it("acknowledges unrecognized legacy queue actions without retrying or failing the batch", async () => {
    vi.clearAllMocks()
    const legacy = {
      body: { action: "sendDuolingoCheckIn", householdId: 7 },
      ack: vi.fn(),
      retry: vi.fn()
    }
    await workerModule.default.queue(
      { messages: [legacy] } as unknown as MessageBatch<TaskQueueMessage>,
      { DB: {} as D1Database } as Env
    )
    expect(legacy.ack).toHaveBeenCalledOnce()
    expect(legacy.retry).not.toHaveBeenCalled()
    expect(opsAlert.sendOpsAlert).not.toHaveBeenCalled()
  })

  it("dispatches all scheduled fan-out actions", async () => {
    const messages = [
      { body: { action: "sendWeeklyDigest", householdId: 3 }, ack: vi.fn() },
      { body: { action: "purgeOldChatTurns" }, ack: vi.fn() }
    ]

    const fake = new FakeD1()
    await workerModule.default.queue(
      { messages } as unknown as MessageBatch<TaskQueueMessage>,
      { DB: asD1(fake) } as Env
    )

    expect(digestModule.sendWeeklyDigest).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      3,
      undefined
    )
    expect(messages.every((message) => message.ack.mock.calls.length === 1)).toBe(true)
  })
})

describe("scheduled handler fail-loudly fallback", () => {
  it("uses event.scheduledTime so a 1-minute cron delay still dispatches the exact slot", async () => {
    vi.setSystemTime(new Date("2026-07-08T00:31:15Z")) // 台北 週三 08:31（晚了 75 秒）
    const fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    const queue = fakeQueue()
    const tasks: Promise<unknown>[] = []
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => {
        tasks.push(promise)
      },
      passThroughOnException: () => undefined
    } as unknown as ExecutionContext

    await workerModule.default.scheduled(
      { scheduledTime: Date.parse("2026-07-08T00:30:00Z") } as ScheduledEvent,
      { DB: asD1(fake), TASK_QUEUE: queue } as unknown as Env,
      ctx
    )
    await Promise.all(tasks)

    expect(queue.sent).toEqual([
      { action: "sendReheGatheringReminder", householdId: 1, slotKey: "2026-07-08T08:30" }
    ])
  })

  it("alerts ops when the top-level scheduled dispatcher throws", async () => {
    vi.setSystemTime(new Date("2026-07-06T05:00:00Z")) // 台北 13:00，落在白天排程時段。
    const tasks: Promise<unknown>[] = []
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => {
        tasks.push(promise)
      },
      passThroughOnException: () => undefined
    } as unknown as ExecutionContext
    const brokenDb = {
      prepare: () => {
        throw new Error("D1 unavailable")
      }
    } as unknown as D1Database

    await workerModule.default.scheduled({} as ScheduledEvent, { DB: brokenDb } as Env, ctx)
    await Promise.all(tasks)

    expect(opsAlert.sendOpsAlert).toHaveBeenCalledWith(
      expect.stringContaining("排程總入口執行失敗"),
      expect.objectContaining({ DB: brokenDb })
    )
  })
})
