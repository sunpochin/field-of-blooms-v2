// 檔案用途：測試管理員白名單指令（狀態、設定開關、避開主題、暫停／恢復、綁定群組與週摘要匯出）。
// 所在層：test/domain；以 FakeD1 驗證指令權限、多租戶隔離與資料庫狀態變更。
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
    expect(reply).toContain("設定")
    expect(reply).toContain("避開主題")
    expect(reply).toContain("新增避開")
    expect(reply).toContain("移除避開")
  })

  it("設定 displays current household flags, schedule metadata, and avoid topics", async () => {
    await repo.setHouseholdSettings(asD1(fake), 1, {
      caregiverName: "阿芳",
      avoidTopics: ["股市"]
    })
    const reply = await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "設定")
    expect(reply).toContain("第 1 戶")
    expect(reply).toContain("出題狀態：運行中")
    expect(reply).toContain("Duolingo：開啟")
    expect(reply).toContain("經文：古蘭經、聖經、經典")
    expect(reply).toContain("吃飯關心：開啟")
    expect(reply).toContain("散步關心：開啟")
    expect(reply).toContain("晚間來電：開啟（每日 20:10）")
    expect(reply).toContain("據點提醒：開啟（週三、週四）")
    expect(reply).toContain("看護設定：開啟（阿芳）")
    expect(reply).toContain("避開主題：股市（共 1/20 項）")
  })

  it("toggles feature flags and wisdom traditions without wiping existing fields", async () => {
    await repo.setHouseholdSettings(asD1(fake), 1, {
      caregiverName: "阿芳",
      avoidTopics: ["醫院檢查"]
    })

    expect(await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "關閉 Duolingo")).toBe(
      "已關閉「Duolingo」"
    )
    expect(await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "關閉 看護設定")).toBe(
      "已關閉「看護設定」"
    )
    expect(await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "關閉 晚間來電")).toBe(
      "已關閉「晚間來電」"
    )
    expect((await repo.getHouseholdSettings(asD1(fake), 1)).enableDailyVoiceCall).toBe(false)
    expect(await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "開啟 晚間來電")).toBe(
      "已開啟「晚間來電」"
    )
    expect((await repo.getHouseholdSettings(asD1(fake), 1)).enableDailyVoiceCall).toBe(true)
    expect(
      await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "關閉 佛經")
    ).toContain("目前經文：古蘭經、聖經")
    expect(
      await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "關閉 古蘭經")
    ).toContain("目前經文：聖經")
    // 經文仍保留子集（聖經）時，執行「開啟 經文」不應把已關閉的宗教強制重開。
    expect(
      await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "開啟 經文")
    ).toContain("目前包含：聖經")
    expect(
      await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "關閉 經文")
    ).toContain("已清空所有經文類別")
    expect(
      await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "開啟 經文")
    ).toContain("古蘭經、聖經、經典")

    // 未知對象不可被攔截，須交回一般對話流程。
    expect(
      await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "關閉 電視")
    ).toBeNull()

    const hh1 = await repo.getHouseholdSettings(asD1(fake), 1)
    expect(hh1.enableDuolingo).toBe(false)
    expect(hh1.hasCaregiver).toBe(false)
    expect(hh1.caregiverName).toBe("阿芳")
    expect(hh1.avoidTopics).toEqual(["醫院檢查"])
  })

  it("handles 日間關心 and 據點提醒 toggles safely for secondary households", async () => {
    fake.addHousehold({ id: 2 })
    const hh2Opts = { householdId: 2, canAdmin: true }

    const gatheringReply = await handleAdminCommand(
      baseEnv,
      asD1(fake),
      "line",
      "HH2_ADMIN",
      "開啟 據點提醒",
      hh2Opts
    )
    expect(gatheringReply).toContain("尚未設定聚會星期")

    await handleAdminCommand(baseEnv, asD1(fake), "line", "HH2_ADMIN", "關閉 日間關心", hh2Opts)
    let hh2 = await repo.getHouseholdSettings(asD1(fake), 2)
    expect(hh2.enableDuolingo).toBe(false)
    expect(hh2.enableMealCheckIn).toBe(false)
    expect(hh2.enableWalkCheckIn).toBe(false)
    expect(hh2.enabledWisdomTraditions).toEqual([])

    const reopenReply = await handleAdminCommand(
      baseEnv,
      asD1(fake),
      "line",
      "HH2_ADMIN",
      "開啟 日間關心",
      hh2Opts
    )
    expect(reopenReply).toContain("吃飯關心")
    hh2 = await repo.getHouseholdSettings(asD1(fake), 2)
    expect(hh2.enableMealCheckIn).toBe(true)
    // 第 2 戶重開日間關心時維持保守預設，不得意外打開 Duolingo 或特定宗教經文。
    expect(hh2.enableDuolingo).toBe(false)
    expect(hh2.enableWalkCheckIn).toBe(false)
    expect(hh2.enabledWisdomTraditions).toEqual([])
  })

  it("manages avoid topics with validation and keeps households strictly isolated", async () => {
    fake.addHousehold({ id: 2 })
    const hh2Opts = { householdId: 2, canAdmin: true }

    expect(
      await handleAdminCommand(baseEnv, asD1(fake), "line", "HH2_ADMIN", "避開主題", hh2Opts)
    ).toContain("目前沒有設定避開主題")
    expect(
      await handleAdminCommand(baseEnv, asD1(fake), "line", "HH2_ADMIN", "新增避開", hh2Opts)
    ).toContain("例如：新增避開 股票")
    expect(
      await handleAdminCommand(
        baseEnv,
        asD1(fake),
        "line",
        "HH2_ADMIN",
        `新增避開 ${"長".repeat(25)}`,
        hh2Opts
      )
    ).toContain("24 字以內")
    expect(
      await handleAdminCommand(baseEnv, asD1(fake), "line", "HH2_ADMIN", "新增避開 股票", hh2Opts)
    ).toContain("已新增避開主題：「股票」")
    expect(
      await handleAdminCommand(baseEnv, asD1(fake), "line", "HH2_ADMIN", "新增避開 股票", hh2Opts)
    ).toContain("已在避開主題清單中")
    expect(
      await handleAdminCommand(baseEnv, asD1(fake), "line", "HH2_ADMIN", "避開主題", hh2Opts)
    ).toContain("- 股票")

    // 第 1 戶不得看到第 2 戶新增的避開主題，亦不得影響第 1 戶功能開關。
    const hh1Settings = await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "設定")
    expect(hh1Settings).toContain("避開主題：無")

    expect(
      await handleAdminCommand(baseEnv, asD1(fake), "line", "HH2_ADMIN", "移除避開", hh2Opts)
    ).toContain("例如：移除避開 股票")
    expect(
      await handleAdminCommand(baseEnv, asD1(fake), "line", "HH2_ADMIN", "移除避開 房價", hh2Opts)
    ).toContain("沒有「房價」")
    expect(
      await handleAdminCommand(baseEnv, asD1(fake), "line", "HH2_ADMIN", "移除避開 股票", hh2Opts)
    ).toContain("已移除避開主題：「股票」")
    expect((await repo.getHouseholdSettings(asD1(fake), 2)).avoidTopics).toEqual([])
  })

  it("blocks non-admin callers from reading or mutating settings and avoid topics", async () => {
    for (const cmd of ["設定", "關閉 Duolingo", "避開主題", "新增避開 股市", "移除避開 股市"]) {
      expect(await handleAdminCommand(baseEnv, asD1(fake), "line", "RANDOM", cmd)).toBeNull()
    }
  })

  it("redacts avoidTopics in 設定 and requires 1-on-1 DM for avoid-topic commands in group chats", async () => {
    await repo.setHouseholdSettings(asD1(fake), 1, {
      avoidTopics: ["股市", "醫院"]
    })
    for (const sharedOpts of [
      { householdId: 1, canAdmin: true, lineGroupId: "GROUP_1" },
      { householdId: 1, canAdmin: true, lineRoomId: "ROOM_1" }
    ]) {
      const sharedSettings = await handleAdminCommand(
        baseEnv,
        asD1(fake),
        "line",
        "SON_LINE",
        "設定",
        sharedOpts
      )
      expect(sharedSettings).toContain("已設定 2 項")
      expect(sharedSettings).toContain("請私訊小花田")
      expect(sharedSettings).not.toContain("股市")
      expect(sharedSettings).not.toContain("醫院")

      for (const cmd of ["避開主題", "新增避開 房價", "移除避開 股市"]) {
        const reply = await handleAdminCommand(
          baseEnv,
          asD1(fake),
          "line",
          "SON_LINE",
          cmd,
          sharedOpts
        )
        expect(reply).toContain("1 對 1 私訊")
        expect(reply).not.toContain("股市")
        expect(reply).not.toContain("房價")
      }
    }
    expect((await repo.getHouseholdSettings(asD1(fake), 1)).avoidTopics).toEqual(["股市", "醫院"])
  })

  it("preserves both concurrent wisdom tradition removals via CAS retry", async () => {
    let injectedConflict = false
    const contendedDb = {
      prepare(sql: string) {
        const stmt = fake.prepare(sql)
        return {
          bind(...params: unknown[]) {
            stmt.bind(...params)
            return this
          },
          first: () => stmt.first(),
          all: () => stmt.all(),
          async run() {
            if (!injectedConflict && sql.startsWith("UPDATE households SET settings_json")) {
              injectedConflict = true
              await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "關閉 聖經")
            }
            return stmt.run()
          }
        }
      }
    } as unknown as D1Database

    const reply = await handleAdminCommand(baseEnv, contendedDb, "line", "SON_LINE", "關閉 古蘭經")
    expect(injectedConflict).toBe(true)
    expect(reply).toContain("目前經文：經典")
    expect((await repo.getHouseholdSettings(asD1(fake), 1)).enabledWisdomTraditions).toEqual([
      "sutra"
    ])
  })

  it("立即出題 pushes the question silently (empty reply, no bureaucratic ack)", async () => {
    fake.addPrompt({ text_zh: "今天的題目" })
    vi.setSystemTime(new Date("2026-07-06T02:00:00Z"))

    const reply = await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "立即出題")

    expect(reply).toBe("")
    expect(fake.sessions).toHaveLength(1)
    vi.useRealTimers()
  })

  it("打電話 triggers VOICE_CALL_ROOM ring and reports tablet/Android delivery status", async () => {
    const unconfigured = await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "打電話")
    expect(unconfigured).toContain("尚未啟用")

    const ringFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ delivered: 1, callId: "c1" }), { status: 200 })
      )
    const envWithDo = {
      ...baseEnv,
      VOICE_CALL_TOKEN: "tablet-secret",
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
    expect(deliveredReply).toContain("已響鈴呼叫客廳平板（1 台）")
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
    expect(offlineReply).toContain("目前沒有在線待機的客廳平板或已註冊的 Android 手機")
    expect(offlineReply).not.toContain("tablet-secret")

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

  it("新增照片 / 取消照片 stage in DM and redirect to DM when called inside a group or room", async () => {
    for (const sharedOpts of [{ lineGroupId: "G1" }, { lineRoomId: "ROOM_1" }]) {
      const sharedReply = await handleAdminCommand(
        baseEnv,
        asD1(fake),
        "line",
        "SON_LINE",
        "新增照片 這是外婆嗎？",
        sharedOpts
      )
      expect(sharedReply).toContain("1 對 1 私聊")
      expect(fake.config.has("photo_draft:1:SON_LINE")).toBe(false)
    }

    const dmReply = await handleAdminCommand(
      baseEnv,
      asD1(fake),
      "line",
      "SON_LINE",
      "新增照片 這是外婆嗎？｜那天去哪裡？"
    )
    expect(dmReply).toContain("10 分鐘內")
    expect(fake.config.has("photo_draft:1:SON_LINE")).toBe(true)

    const cancelReply = await handleAdminCommand(
      baseEnv,
      asD1(fake),
      "line",
      "SON_LINE",
      "取消照片"
    )
    expect(cancelReply).toContain("已取消")
    expect(fake.config.has("photo_draft:1:SON_LINE")).toBe(false)

    const helpReply = await handleAdminCommand(baseEnv, asD1(fake), "line", "SON_LINE", "指令")
    expect(helpReply).toContain("新增照片")
    expect(helpReply).toContain("個人記憶")
  })

  it("個人記憶 / 清除記憶 enforce 1-on-1 DM privacy, per-subject & per-household isolation, and avoidTopics filtering", async () => {
    const db = asD1(fake)
    fake.addHousehold({ id: 2 })

    await repo.savePersonalMemories(db, 1, "elder", [
      {
        topic: "陽台九層塔",
        summary: "週末想摘來煎蛋",
        updatedAt: "2027-01-01T10:00:00.000Z"
      },
      {
        topic: "股票投資",
        summary: "之前聊過股票",
        updatedAt: "2027-01-01T09:00:00.000Z"
      }
    ])
    await repo.savePersonalMemories(db, 1, "tester-1", [
      {
        topic: "週末爬象山",
        summary: "下山買無糖豆漿",
        updatedAt: "2027-01-01T11:00:00.000Z"
      }
    ])
    await repo.savePersonalMemories(db, 2, "elder", [
      {
        topic: "第2戶蘭花",
        summary: "陽台蝴蝶蘭開花了",
        updatedAt: "2027-01-01T12:00:00.000Z"
      }
    ])
    await repo.addHouseholdAvoidTopic(db, 1, "股票")

    // 群組與多人聊天室一律攔截，不洩漏任何個人記憶文字。
    for (const sharedOpts of [{ lineGroupId: "G1" }, { lineRoomId: "R1" }]) {
      const groupReply = await handleAdminCommand(
        baseEnv,
        db,
        "line",
        "SON_LINE",
        "個人記憶",
        sharedOpts
      )
      expect(groupReply).toContain("1 對 1 私訊")
      expect(groupReply).not.toContain("陽台九層塔")
    }

    // 一般包含「個人記憶」字首的日常句子不可被誤攔截為指令。
    expect(await handleAdminCommand(baseEnv, db, "line", "SON_LINE", "個人記憶力很好")).toBeNull()

    // 1 對 1 私聊預設查看 elder，自動過濾避開主題「股票」，並提示同戶其他記憶對象 tester-1（不洩漏第 2 戶）。
    const elderReply = await handleAdminCommand(baseEnv, db, "line", "SON_LINE", "個人記憶")
    expect(elderReply).toContain("【陽台九層塔】週末想摘來煎蛋")
    expect(elderReply).not.toContain("股票")
    expect(elderReply).not.toContain("第2戶蘭花")
    expect(elderReply).toContain("tester-1")

    const testerReply = await handleAdminCommand(
      baseEnv,
      db,
      "line",
      "SON_LINE",
      "個人記憶 tester-1"
    )
    expect(testerReply).toContain("【週末爬象山】下山買無糖豆漿")
    expect(testerReply).not.toContain("陽台九層塔")

    const invalidReply = await handleAdminCommand(
      baseEnv,
      db,
      "line",
      "SON_LINE",
      "個人記憶 elder:2"
    )
    expect(invalidReply).toContain("格式不正確")

    // 清除 tester-1 不影響同戶 elder 或第 2 戶。
    const clearTester = await handleAdminCommand(
      baseEnv,
      db,
      "line",
      "SON_LINE",
      "清除記憶 tester-1"
    )
    expect(clearTester).toContain("已清除「tester-1」")
    expect(await repo.getPersonalMemories(db, 1, "tester-1")).toEqual([])
    expect(await repo.getPersonalMemories(db, 1, "elder")).toHaveLength(2)
    expect(await repo.getPersonalMemories(db, 2, "elder")).toHaveLength(1)
  })

  it("通話回饋 allows caregiver/admin in DM, refuses unauthorized callers and shared chats without returning null, and appends stats to 最近7天/最近30天", async () => {
    const db = asD1(fake)
    vi.setSystemTime(new Date("2026-07-06T02:00:00Z")) // 台北 2026-07-06
    try {
      // 未授權對象（長輩、一般家人、未知者）與共享群組皆不可回 null，防止文字流入長輩對話或家人信箱。
      for (const opts of [
        { role: "elder" as const, canAdmin: false },
        { role: "family" as const, canAdmin: false },
        { role: undefined, canAdmin: false }
      ]) {
        const refused = await handleAdminCommand(
          baseEnv,
          db,
          "line",
          "OTHER_USER",
          "通話回饋 👍 聊得自然",
          opts
        )
        expect(refused).not.toBeNull()
        expect(refused).toContain("照護者")
      }
      for (const sharedOpts of [
        { role: "caregiver" as const, canAdmin: false, lineGroupId: "G1" },
        { role: "caregiver" as const, canAdmin: true, lineRoomId: "R1" }
      ]) {
        const sharedReply = await handleAdminCommand(
          baseEnv,
          db,
          "line",
          "CAREGIVER_1",
          "通話回饋 查詢",
          sharedOpts
        )
        expect(sharedReply).not.toBeNull()
        expect(sharedReply).toContain("1 對 1 私訊")
      }

      // 非 admin 的照護者可以在私訊記錄回饋並查詢。
      const nonAdminCaregiver = { householdId: 1, role: "caregiver" as const, canAdmin: false }
      const recordReply = await handleAdminCommand(
        baseEnv,
        db,
        "line",
        "CAREGIVER_1",
        "通話回饋 👍 聊得自然",
        nonAdminCaregiver
      )
      expect(recordReply).toContain("👍 聊得自然")

      const recordTagReply = await handleAdminCommand(
        baseEnv,
        db,
        "line",
        "SON_LINE",
        "通話回饋 interrupting"
      )
      expect(recordTagReply).toContain("⚡ 太快搶話")

      const invalidReply = await handleAdminCommand(
        baseEnv,
        db,
        "line",
        "CAREGIVER_1",
        "通話回饋 隨便",
        nonAdminCaregiver
      )
      expect(invalidReply).toContain("請選擇以下通話回饋標籤")

      // 查詢最近7天與最近30天回饋統計。
      const query7 = await handleAdminCommand(
        baseEnv,
        db,
        "line",
        "CAREGIVER_1",
        "通話回饋 查詢",
        nonAdminCaregiver
      )
      expect(query7).toContain("共 2 筆")
      expect(query7).toContain("👍 聊得自然 1")
      expect(query7).toContain("⚡ 太快搶話 1")

      // 跨 7 天外但 30 天內的資料只會出現在最近30天。
      await repo.recordVoiceCallFeedback(db, 1, "2026-06-20", "bedtime_push")
      const stats7 = await handleAdminCommand(baseEnv, db, "line", "SON_LINE", "最近7天")
      expect(stats7).toContain("通話回饋（共 2 筆）")
      expect(stats7).toContain("😴 催睡收尾 0")

      const stats30 = await handleAdminCommand(baseEnv, db, "line", "SON_LINE", "最近30天")
      expect(stats30).toContain("通話回饋（共 3 筆）")
      expect(stats30).toContain("😴 催睡收尾 1")

      const helpReply = await handleAdminCommand(baseEnv, db, "line", "SON_LINE", "指令")
      expect(helpReply).toContain("通話回饋")
    } finally {
      vi.useRealTimers()
    }
  })

  it("supports booking, auto-rolling to tomorrow, validation, status display, and cancelling one-time voice calls", async () => {
    const db = asD1(fake)
    // 固定在台北時間 2027-01-05 14:05
    vi.setSystemTime(new Date("2027-01-05T06:05:00Z"))
    try {
      // 省略日期且今天 14:00 已過，自動順延到明天；支援 HH 簡寫。
      const rolled = await handleAdminCommand(baseEnv, db, "line", "SON_LINE", "預約打電話 14 問候")
      expect(rolled).toContain("2027-01-06 14:00")
      expect(rolled).toContain("已自動預約明天")
      expect(rolled).toContain("備註主題：問候")

      // 狀態會顯示目前待撥打的預約來電。
      const statusWithBooking = await handleAdminCommand(baseEnv, db, "line", "SON_LINE", "狀態")
      expect(statusWithBooking).toContain("預約來電：2027-01-06 14:00（備註：問候）")

      // 顯式日期 + 全形冒號 + 備註別名「預約來電」。
      const explicitReply = await handleAdminCommand(
        baseEnv,
        db,
        "line",
        "SON_LINE",
        "預約來電 2027-01-08 09：30 早安聊天"
      )
      expect(explicitReply).toContain("2027-01-08 09:30")
      expect(explicitReply).toContain("備註主題：早安聊天")

      // 非 10 分鐘步進、過去時間、無效日曆日期皆回傳清楚提示且不覆寫原本預約。
      const badStep = await handleAdminCommand(baseEnv, db, "line", "SON_LINE", "預約打電話 15:25")
      expect(badStep).toContain("10 的倍數")
      const pastExplicit = await handleAdminCommand(
        baseEnv,
        db,
        "line",
        "SON_LINE",
        "預約打電話 2027-01-05 14:00"
      )
      expect(pastExplicit).toContain("已經過去")
      const badCalendar = await handleAdminCommand(
        baseEnv,
        db,
        "line",
        "SON_LINE",
        "預約打電話 2027-02-30 09:00"
      )
      expect(badCalendar).toContain("有效的日曆日期")
      expect((await repo.getOneTimeVoiceCallSchedule(db, 1))?.slotKey).toBe("2027-01-08T09:30")

      // 取消預約來電（支援別名）。
      const cancelReply = await handleAdminCommand(baseEnv, db, "line", "SON_LINE", "取消預約來電")
      expect(cancelReply).toContain("已取消預約語音來電")
      expect(cancelReply).toContain("2027-01-08 09:30")
      expect(await repo.getOneTimeVoiceCallSchedule(db, 1)).toBeNull()

      const cancelAgain = await handleAdminCommand(
        baseEnv,
        db,
        "line",
        "SON_LINE",
        "取消預約打電話"
      )
      expect(cancelAgain).toContain("目前沒有待撥打")

      // HELP_TEXT 包含新指令。
      const helpReply = await handleAdminCommand(baseEnv, db, "line", "SON_LINE", "指令")
      expect(helpReply).toContain("預約打電話")
      expect(helpReply).toContain("取消預約打電話")
    } finally {
      vi.useRealTimers()
    }
  })
})
