// 檔案用途：驗證語音通話品質回饋的 4 個純標籤、LINE Quick Reply 按鈕規格、指令解析與統計格式化。
// 所在層：test/domain；純函式單元測試，不涉及外部 API 或 D1。
// 主要關聯：src/domain/voiceCallFeedback.ts 與 src/db/repo.ts。

import { describe, expect, it } from "vitest"
import { VOICE_CALL_FEEDBACK_TAGS } from "../../src/db/repo"
import {
  VOICE_CALL_FEEDBACK_LABELS,
  VOICE_CALL_FEEDBACK_QUICK_REPLIES,
  formatVoiceCallFeedbackInline,
  formatVoiceCallFeedbackSummary,
  isVoiceCallFeedbackCommand,
  parseVoiceCallFeedbackCommand
} from "../../src/domain/voiceCallFeedback"

describe("voiceCallFeedback", () => {
  it("exposes 4 pure-tag quick replies with labels within LINE 20-char limit", () => {
    expect(VOICE_CALL_FEEDBACK_QUICK_REPLIES).toHaveLength(4)
    for (const [index, item] of VOICE_CALL_FEEDBACK_QUICK_REPLIES.entries()) {
      const tag = VOICE_CALL_FEEDBACK_TAGS[index]!
      expect(item.type).toBe("action")
      expect(item.action.type).toBe("message")
      expect(item.action.label).toBe(VOICE_CALL_FEEDBACK_LABELS[tag])
      expect(item.action.label.length).toBeLessThanOrEqual(20)
      expect(parseVoiceCallFeedbackCommand(item.action.text)).toEqual({ action: "record", tag })
    }
  })

  it("parses tag names, labels, stats windows, invalid inputs, and ignores non-commands", () => {
    expect(isVoiceCallFeedbackCommand("通話回饋")).toBe(true)
    expect(isVoiceCallFeedbackCommand("通話回饋\n異常")).toBe(true)
    expect(isVoiceCallFeedbackCommand("通話回饋真不錯")).toBe(false)

    expect(parseVoiceCallFeedbackCommand("通話回饋")).toEqual({ action: "stats", days: 7 })
    expect(parseVoiceCallFeedbackCommand("通話回饋 查詢")).toEqual({ action: "stats", days: 7 })
    expect(parseVoiceCallFeedbackCommand("通話回饋 統計")).toEqual({ action: "stats", days: 7 })
    expect(parseVoiceCallFeedbackCommand("通話回饋 最近30天")).toEqual({
      action: "stats",
      days: 30
    })
    expect(parseVoiceCallFeedbackCommand("通話回饋 30天")).toEqual({ action: "stats", days: 30 })

    expect(parseVoiceCallFeedbackCommand("通話回饋 natural")).toEqual({
      action: "record",
      tag: "natural"
    })
    expect(parseVoiceCallFeedbackCommand("通話回饋 INTERRUPTING")).toEqual({
      action: "record",
      tag: "interrupting"
    })
    expect(parseVoiceCallFeedbackCommand("通話回饋 催睡收尾")).toEqual({
      action: "record",
      tag: "bedtime_push"
    })
    expect(parseVoiceCallFeedbackCommand("通話回饋 🔁 沒接話題")).toEqual({
      action: "record",
      tag: "missed_continuity"
    })

    expect(parseVoiceCallFeedbackCommand("通話回饋 看不懂")).toEqual({ action: "invalid" })
    expect(parseVoiceCallFeedbackCommand("隨便聊聊")).toBeNull()
  })

  it("formats pure-tag summary and omits inline line when there is no feedback yet", () => {
    const emptyStats = {
      natural: 0,
      interrupting: 0,
      bedtime_push: 0,
      missed_continuity: 0,
      total: 0,
      daysWithFeedback: 0
    }
    expect(formatVoiceCallFeedbackSummary("最近7天", emptyStats)).toBe("最近7天尚無通話回饋紀錄。")
    expect(formatVoiceCallFeedbackInline(emptyStats)).toBeNull()

    const populated = {
      natural: 3,
      interrupting: 1,
      bedtime_push: 0,
      missed_continuity: 2,
      total: 6,
      daysWithFeedback: 2
    }
    expect(formatVoiceCallFeedbackSummary("最近7天", populated)).toBe(
      "最近7天通話回饋（共 6 筆／2 天）：👍 聊得自然 3、⚡ 太快搶話 1、😴 催睡收尾 0、🔁 沒接話題 2"
    )
    expect(formatVoiceCallFeedbackInline(populated)).toBe(
      "通話回饋（共 6 筆）：👍 聊得自然 3、⚡ 太快搶話 1、😴 催睡收尾 0、🔁 沒接話題 2"
    )
  })
})
