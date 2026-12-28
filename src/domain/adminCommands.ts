// 檔案用途：解析與執行照護者／管理員白名單指令（狀態、暫停、出題、群組綁定與參與統計）。
// 所在層：src/domain；由 LINE webhook 在一般對話分流前呼叫。
// 主要關聯：src/db/repo.ts、src/domain/dailyFlow.ts、src/domain/participationSummary.ts、src/voice/voiceCallRoom.ts 與 src/ops/alert.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { sendOpsAlert } from "../ops/alert"
import { safeLog } from "../privacy/logGuard"
import { resendToday } from "./dailyFlow"
import { daysAgoDateStr, formatTaipeiDateTime, todayDateStr } from "./time"
import { formatParticipationStatsLine, formatWeeklyDigestMarkdown } from "./participationSummary"
import { getHouseholdVoiceStatus, triggerHouseholdVoiceRing } from "../voice/voiceCallRoom"

const HELP_TEXT =
  "可用指令：狀態｜立即出題｜跳過今天｜暫停｜恢復｜綁定此群組｜出題時間 HH｜打電話｜最近7天｜最近30天｜週摘要匯出"

const parseIdList = (raw: string | undefined): string[] =>
  (raw ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)

export const isAdmin = (env: Env, _channel: "line", senderId: string): boolean => {
  const whitelist = parseIdList(env.ADMIN_LINE_USER_IDS ?? env.SON_LINE_USER_ID)
  return whitelist.includes(senderId)
}

const parseHourCommand = (text: string, keyword: string): number | null => {
  const match = text.match(new RegExp(`^${keyword}\\s*(\\d{1,2})$`))
  if (!match) return null
  const hour = Number(match[1])
  return hour >= 0 && hour <= 23 ? hour : null
}

const formatTabletStatusLine = async (env: Env, householdId: number): Promise<string> => {
  if (!env.VOICE_CALL_ROOM) return "客廳平板：尚未啟用"
  try {
    const status = await getHouseholdVoiceStatus(env, householdId)
    if (!status) {
      safeLog({ type: "voice_call_status_failed", detail: String(householdId) })
      return "客廳平板：狀態查詢失敗 ⚠️（請稍後再試）"
    }
    const heartbeat = status.lastHeartbeatAt
      ? formatTaipeiDateTime(status.lastHeartbeatAt)
      : "尚無紀錄"
    if (status.standbyCount > 0) {
      const callingNote = status.inCall ? "，通話中" : ""
      return `客廳平板：在線待機中 🟢（最後心跳：${heartbeat}${callingNote}）`
    }
    if (status.inCall) {
      return `客廳平板：通話中 🟢（最後心跳：${heartbeat}）`
    }
    return `客廳平板：已離線 🔴（最後心跳：${heartbeat}）`
  } catch {
    safeLog({ type: "voice_call_status_failed", detail: String(householdId) })
    return "客廳平板：狀態查詢失敗 ⚠️（請稍後再試）"
  }
}

