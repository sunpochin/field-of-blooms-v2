// 檔案用途：測試管理員白名單指令（狀態、暫停／恢復、綁定群組與週摘要匯出）。
// 所在層：test/domain；以 FakeD1 驗證指令權限與資料庫狀態變更。
// 主要關聯：src/domain/adminCommands.ts 與 src/db/repo.ts。

import { describe, expect, it, vi, beforeEach } from "vitest"
import { FakeD1 } from "../testUtils/fakeD1"
import * as repo from "../../src/db/repo"
import type { Env } from "../../src/config/env"

vi.mock("../../src/line/client", () => ({
  pushText: vi.fn().mockResolvedValue(true),
  replyText: vi.fn().mockResolvedValue(true),
  pushAudio: vi.fn().mockResolvedValue(true),
  fetchAudioContent: vi.fn().mockResolvedValue(null)
}))

const { handleAdminCommand, isAdmin } = await import("../../src/domain/adminCommands")

const asD1 = (fake: FakeD1) => fake as unknown as D1Database

const baseEnv: Env = {
  DB: undefined as unknown as D1Database,
  VOICE_BUCKET: undefined as unknown as R2Bucket,
  LINE_CHANNEL_SECRET: "secret",
  LINE_CHANNEL_ACCESS_TOKEN: "line-token",
  MOM_LINE_USER_ID: "MOM_LINE",
  SON_LINE_USER_ID: "SON_LINE"
}

describe("isAdmin", () => {
  it("defaults the whitelist to SON_*_ID when ADMIN_*_IDS is unset", () => {
    expect(isAdmin(baseEnv, "line", "SON_LINE")).toBe(true)
    expect(isAdmin(baseEnv, "line", "SOMEONE_ELSE")).toBe(false)
  })

  it("uses ADMIN_LINE_USER_IDS when explicitly set", () => {
    const env = { ...baseEnv, ADMIN_LINE_USER_IDS: "A,B" }
    expect(isAdmin(env, "line", "A")).toBe(true)
    expect(isAdmin(env, "line", "SON_LINE")).toBe(false)
  })
})

