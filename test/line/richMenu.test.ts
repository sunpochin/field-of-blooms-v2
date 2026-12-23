import { describe, expect, it } from "vitest"
import { RICH_MENU_SIZE, RICH_MENU_BUTTONS, buildRichMenuAreas } from "../../src/line/richMenu"
import {
  SUTRA_LABEL,
  QURAN_LABEL,
  SKIP_LABEL,
  MUSIC_LABEL,
  CHAT_LABEL
} from "../../src/domain/stateMachine"

describe("buildRichMenuAreas", () => {
  it("covers the full menu width with no gaps or overlaps", () => {
    const areas = buildRichMenuAreas()
    expect(areas).toHaveLength(RICH_MENU_BUTTONS.length)
    areas.forEach((area, index) => {
      expect(area.bounds.x).toBe(index * area.bounds.width)
      expect(area.bounds.height).toBe(RICH_MENU_SIZE.height)
    })
    const lastArea = areas[areas.length - 1]!
    expect(lastArea.bounds.x + lastArea.bounds.width).toBe(RICH_MENU_SIZE.width)
  })

  // 按下按鈕送出的文字必須跟 stateMachine 的固定標籤完全一致，
  // 否則 classifyIntent 比對不到，按鈕會被誤判成一般聊天回答。
  it("sends message text matching the exact stateMachine labels", () => {
    const areas = buildRichMenuAreas()
    expect(areas.map((area) => area.action.text)).toEqual([
      SUTRA_LABEL,
      QURAN_LABEL,
      SKIP_LABEL,
      MUSIC_LABEL,
      CHAT_LABEL
    ])
  })
})
