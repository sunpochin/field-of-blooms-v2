import { describe, expect, it } from "vitest"
import { classifyIntent, nextStateForIncoming } from "../../src/domain/stateMachine"

describe("classifyIntent", () => {
  it("classifies the exact decline label", () => {
    expect(classifyIntent("今天不想回答")).toBe("DECLINE")
  })

  it("classifies the exact skip label", () => {
    expect(classifyIntent("換一題")).toBe("SKIP")
  })

  // 測試「點歌」是否能正確被分類為 MUSIC 意圖，防範被誤判為對一般題目的 Answer
  it("classifies the exact music label", () => {
    expect(classifyIntent("點歌")).toBe("MUSIC")
  })

  // 測試「聊天」是否能正確被分類為 CHAT 意圖
  it("classifies the exact chat label", () => {
    expect(classifyIntent("聊天")).toBe("CHAT")
  })

  // 測試「🌿 東方智慧」是否能正確被分類為 SUTRA 意圖
  it("classifies the exact sutra label", () => {
    expect(classifyIntent("🌿 東方智慧")).toBe("SUTRA")
  })

  // LINE 按鈕文字可能夾帶空白，這個測試防止「🌿 東方智慧」被錯丟到一般聊天。
  it("trims button labels before classifying them", () => {
    expect(classifyIntent(" 🌿 東方智慧\n")).toBe("SUTRA")
  })

  // 測試「🌙 古蘭經的安慰」是否能正確被分類為 QURAN 意圖
  it("classifies the exact quran label", () => {
    expect(classifyIntent("🌙 古蘭經的安慰")).toBe("QURAN")
  })

  it("classifies the exact bible label", () => {
    expect(classifyIntent("✝️ 聖經智慧")).toBe("BIBLE")
  })

  // LINE 按鈕文字可能夾帶空白，這個測試防止「🌙 古蘭經的安慰」被錯丟到一般聊天。
  it("trims button labels before classifying them (quran)", () => {
    expect(classifyIntent(" 🌙 古蘭經的安慰\n")).toBe("QURAN")
  })

  it("treats any other text as an answer", () => {
    expect(classifyIntent("好")).toBe("ANSWER")
    expect(classifyIntent("")).toBe("ANSWER")
  })

  it("treats missing text (voice/sticker) as an answer", () => {
    expect(classifyIntent(undefined)).toBe("ANSWER")
  })
})

describe("nextStateForIncoming — PLAN.md §5 contract: 出題→回答→追問→完成／婉拒", () => {
  it("ASKED + ANSWER -> FOLLOWED_UP (記錄答案＋送出盲追問是同一步)", () => {
    expect(nextStateForIncoming("ASKED", "ANSWER")).toBe("FOLLOWED_UP")
  })

  it("FOLLOWED_UP + ANSWER -> DONE (回覆盲追問後完成)", () => {
    expect(nextStateForIncoming("FOLLOWED_UP", "ANSWER")).toBe("DONE")
  })

  it("ANSWERED + ANSWER -> DONE (防禦：follow-up 沒送出也能收斂)", () => {
    expect(nextStateForIncoming("ANSWERED", "ANSWER")).toBe("DONE")
  })

  it("ASKED + DECLINE -> DECLINED (婉拒是一等公民)", () => {
    expect(nextStateForIncoming("ASKED", "DECLINE")).toBe("DECLINED")
  })

  it("DECLINE 對已回答的狀態不生效", () => {
    expect(nextStateForIncoming("FOLLOWED_UP", "DECLINE")).toBe("FOLLOWED_UP")
  })

  it("SKIP 不改變狀態（只換題目本身）", () => {
    expect(nextStateForIncoming("ASKED", "SKIP")).toBe("ASKED")
  })

  // 確保自主點歌功能不會中斷或影響今日出題進度狀態，狀態應保持原樣
  it("MUSIC 不改變狀態（自主點歌不改變進行中的出題）", () => {
    expect(nextStateForIncoming("ASKED", "MUSIC")).toBe("ASKED")
    expect(nextStateForIncoming("FOLLOWED_UP", "MUSIC")).toBe("FOLLOWED_UP")
  })

  // 確保自主聊天啟動按鈕不會改變目前出題流程狀態
  it("CHAT 不改變狀態（自主聊天不改變進行中的出題）", () => {
    expect(nextStateForIncoming("ASKED", "CHAT")).toBe("ASKED")
    expect(nextStateForIncoming("FOLLOWED_UP", "CHAT")).toBe("FOLLOWED_UP")
  })

  // 確保自主聽經功能不會改變目前出題流程狀態
  it("SUTRA 不改變狀態（自主聽經不改變進行中的出題）", () => {
    expect(nextStateForIncoming("ASKED", "SUTRA")).toBe("ASKED")
    expect(nextStateForIncoming("FOLLOWED_UP", "SUTRA")).toBe("FOLLOWED_UP")
  })

  // 確保自主古蘭經陪伴功能不會改變目前出題流程狀態
  it("QURAN 不改變狀態（自主古蘭經陪伴不改變進行中的出題）", () => {
    expect(nextStateForIncoming("ASKED", "QURAN")).toBe("ASKED")
    expect(nextStateForIncoming("FOLLOWED_UP", "QURAN")).toBe("FOLLOWED_UP")
  })

  it("BIBLE 不改變狀態（自主聖經陪伴不改變進行中的出題）", () => {
    expect(nextStateForIncoming("ASKED", "BIBLE")).toBe("ASKED")
    expect(nextStateForIncoming("FOLLOWED_UP", "BIBLE")).toBe("FOLLOWED_UP")
  })

  it("DONE 之後再收到任何訊息都不再改變狀態", () => {
    expect(nextStateForIncoming("DONE", "ANSWER")).toBe("DONE")
    expect(nextStateForIncoming("DONE", "DECLINE")).toBe("DONE")
  })

  it("DECLINED 之後再收到任何訊息都不再改變狀態", () => {
    expect(nextStateForIncoming("DECLINED", "ANSWER")).toBe("DECLINED")
  })
})