describe("handleAdminCommand", () => {
  let fake: FakeD1

  beforeEach(() => {
    fake = new FakeD1()
    // 對齊正式環境 0007 migration 種子資料，確保預設家庭 id=1 存在於 households 表中。
    fake.addHousehold({ id: 1 })
    vi.clearAllMocks()
  })

  it("returns null for a non-admin sender (falls through to normal handling)", async () => {
    const result = await handleAdminCommand(baseEnv, asD1(fake), "line", "RANDOM", "狀態")
    expect(result).toBeNull()
  })

  it("狀態 reports no question yet when nothing was asked today", async () => {
    const result = await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "狀態")
    expect(result).toContain("尚未出題")
    expect(result).toContain("客廳平板：尚未啟用")
  })

  it("狀態 reports living room tablet online/offline status and Taipei heartbeat time", async () => {
    const lastHeartbeatAt = Date.parse("2026-07-06T02:15:00Z") // 台北 10:15
    const statusFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            standbyCount: 1,
            online: true,
            inCall: false,
            activeCallId: null,
            lastHeartbeatAt
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            standbyCount: 0,
            online: false,
            inCall: false,
            activeCallId: null,
            lastHeartbeatAt
          }),
          { status: 200 }
        )
      )
      .mockRejectedValueOnce(new Error("DO down"))

    const envWithDo = {
      ...baseEnv,
      VOICE_CALL_ROOM: {
        idFromName: vi.fn((n: string) => n as unknown as DurableObjectId),
        get: vi.fn(() => ({ fetch: statusFetch }))
      } as unknown as DurableObjectNamespace
    }

    const onlineReply = await handleAdminCommand(envWithDo, asD1(fake), "line", "SON_LINE", "狀態")
    expect(onlineReply).toContain("客廳平板：在線待機中 🟢（最後心跳：2026-07-06 10:15）")

    const offlineReply = await handleAdminCommand(envWithDo, asD1(fake), "line", "SON_LINE", "狀態")
    expect(offlineReply).toContain("客廳平板：已離線 🔴（最後心跳：2026-07-06 10:15）")

    const errReply = await handleAdminCommand(envWithDo, asD1(fake), "line", "SON_LINE", "狀態")
    expect(errReply).toContain("客廳平板：狀態查詢失敗 ⚠️")
  })

  it("暫停／恢復 round-trip through households", async () => {
    await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "暫停")
    expect(await repo.isPaused(asD1(fake))).toBe(true)

    await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "恢復")
    expect(await repo.isPaused(asD1(fake))).toBe(false)
  })

  it("出題時間 HH updates ask_hour when in range", async () => {
    const reply = await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "出題時間 11")
    expect(reply).toContain("11:00")
    // 0007 migration 已將 ask_hour 移入 households，改為驗證真實資料表欄位（舊 regex FakeD1 曾假造寫回 config）。
    expect(fake.households[0]?.ask_hour).toBe(11)
  })

  it("出題時間 HH treats an out-of-range hour as a non-command (falls through)", async () => {
    const reply = await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "出題時間 99")
    expect(reply).toBeNull()
  })

  it("提醒時間 HH no longer updates global config", async () => {
    const reply = await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "提醒時間 19")
    expect(reply).toBe("提醒時間已改為各家庭獨立設定，不支援全域設定指令。")
    expect(await repo.getConfig(asD1(fake), "remind_hour")).toBeNull()
  })

  it("跳過今天 marks today's session declined", async () => {
    const prompt = fake.addPrompt({ text_zh: "题目" })
    await repo.createSession(asD1(fake), "2026-07-06", prompt.id)
    vi.setSystemTime(new Date("2026-07-06T02:00:00Z")) // 台北 10:00

    const reply = await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "跳過今天")

    expect(reply).toContain("跳過")
    const session = await repo.getSessionByDate(asD1(fake), "2026-07-06")
    expect(session?.state).toBe("DECLINED")
    vi.useRealTimers()
  })

  it("最近7天 reports participation stats", async () => {
    const prompt = fake.addPrompt({ text_zh: "题目" })
    const sessionId = await repo.createSession(asD1(fake), "2026-07-06", prompt.id)
    await repo.recordAnswer(asD1(fake), sessionId, "line", "voice", 30)
    await repo.updateSessionState(asD1(fake), sessionId, "DONE")
    vi.setSystemTime(new Date("2026-07-06T02:00:00Z"))

    const reply = await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "最近7天")

    expect(reply).toContain("完成 1/1 天")
    vi.useRealTimers()
  })

  it("週摘要匯出 returns privacy-safe Markdown without conversation content", async () => {
    const prompt = fake.addPrompt({ text_zh: "题目" })
    const sessionId = await repo.createSession(asD1(fake), "2026-07-06", prompt.id)
    await repo.recordAnswer(asD1(fake), sessionId, "line", "voice", 30)
    await repo.updateSessionState(asD1(fake), sessionId, "DONE")
    vi.setSystemTime(new Date("2026-07-06T02:00:00Z"))

    const reply = await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "週摘要匯出")

    expect(reply).toContain("# 小花田週摘要")
    expect(reply).toContain("完成：1/1 天")
    expect(reply).toContain("不含聊天內容")
    expect(reply).not.toContain("题目")
    vi.useRealTimers()
  })

  it("unrecognized text falls through to normal message handling (returns null)", async () => {
    const reply = await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "亂打一通")
    expect(reply).toBeNull()
  })

  it("綁定此群組 binds line_group_id when called inside a LINE group and prompts otherwise", async () => {
    const dmReply = await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "綁定此群組")
    expect(dmReply).toContain("請在要綁定的 LINE 群組裡輸入")

    const groupReply = await handleAdminCommand(
      baseEnv,
      asD1(fake),
      "line",
      "SON_LINE",
      "綁定此群組",
      {
        lineGroupId: "NEW_GROUP"
      }
    )
    expect(groupReply).toContain("已將此群組設為")
    expect(await repo.getLineGroupId(asD1(fake))).toBe("NEW_GROUP")
  })

  it("指令 / help shows the command list", async () => {
    const reply = await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "指令")
    expect(reply).toContain("可用指令")
  })

  it("立即出題 pushes the question silently (empty reply, no bureaucratic ack)", async () => {
    fake.addPrompt({ text_zh: "今天的題目" })
    vi.setSystemTime(new Date("2026-07-06T02:00:00Z"))

    const reply = await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "立即出題")

    expect(reply).toBe("")
    expect(fake.sessions).toHaveLength(1)
    vi.useRealTimers()
  })

  it("打電話 triggers VOICE_CALL_ROOM ring and reports standby connection status", async () => {
    const unconfigured = await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "打電話")
    expect(unconfigured).toContain("尚未啟用")

    const ringFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ delivered: 1, callId: "c1" }), { status: 200 })
      )
    const envWithDo = {
      ...baseEnv,
      VOICE_CALL_ROOM: {
        idFromName: vi.fn((n: string) => n as unknown as DurableObjectId),
        get: vi.fn(() => ({ fetch: ringFetch }))
      } as unknown as DurableObjectNamespace
    }

    const deliveredReply = await handleAdminCommand(
      envWithDo,
      asD1(fake),
      "line",
      "SON_LINE",
      "打電話 關心膝蓋"
    )
    expect(deliveredReply).toContain("已響鈴呼叫客廳平板")
    expect(ringFetch).toHaveBeenCalledOnce()

    ringFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ delivered: 0, callId: "c2" }), { status: 200 })
    )
    const offlineReply = await handleAdminCommand(
      envWithDo,
      asD1(fake),
      "line",
      "SON_LINE",
      "打電話"
    )
    expect(offlineReply).toContain("目前沒有待機連線中的平板")

    const lineClient = await import("../../src/line/client")
    ringFetch.mockRejectedValueOnce(new Error("DO timeout"))
    const errReply = await handleAdminCommand(envWithDo, asD1(fake), "line", "SON_LINE", "打電話")
    expect(errReply).toContain("暫時性錯誤")
    expect(lineClient.pushText).toHaveBeenCalledWith(
      "SON_LINE",
      expect.stringContaining("小花田告警"),
      "line-token"
    )
  })
})