// 回傳 null 代表「這不是一個 admin 指令」，讓呼叫端 fall through 到一般訊息處理。
export const handleAdminCommand = async (
  env: Env,
  db: D1Database,
  channel: "line",
  senderId: string,
  text: string,
  options: { householdId?: number; canAdmin?: boolean; lineGroupId?: string } = {}
): Promise<string | null> => {
  // webhook 已解析 DB 成員時，以該家庭權限為準；舊環境變數白名單只當 fallback。
  if (!options.canAdmin && !isAdmin(env, channel, senderId)) return null

  const householdId = options.householdId ?? repo.DEFAULT_HOUSEHOLD_ID

  const trimmed = text.trim()

  if (trimmed === "狀態") {
    const session = await repo.getSessionByDate(db, todayDateStr(), householdId)
    const paused = await repo.isPaused(db, householdId)
    const pausedNote = paused ? "（目前暫停中）" : ""
    const sessionLine = session
      ? `今天狀態：${session.state}${pausedNote}`
      : `今天狀態：尚未出題${pausedNote}`
    const tabletLine = await formatTabletStatusLine(env, householdId)
    return `${sessionLine}\n${tabletLine}`
  }

  if (trimmed === "立即出題") {
    // 直接把今天的題目（重新）推給媽媽，不回公務員式確認文——
    // 使用者 2026-07-06 明確要求拿掉，讓互動由題目本身開場。
    await resendToday(env, db, householdId)
    return ""
  }

  if (trimmed === "跳過今天") {
    const session = await repo.getSessionByDate(db, todayDateStr(), householdId)
    if (!session) return "今天還沒出題，無需跳過"
    await repo.updateSessionState(db, session.id, "DECLINED")
    return "已將今天標記為跳過（回診日等情境用）"
  }

  if (trimmed === "暫停") {
    await repo.setHouseholdPaused(db, householdId, true)
    return "已暫停，之後不會再自動出題，直到你傳「恢復」"
  }

  if (trimmed === "恢復") {
    await repo.setHouseholdPaused(db, householdId, false)
    return "已恢復，明天會照常出題"
  }

  if (trimmed === "打電話" || trimmed.startsWith("打電話 ")) {
    const topic = trimmed.slice(3).trim()
    if (!env.VOICE_CALL_ROOM) {
      return "語音電話尚未啟用（未設定 VOICE_CALL_ROOM）"
    }
    try {
      const result = await triggerHouseholdVoiceRing(env, householdId, {
        reason: topic || "家人請小花田打電話來陪您聊天",
        greetingPrompt: topic
          ? `請以小花田的身分打電話給長輩，用溫暖自然、1～2 句口語開場，順勢聊聊這個主題：「${topic}」。`
          : undefined
      })
      if (!result) {
        safeLog({ type: "voice_call_ring_failed", detail: String(householdId) })
        await sendOpsAlert("語音來電響鈴觸發異常（Durable Object 回應失敗）", env, householdId)
        return "呼叫客廳平板時發生暫時性錯誤，請稍後再試"
      }
      return result.delivered > 0
        ? "已響鈴呼叫客廳平板，等待長輩接聽 📞"
        : "目前沒有待機連線中的平板，請確認平板已開啟小花田電話頁面"
    } catch {
      safeLog({ type: "voice_call_ring_failed", detail: String(householdId) })
      await sendOpsAlert("語音來電響鈴呼叫失敗，請檢查 Durable Object 狀態", env, householdId)
      return "呼叫客廳平板時發生暫時性錯誤，請稍後再試"
    }
  }

  // 因一般訊息已禁止覆寫已綁定的家庭群組，改提供明確的 admin 指令作為唯一換群入口，防止群組劫持。
  if (trimmed === "綁定此群組") {
    if (channel !== "line" || !options.lineGroupId) {
      return "請在要綁定的 LINE 群組裡輸入「綁定此群組」"
    }
    await repo.setLineGroupId(db, options.lineGroupId, householdId)
    return "已將此群組設為小花田的家庭推送群組 🌼"
  }

  const askHour = parseHourCommand(trimmed, "出題時間")
  if (askHour !== null) {
    await repo.setHouseholdAskHour(db, householdId, askHour)
    return `出題時間已設定為每天 ${askHour}:00`
  }

  // 提醒時間已搬到 households；此處如果不返回說明而回傳 null，會導致路由認為「不是指令」，
  // 進而當作普通對話將指令文字洩漏給長輩或造成干擾。因此我們明確告知此指令已不支援全域設定。
  if (parseHourCommand(trimmed, "提醒時間") !== null) {
    return "提醒時間已改為各家庭獨立設定，不支援全域設定指令。"
  }

  if (trimmed === "最近7天") {
    return formatParticipationStatsLine(
      "最近7天",
      await repo.getParticipationStats(db, daysAgoDateStr(7), householdId)
    )
  }

  if (trimmed === "最近30天") {
    return formatParticipationStatsLine(
      "最近30天",
      await repo.getParticipationStats(db, daysAgoDateStr(30), householdId)
    )
  }

  if (trimmed === "週摘要匯出") {
    const sinceDate = daysAgoDateStr(7)
    const throughDate = todayDateStr()
    // 匯出給外部照護筆記的內容只保留參與 metadata，不碰聊天或逐字稿。
    return formatWeeklyDigestMarkdown(
      await repo.getParticipationStats(db, sinceDate, householdId),
      sinceDate,
      throughDate
    )
  }

  if (trimmed === "指令" || trimmed.toLowerCase() === "help") {
    return HELP_TEXT
  }

  // 不是指令就交回一般訊息流程：測試期兒子同時扮演媽媽時，
  // 他的回答（「蛋餅」）才不會被攔截成「看不懂的指令」。
  return null
}
