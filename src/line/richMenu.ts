import {
  SUTRA_LABEL,
  QURAN_LABEL,
  SKIP_LABEL,
  MUSIC_LABEL,
  CHAT_LABEL
} from "../domain/stateMachine"

// LINE Rich Menu 圖片尺寸（compact，5 欄等寬）；規格見 LINE 官方文件。
export const RICH_MENU_SIZE = { width: 2500, height: 843 }
export const RICH_MENU_COLUMN_WIDTH = RICH_MENU_SIZE.width / 5

export interface RichMenuButton {
  // 顯示在選單圖片上的短標題；跟按下去實際送出的訊息文字（text）可以不同。
  caption: string
  emoji: string
  // 按下後送出的訊息文字，必須跟 stateMachine 的固定標籤完全一致，
  // 否則 classifyIntent 比對不到，選單按了會被當成一般聊天。
  text: string
  color: string
}

// 版位順序跟 dailyFlow.ts 的 Quick Reply 保持一致，避免同一支 bot 出現兩種不同排序造成混淆。
export const RICH_MENU_BUTTONS: RichMenuButton[] = [
  { caption: "東方智慧", emoji: "🌿", text: SUTRA_LABEL, color: "#2d6a4f" },
  { caption: "古蘭經", emoji: "🌙", text: QURAN_LABEL, color: "#1b4965" },
  { caption: "換一題", emoji: "🔄", text: SKIP_LABEL, color: "#7d5ba6" },
  { caption: "點歌", emoji: "🎵", text: MUSIC_LABEL, color: "#b5563a" },
  { caption: "聊天", emoji: "💬", text: CHAT_LABEL, color: "#3a6b8a" }
]

export interface RichMenuArea {
  bounds: { x: number; y: number; width: number; height: number }
  action: { type: "message"; text: string }
}

export const buildRichMenuAreas = (): RichMenuArea[] =>
  RICH_MENU_BUTTONS.map((button, index) => ({
    bounds: {
      x: index * RICH_MENU_COLUMN_WIDTH,
      y: 0,
      width: RICH_MENU_COLUMN_WIDTH,
      height: RICH_MENU_SIZE.height
    },
    action: { type: "message", text: button.text }
  }))
