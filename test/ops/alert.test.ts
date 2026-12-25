// 檔案用途：驗證系統告警會送到照護者可共同查看的 LINE 目標。
// 所在層：test/ops；覆蓋告警成功與失敗時仍能繼續的行為。
// 主要關聯：src/ops/alert.ts、src/line/client.ts 與照護者目標解析。

import { describe, expect, it, vi, beforeEach } from "vitest"
import type { Env } from "../../src/config/env"

vi.mock("../../src/line/client", () => ({ pushText: vi.fn().mockResolvedValue(true) }))

const { sendOpsAlert } = await import("../../src/ops/alert")
const lineClient = await import("../../src/line/client")

const baseEnv: Env = {
  DB: undefined as unknown as D1Database,
  VOICE_BUCKET: undefined as unknown as R2Bucket,
  LINE_CHANNEL_SECRET: "secret",
  LINE_CHANNEL_ACCESS_TOKEN: "line-token",
  TELEGRAM_BOT_TOKEN: "tg-token",
  TELEGRAM_WEBHOOK_SECRET: "tg-secret",
  MOM_LINE_USER_ID: "MOM_LINE",
  LINE_GROUP_ID: "LINE_GROUP",
  MOM_TELEGRAM_CHAT_ID: "MOM_TG",
  SON_LINE_USER_ID: "SON_LINE",
  SON_TELEGRAM_CHAT_ID: "SON_TG"
}

describe("sendOpsAlert — 告警優先私訊照護者", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("sends the alert privately to the son instead of the household group", async () => {
    await sendOpsAlert("題庫是空的", baseEnv)

    expect(lineClient.pushText).toHaveBeenCalledWith(
      "SON_LINE",
      expect.stringContaining("⚠️ 小花田告警\n題庫是空的"),
      "line-token"
    )
  })

  it("falls back to LINE_GROUP when SON_LINE_USER_ID is empty", async () => {
    await sendOpsAlert("題庫是空的", { ...baseEnv, SON_LINE_USER_ID: "" })

    expect(lineClient.pushText).toHaveBeenCalledWith(
      "LINE_GROUP",
      expect.stringContaining("題庫是空的"),
      "line-token"
    )
  })

  it("logs and keeps going when LINE send throws", async () => {
    vi.mocked(lineClient.pushText).mockRejectedValueOnce(new Error("line down"))
    await sendOpsAlert("出題失敗", baseEnv)

    expect(lineClient.pushText).toHaveBeenCalledOnce()
  })

  it("skips delivery when the LINE group and son target are not configured", async () => {
    const envWithoutLine = { ...baseEnv, LINE_GROUP_ID: "", SON_LINE_USER_ID: "" }

    await sendOpsAlert("出題失敗", envWithoutLine)

    expect(lineClient.pushText).not.toHaveBeenCalled()
  })

  it("falls back to env son target and still delivers alert when D1 throws", async () => {
    const brokenDb = {
      prepare: () => {
        throw new Error("D1 unavailable")
      }
    } as unknown as D1Database

    await sendOpsAlert("D1 故障告警", { ...baseEnv, DB: brokenDb })

    expect(lineClient.pushText).toHaveBeenCalledWith(
      "SON_LINE",
      expect.stringContaining("D1 故障告警"),
      "line-token"
    )
  })
})
