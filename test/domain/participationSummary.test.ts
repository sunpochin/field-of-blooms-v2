// 檔案用途：測試參與統計與語音電話摘要的純格式化函式。
// 所在層：test/domain；驗證時長換算、0 秒邊界、未接次數與無認知推論之隱私說明。
// 主要關聯：src/domain/participationSummary.ts。

import { describe, expect, it } from "vitest"
import {
  formatDurationZh,
  formatParticipationStatsLine,
  formatVoiceCallSummary,
  formatWeeklyDigestMarkdown,
  formatWeeklyDigestMessage
} from "../../src/domain/participationSummary"

describe("participationSummary", () => {
  it("formats Chinese durations cleanly including zero and exact minutes", () => {
    expect(formatDurationZh(0)).toBe("0 秒")
    expect(formatDurationZh(45)).toBe("45 秒")
    expect(formatDurationZh(120)).toBe("2 分")
    expect(formatDurationZh(125)).toBe("2 分 5 秒")
  })

  it("formats voice call summary across all combinations without leaking transcripts", () => {
    const base = { answeredDays: 2, declinedDays: 1, totalDays: 3, avgVoiceDurationSec: 0 }
    expect(formatVoiceCallSummary(base)).toBe("無通話紀錄")
    expect(
      formatVoiceCallSummary({
        ...base,
        voiceCallCount: 2,
        voiceCallMissedCount: 0,
        voiceCallTotalDurationSec: 185
      })
    ).toBe("接聽 2 通（共 3 分 5 秒）")
    expect(
      formatVoiceCallSummary({
        ...base,
        voiceCallCount: 0,
        voiceCallMissedCount: 1,
        voiceCallTotalDurationSec: 0
      })
    ).toBe("未接 1 通")
    expect(
      formatVoiceCallSummary({
        ...base,
        voiceCallCount: 1,
        voiceCallMissedCount: 2,
        voiceCallTotalDurationSec: 60
      })
    ).toBe("接聽 1 通（共 1 分），未接 2 通")
  })

  it("includes voice call participation in stats line, digest message, and markdown", () => {
    const stats = {
      answeredDays: 4,
      declinedDays: 1,
      totalDays: 5,
      avgVoiceDurationSec: 0,
      voiceCallCount: 3,
      voiceCallMissedCount: 1,
      voiceCallTotalDurationSec: 210
    }

    expect(formatParticipationStatsLine("最近7天", stats)).toBe(
      "最近7天：完成 4/5 天，婉拒 1 次，語音平均 0 秒，語音電話 接聽 3 通（共 3 分 30 秒），未接 1 通"
    )
    expect(formatWeeklyDigestMessage(stats)).toContain(
      "語音電話：接聽 3 通（共 3 分 30 秒），未接 1 通"
    )
    expect(formatWeeklyDigestMarkdown(stats, "2026-07-01", "2026-07-07")).toContain(
      "- 語音電話：接聽 3 通（共 3 分 30 秒），未接 1 通"
    )
  })
})
