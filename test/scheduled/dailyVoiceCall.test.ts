// 檔案用途：測試每日台北時間 20:10 固定晚間來電排程（去重、opt-in 隔離、天氣容錯與失敗告警）。
// 所在層：test/scheduled；以 FakeD1 與 mock Durable Object 驗證邊界條件。
// 主要關聯：src/scheduled/dailyVoiceCall.ts、src/db/repo.ts 與 src/voice/voiceCallRoom.ts。

import { describe, expect, it, vi, beforeEach } from "vitest"
import { FakeD1 } from "../testUtils/fakeD1"
import * as repo from "../../src/db/repo"
import type { Env } from "../../src/config/env"

const mockWeatherContext = {
  solarTerm: {
    name: "冬至",
    season: "冬",
    isExactDay: true,
    daysSince: 0,
    daysUntilNext: 14,
    nextName: "小寒",
    label: "今天正好是冬至",
    vibe: "冬至是一年裡夜最長的日子，屋裡亮著燈、暖暖的特別安心"
  },
  weather: null,
  promptContext: "節氣與季節：今天正好是冬至（冬季）。",
  openerPrefix: "今天正好是冬至，屋裡亮著燈、暖暖的特別安心。"
}

vi.mock("../../src/domain/weatherContext", () => ({
  buildSeasonalOpenerContext: vi.fn().mockResolvedValue(mockWeatherContext)
}))
vi.mock("../../src/ops/alert", () => ({
  sendOpsAlert: vi.fn().mockResolvedValue(undefined)
}))

const { sendDailyVoiceCall } = await import("../../src/scheduled/dailyVoiceCall")
const weatherContext = await import("../../src/domain/weatherContext")
const opsAlert = await import("../../src/ops/alert")

const asD1 = (fake: FakeD1) => fake as unknown as D1Database

const makeEnvWithDo = (ringFetch: ReturnType<typeof vi.fn>): Env =>
  ({
    VOICE_CALL_ROOM: {
      idFromName: vi.fn((n: string) => n as unknown as DurableObjectId),
      get: vi.fn(() => ({ fetch: ringFetch }))
    } as unknown as DurableObjectNamespace
  }) as unknown as Env

describe("sendDailyVoiceCall", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("rings household 1 at 20:10 with seasonal context and deduplicates by slotKey", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    const ringFetch = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ delivered: 1, callId: "c1" }), { status: 200 })
      )
    const env = makeEnvWithDo(ringFetch)

    await sendDailyVoiceCall(env, asD1(fake), 1, "2026-12-30T20:10")
    await sendDailyVoiceCall(env, asD1(fake), 1, "2026-12-30T20:10")

    expect(ringFetch).toHaveBeenCalledOnce()
    const body = String(ringFetch.mock.calls[0]![1]?.body)
    expect(body).toContain("每日 20:10 晚間聊天來電")
    expect(body).toContain("剛量完血壓")
    expect(body).toContain("不要主動提去睡覺或早點休息")
    expect(body).not.toContain("晚安")
    expect(body).not.toContain("昨晚睡得好不好")
    expect(body).toContain("冬至")
    expect(body).toContain("不可用來催促或提醒做事")
    expect(opsAlert.sendOpsAlert).not.toHaveBeenCalled()
  })

  it("skips paused households, household 2+ without opt-in, and missing VOICE_CALL_ROOM", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 1, paused: 1 })
    fake.addHousehold({ id: 2 })
    const ringFetch = vi.fn()
    const env = makeEnvWithDo(ringFetch)

    await sendDailyVoiceCall(env, asD1(fake), 1, "2026-12-30T20:10")
    await sendDailyVoiceCall(env, asD1(fake), 2, "2026-12-30T20:10")
    await sendDailyVoiceCall({} as Env, asD1(fake), 1, "2026-12-30T20:10")

    expect(ringFetch).not.toHaveBeenCalled()
    expect(await repo.getLastSentSlot(asD1(fake), "daily_voice_call", 2)).toBeNull()
  })

  it("still rings when weather lookup throws", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    vi.mocked(weatherContext.buildSeasonalOpenerContext).mockRejectedValueOnce(new Error("boom"))
    const ringFetch = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ delivered: 1, callId: "c2" }), { status: 200 })
      )
    const env = makeEnvWithDo(ringFetch)

    await expect(
      sendDailyVoiceCall(env, asD1(fake), 1, "2026-12-30T20:10")
    ).resolves.toBeUndefined()
    expect(ringFetch).toHaveBeenCalledOnce()
    expect(opsAlert.sendOpsAlert).not.toHaveBeenCalled()
  })

  it("alerts ops without throwing when ring fails or delivers to zero devices", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    const ringFetch = vi
      .fn()
      .mockRejectedValueOnce(new Error("DO unreachable"))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ delivered: 0, callId: "c-miss" }), { status: 200 })
      )
    const env = makeEnvWithDo(ringFetch)

    await expect(
      sendDailyVoiceCall(env, asD1(fake), 1, "2026-12-30T20:10")
    ).resolves.toBeUndefined()
    expect(opsAlert.sendOpsAlert).toHaveBeenCalledWith(
      expect.stringContaining("每日 20:10 關心來電響鈴觸發失敗"),
      env,
      1
    )

    await expect(
      sendDailyVoiceCall(env, asD1(fake), 1, "2026-12-31T20:10")
    ).resolves.toBeUndefined()
    expect(opsAlert.sendOpsAlert).toHaveBeenCalledWith(
      expect.stringContaining("每日 20:10 關心來電響鈴未送達"),
      env,
      1
    )
  })
})
