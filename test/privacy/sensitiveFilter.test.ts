// 檔案用途：測試敏感詞過濾與一般／經文回覆字數上限。
// 所在層：test/privacy；覆蓋照護禁忌詞與長度防線。
// 主要關聯：src/privacy/sensitiveFilter.ts 與 src/domain/chat.ts。

import { describe, expect, it } from "vitest"
import {
  containsBlockedWord,
  detectElderDistressSignal,
  isReplySafe,
  SCRIPTURE_MAX_REPLY_LENGTH
} from "../../src/privacy/sensitiveFilter"

describe("containsBlockedWord — 敏感詞防線", () => {
  it("blocks dementia-related words", () => {
    expect(containsBlockedWord("這可能是失智的前兆")).toBe(true)
    expect(containsBlockedWord("阿茲海默症的症狀")).toBe(true)
  })

  it("blocks depression-related words", () => {
    expect(containsBlockedWord("妳是不是有點憂鬱")).toBe(true)
  })

  it("blocks the forbidden 'did you forget' phrasing", () => {
    expect(containsBlockedWord("妳忘了嗎？昨天才說過")).toBe(true)
    expect(containsBlockedWord("妳記錯了喔")).toBe(true)
  })

  it("passes normal warm replies", () => {
    expect(containsBlockedWord("說得真好，稀飯配醬瓜最讚了")).toBe(false)
  })
})

describe("isReplySafe", () => {
  it("rejects null and empty replies", () => {
    expect(isReplySafe(null)).toBe(false)
    expect(isReplySafe("   ")).toBe(false)
  })

  it("rejects replies containing blocked words", () => {
    expect(isReplySafe("我覺得妳有點認知退化")).toBe(false)
  })

  it("rejects only truly runaway-length replies", () => {
    expect(isReplySafe("好".repeat(600))).toBe(false)
    expect(isReplySafe("好".repeat(200))).toBe(true) // 正常偏長的回覆不再被擋
  })

  it("accepts a short warm reply", () => {
    expect(isReplySafe("說得真好 🌼\n那後來呢？")).toBe(true)
  })

  it("allows longer scripture replies up to SCRIPTURE_MAX_REPLY_LENGTH while still rejecting runaway text", () => {
    expect(isReplySafe("經".repeat(750), SCRIPTURE_MAX_REPLY_LENGTH)).toBe(true)
    expect(isReplySafe("經".repeat(950), SCRIPTURE_MAX_REPLY_LENGTH)).toBe(false)
    expect(isReplySafe("經".repeat(700) + "失智", SCRIPTURE_MAX_REPLY_LENGTH)).toBe(false)
  })
})

describe("detectElderDistressSignal — 長輩急迫求救／危機訊號偵測", () => {
  it("detects urgent physical or emotional distress keywords", () => {
    expect(detectElderDistressSignal("我剛剛在浴室跌倒了")).toBe("跌倒")
    expect(detectElderDistressSignal("今天胸口痛又喘不過氣")).toBe("胸口痛")
    expect(detectElderDistressSignal("我覺得活不下去")).toBe("活不下去")
  })

  it("returns null for ordinary everyday messages", () => {
    expect(detectElderDistressSignal("今天中午吃炒青菜配魚")).toBeNull()
  })
})
