// 檔案用途：解析與執行照護者／管理員白名單指令（狀態、設定開關、避開主題、暫停、出題、群組綁定與參與統計）。
// 所在層：src/domain；由 LINE webhook 在一般對話分流前呼叫。
// 主要關聯：src/db/repo.ts、src/domain/dailyFlow.ts、src/domain/participationSummary.ts、src/voice/voiceCallRoom.ts 與 src/ops/alert.ts。

import type { Env } from "../config/env"
import * as repo from "../db/repo"
import { sendOpsAlert } from "../ops/alert"
import { safeLog } from "../privacy/logGuard"
import { containsBlockedWord, detectElderDistressSignal } from "../privacy/sensitiveFilter"
import { resendToday } from "./dailyFlow"
import {
  currentHourTaipei,
  currentMinuteTaipei,
  daysAgoDateStr,
  formatTaipeiDateTime,
  todayDateStr,
  weekdayLabelTaipei
} from "./time"
import { formatParticipationStatsLine, formatWeeklyDigestMarkdown } from "./participationSummary"
import { getHouseholdVoiceStatus, triggerHouseholdVoiceRing } from "../voice/voiceCallRoom"
import { cancelPhotoPromptDraft, parsePhotoCommand, stagePhotoPromptDraft } from "./photoPrompts"
import {
  formatVoiceCallFeedbackHelp,
  formatVoiceCallFeedbackInline,
  formatVoiceCallFeedbackRecorded,
  formatVoiceCallFeedbackSummary,
  isVoiceCallFeedbackCommand,
  parseVoiceCallFeedbackCommand
} from "./voiceCallFeedback"

const HELP_TEXT =
  "可用指令：狀態｜設定｜開啟/關閉 <功能>｜避開主題／新增避開／移除避開（請私訊）｜個人記憶 [對象]／清除記憶 [對象]（請私訊）｜通話回饋（請私訊）｜立即出題｜跳過今天｜暫停｜恢復｜綁定此群組｜出題時間 HH｜打電話｜預約打電話 [YYYY-MM-DD] HH:MM [備註]｜取消預約打電話｜新增照片 [問題]｜取消照片｜最近7天｜最近30天｜週摘要匯出"

const ONE_TIME_CALL_USAGE_HINT =
  "格式：預約打電話 [YYYY-MM-DD] HH:MM [備註]（分鐘需為 10 的倍數，也可省略分鐘寫 HH，例如：預約打電話 14:30 或 預約打電話 2027-01-05 09:00 問候早餐）"
const BOOK_ONE_TIME_CALL_PATTERN = /^(?:預約打電話|預約來電)(?:\s+(.*))?$/
const CANCEL_ONE_TIME_CALL_PATTERN = /^(?:取消預約打電話|取消預約來電)$/

const formatOneTimeCallSlotDisplay = (slotKey: string): string => slotKey.replace("T", " ")

const WISDOM_LABELS: Record<repo.WisdomTradition, string> = {
  quran: "古蘭經",
  bible: "聖經",
  sutra: "經典"
}

type BooleanFlagKey =
  | "hasCaregiver"
  | "enableDuolingo"
  | "enableMealCheckIn"
  | "enableWalkCheckIn"
  | "enableDailyVoiceCall"
  | "enableGatheringReminder"

type ToggleTarget =
  | { kind: "flag"; key: BooleanFlagKey; label: string }
  | { kind: "wisdomAll"; label: string }
  | { kind: "wisdomOne"; tradition: repo.WisdomTradition; label: string }
  | { kind: "daytime"; label: string }

const DAYTIME_FLAG_LABELS: readonly {
  key: "enableDuolingo" | "enableMealCheckIn" | "enableWalkCheckIn"
  label: string
}[] = [
  { key: "enableDuolingo", label: "Duolingo" },
  { key: "enableMealCheckIn", label: "吃飯關心" },
  { key: "enableWalkCheckIn", label: "散步關心" }
]

const onOff = (enabled: boolean): string => (enabled ? "開啟" : "關閉")

const formatWisdomList = (traditions: readonly repo.WisdomTradition[]): string =>
  traditions.length === 0 ? "關閉" : traditions.map((t) => WISDOM_LABELS[t]).join("、")

const getEnabledDaytimeLabels = (s: repo.ResolvedHouseholdSettings): string[] => [
  ...(s.enableDuolingo ? ["Duolingo"] : []),
  ...(s.enabledWisdomTraditions.length > 0 ? ["經文"] : []),
  ...(s.enableMealCheckIn ? ["吃飯關心"] : []),
  ...(s.enableWalkCheckIn ? ["散步關心"] : [])
]

const formatSettingsSummary = (
  householdId: number,
  s: repo.ResolvedHouseholdSettings,
  paused: boolean,
  isGroup: boolean
): string => {
  const daytimeLabels = getEnabledDaytimeLabels(s)
  const daytimeHours =
    s.daytimeCheckInHours.length > 0 ? `${s.daytimeCheckInHours.join("、")} 點` : "尚未設定時段"
  const daytimeStatus = daytimeLabels.length > 0 ? `開啟（${daytimeHours}）` : "關閉"

  const gatheringDays =
    s.gatheringWeekdays.length > 0
      ? s.gatheringWeekdays.map(weekdayLabelTaipei).join("、")
      : "尚未設定星期"
  const gatheringPlace = s.gatheringPlaceName ? `，${s.gatheringPlaceName}` : ""
  const gatheringStatus = s.enableGatheringReminder
    ? `開啟（${gatheringDays}${gatheringPlace}）`
    : "關閉"

  const caregiverStatus = s.hasCaregiver
    ? s.caregiverName
      ? `開啟（${s.caregiverName}）`
      : "開啟"
    : "關閉"

  // 家庭群組內有長輩同在，避免直接列出敏感避開主題文字影響長輩心情。
  const topicsStatus = isGroup
    ? s.avoidTopics.length === 0
      ? "無（請私訊小花田管理）"
      : `已設定 ${s.avoidTopics.length} 項（為保護長輩感受，請私訊小花田查看或修改）`
    : s.avoidTopics.length === 0
      ? "無"
      : `${s.avoidTopics.join("、")}（共 ${s.avoidTopics.length}/${repo.MAX_AVOID_TOPICS} 項）`

  return [
    `目前家庭設定（第 ${householdId} 戶）：`,
    `・出題狀態：${paused ? "暫停中" : "運行中"}`,
    `・日間關心：${daytimeStatus}`,
    `  - Duolingo：${onOff(s.enableDuolingo)}`,
    `  - 經文：${formatWisdomList(s.enabledWisdomTraditions)}`,
    `  - 吃飯關心：${onOff(s.enableMealCheckIn)}`,
    `  - 散步關心：${onOff(s.enableWalkCheckIn)}`,
    `・晚間來電：${s.enableDailyVoiceCall ? "開啟（每日 20:10）" : "關閉"}`,
    `・據點提醒：${gatheringStatus}`,
    `・看護設定：${caregiverStatus}`,
    `・避開主題：${topicsStatus}`,
    "",
    "切換指令：開啟/關閉 <功能>（經文、古蘭經、聖經、經典、Duolingo、據點提醒、吃飯關心、散步關心、晚間來電、日間關心、看護設定）",
    isGroup
      ? "避開管理：請改用 1 對 1 私訊小花田設定避開主題"
      : "避開管理：避開主題｜新增避開 <主題>｜移除避開 <主題>（建議私訊設定）"
  ].join("\n")
}

// 精確對齊功能名稱才攔截；未知對象回傳 null，避免誤攔截「關閉電視」等日常對話。
const resolveToggleTarget = (rawLabel: string): ToggleTarget | null => {
  const label = rawLabel.trim()
  switch (label.toLowerCase()) {
    case "duolingo":
      return { kind: "flag", key: "enableDuolingo", label: "Duolingo" }
    case "據點提醒":
      return { kind: "flag", key: "enableGatheringReminder", label: "據點提醒" }
    case "吃飯關心":
    case "用餐關心":
      return { kind: "flag", key: "enableMealCheckIn", label: "吃飯關心" }
    case "散步關心":
      return { kind: "flag", key: "enableWalkCheckIn", label: "散步關心" }
    case "晚間來電":
      return { kind: "flag", key: "enableDailyVoiceCall", label: "晚間來電" }
    case "看護設定":
    case "看護":
      return { kind: "flag", key: "hasCaregiver", label: "看護設定" }
    case "經文":
      return { kind: "wisdomAll", label: "經文" }
    case "古蘭經":
      return { kind: "wisdomOne", tradition: "quran", label: "古蘭經" }
    case "聖經":
      return { kind: "wisdomOne", tradition: "bible", label: "聖經" }
    case "經典":
    case "佛經":
    case "心經":
    case "佛道經典":
      return { kind: "wisdomOne", tradition: "sutra", label: "經典" }
    case "日間關心":
      return { kind: "daytime", label: "日間關心" }
    default:
      return null
  }
}

const daytimeHoursHint = (s: repo.ResolvedHouseholdSettings): string =>
  s.daytimeCheckInHours.length === 0 ? "（提醒：此戶尚未設定日間關心時段）" : ""

const handleToggleCommand = async (
  db: D1Database,
  householdId: number,
  enable: boolean,
  target: ToggleTarget
): Promise<string> => {
  const verb = enable ? "開啟" : "關閉"

  if (target.kind === "flag") {
    const updated = await repo.updateHouseholdSettings(db, householdId, { [target.key]: enable })
    if (
      enable &&
      target.key === "enableGatheringReminder" &&
      updated.gatheringWeekdays.length === 0
    ) {
      return `已開啟「${target.label}」（提醒：此戶尚未設定聚會星期，請洽管理者設定 gatheringWeekdays）`
    }
    const isDaytimeFlag = DAYTIME_FLAG_LABELS.some((item) => item.key === target.key)
    const hint = enable && isDaytimeFlag ? daytimeHoursHint(updated) : ""
    return `已${verb}「${target.label}」${hint}`
  }

  if (target.kind === "wisdomAll") {
    if (!enable) {
      await repo.updateHouseholdSettings(db, householdId, { enabledWisdomTraditions: [] })
      return "已關閉「經文」（已清空所有經文類別）"
    }
    let alreadyActive = false
    const updated = await repo.updateHouseholdSettings(db, householdId, (_raw, current) => {
      // 每次 CAS 重試皆重設旗標並保留該戶原本自訂的宗教子集，避免併發覆寫或誤開其他宗教。
      alreadyActive = current.enabledWisdomTraditions.length > 0
      if (alreadyActive) return null
      return { enabledWisdomTraditions: [...repo.ALL_WISDOM_TRADITIONS] }
    })
    const prefix = alreadyActive ? "「經文」已開啟" : "已開啟「經文」"
    return `${prefix}（目前包含：${formatWisdomList(updated.enabledWisdomTraditions)}）${daytimeHoursHint(updated)}`
  }

  if (target.kind === "wisdomOne") {
    // 將成員增減移入 repo CAS updater 內，避免併發「關閉 古蘭經」與「關閉 聖經」讀到舊清單互相覆蓋。
    const updated = await repo.updateHouseholdSettings(db, householdId, (_raw, current) => ({
      enabledWisdomTraditions: repo.ALL_WISDOM_TRADITIONS.filter((tradition) =>
        tradition === target.tradition
          ? enable
          : current.enabledWisdomTraditions.includes(tradition)
      )
    }))
    const hint = enable ? daytimeHoursHint(updated) : ""
    return `已${verb}「${target.label}」（目前經文：${formatWisdomList(updated.enabledWisdomTraditions)}）${hint}`
  }

  if (!enable) {
    await repo.updateHouseholdSettings(db, householdId, {
      enableDuolingo: false,
      enableMealCheckIn: false,
      enableWalkCheckIn: false,
      enabledWisdomTraditions: []
    })
    return "已關閉「日間關心」（Duolingo、經文、吃飯關心、散步關心皆已關閉）"
  }
  let alreadyActive = false
  const defaults = repo.resolveHouseholdSettings(householdId)
  const updated = await repo.updateHouseholdSettings(db, householdId, (_raw, current) => {
    alreadyActive = getEnabledDaytimeLabels(current).length > 0
    if (alreadyActive) return null
    // 全部關閉後重新開啟時退回該戶預設值，避免第 2 戶以上被意外打開 Duolingo 或特定宗教提醒。
    return {
      enableDuolingo: defaults.enableDuolingo,
      enableMealCheckIn: defaults.enableMealCheckIn,
      enableWalkCheckIn: defaults.enableWalkCheckIn,
      enabledWisdomTraditions: defaults.enabledWisdomTraditions
    }
  })
  const activeText = getEnabledDaytimeLabels(updated).join("、")
  return alreadyActive
    ? `「日間關心」已開啟（目前啟用：${activeText}）${daytimeHoursHint(updated)}`
    : `已開啟「日間關心」（目前啟用：${activeText}）${daytimeHoursHint(updated)}`
}

const AVOID_TOPIC_COMMAND_PATTERN = /^(避開主題|新增避開(?:\s+.+)?|移除避開(?:\s+.+)?)$/s

const handleAvoidTopicCommand = async (
  db: D1Database,
  householdId: number,
  trimmed: string,
  isGroup: boolean
): Promise<string | null> => {
  if (!AVOID_TOPIC_COMMAND_PATTERN.test(trimmed)) return null
  // 避開主題清單屬於照護隱私，嚴禁在家庭群組查詢、回顯或修改，以免長輩看到刻意避談的字眼。
  if (isGroup) {
    return "為避免在群組中直接顯示敏感主題影響長輩心情，請改用 1 對 1 私訊小花田管理避開主題喔。"
  }
  if (trimmed === "避開主題") {
    const settings = await repo.getHouseholdSettings(db, householdId)
    if (settings.avoidTopics.length === 0) {
      return "目前沒有設定避開主題（可用「新增避開 <主題>」新增）"
    }
    return [
      `目前避開主題（共 ${settings.avoidTopics.length}/${repo.MAX_AVOID_TOPICS} 項）：`,
      ...settings.avoidTopics.map((topic) => `- ${topic}`)
    ].join("\n")
  }

  if (trimmed === "新增避開") {
    return "請輸入要避開的主題，例如：新增避開 股票"
  }
  const addMatch = trimmed.match(/^新增避開\s+(.+)$/s)
  if (addMatch) {
    const result = await repo.addHouseholdAvoidTopic(db, householdId, addMatch[1]!)
    if (result.status === "empty") return "請輸入要避開的主題，例如：新增避開 股票"
    if (result.status === "too_long") {
      return `避開主題請控制在 ${repo.MAX_AVOID_TOPIC_LENGTH} 字以內（目前 ${[...result.topic].length} 字）`
    }
    if (result.status === "duplicate") return `「${result.topic}」已在避開主題清單中`
    if (result.status === "limit_reached") {
      return `避開主題最多設定 ${repo.MAX_AVOID_TOPICS} 個，請先移除不需要的主題`
    }
    return `已新增避開主題：「${result.topic}」（目前共 ${result.avoidTopics.length}/${repo.MAX_AVOID_TOPICS} 項）`
  }

  if (trimmed === "移除避開") {
    return "請輸入要移除的主題，例如：移除避開 股票"
  }
  const removeMatch = trimmed.match(/^移除避開\s+(.+)$/s)
  if (removeMatch) {
    const result = await repo.removeHouseholdAvoidTopic(db, householdId, removeMatch[1]!)
    if (result.status === "empty") return "請輸入要移除的主題，例如：移除避開 股票"
    if (result.status === "not_found") return `避開主題清單中沒有「${result.topic}」`
    return `已移除避開主題：「${result.topic}」（目前剩 ${result.avoidTopics.length}/${repo.MAX_AVOID_TOPICS} 項）`
  }

  return null
}

const PERSONAL_MEMORY_COMMAND_PATTERN = /^(個人記憶(?:\s+.+)?|清除記憶(?:\s+.+)?)$/s
const INVALID_SUBJECT_KEY_HINT =
  "對象識別鍵格式不正確（僅限 1～32 字英文字母、數字、底線或連字號，例如 elder 或 tester-1）"

const handlePersonalMemoryCommand = async (
  db: D1Database,
  householdId: number,
  trimmed: string,
  isSharedChat: boolean
): Promise<string | null> => {
  if (!PERSONAL_MEMORY_COMMAND_PATTERN.test(trimmed)) return null
  // 個人記憶含個別通話者聊過的題材，比照避開主題僅允許於 1 對 1 私聊查詢或清除，防止群組跨人曝光。
  if (isSharedChat) {
    return "為保護長輩與家人的個人對話隱私，請改用 1 對 1 私訊小花田查詢或清除個人記憶喔。"
  }

  const isClear = trimmed.startsWith("清除記憶")
  const rawArg = trimmed.slice(4).trim()
  const subjectKey =
    rawArg === "" ? repo.DEFAULT_MEMORY_SUBJECT_KEY : repo.normalizeMemorySubjectKey(rawArg)
  if (!subjectKey) {
    return INVALID_SUBJECT_KEY_HINT
  }

  if (isClear) {
    const cleared = await repo.clearPersonalMemories(db, householdId, subjectKey)
    return cleared
      ? `已清除「${subjectKey}」的個人對話記憶。`
      : `「${subjectKey}」目前沒有需要清除的個人對話記憶。`
  }

  const [memories, allSubjects, settings] = await Promise.all([
    repo.getPersonalMemories(db, householdId, subjectKey),
    repo.listPersonalMemorySubjects(db, householdId),
    repo.getHouseholdSettings(db, householdId)
  ])
  const avoidLower = settings.avoidTopics.map((t) => t.trim().toLowerCase()).filter(Boolean)
  const visibleMemories = memories.filter((item) => {
    const combined = `${item.topic} ${item.summary} ${item.followUpHook ?? ""}`
    if (containsBlockedWord(combined) || detectElderDistressSignal(combined) !== null) return false
    return !avoidLower.some((avoid) => combined.toLowerCase().includes(avoid))
  })
  const otherSubjects = allSubjects.filter((s) => s !== subjectKey)
  const otherHint =
    otherSubjects.length > 0
      ? `\n（同戶其他記憶對象：${otherSubjects.join("、")}；可輸入「個人記憶 <對象>」查看）`
      : ""

  if (visibleMemories.length === 0) {
    return `目前「${subjectKey}」尚無個人對話記憶紀錄。${otherHint}`
  }

  return (
    [
      `目前「${subjectKey}」的個人對話記憶（共 ${visibleMemories.length}/${repo.MAX_PERSONAL_MEMORIES} 筆）：`,
      ...visibleMemories.map((item) => `- 【${item.topic}】${item.summary}`)
    ].join("\n") + otherHint
  )
}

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

const handleOneTimeVoiceCallCommand = async (
  db: D1Database,
  householdId: number,
  trimmed: string,
  now: Date
): Promise<string | null> => {
  if (CANCEL_ONE_TIME_CALL_PATTERN.test(trimmed)) {
    const existing = await repo.getOneTimeVoiceCallSchedule(db, householdId)
    const cleared = await repo.clearOneTimeVoiceCallSchedule(db, householdId)
    if (!cleared) {
      return "目前沒有待撥打的預約語音來電。"
    }
    return existing
      ? `已取消預約語音來電（原訂台北時間 ${formatOneTimeCallSlotDisplay(existing.slotKey)}）。`
      : "已取消預約語音來電。"
  }

  const bookMatch = BOOK_ONE_TIME_CALL_PATTERN.exec(trimmed)
  if (!bookMatch) return null
  const args = (bookMatch[1] ?? "").trim()
  if (!args) return ONE_TIME_CALL_USAGE_HINT

  // 支援含日期與省略日期兩種格式，並允許台灣手機鍵盤常見的全形冒號。
  const explicitMatch = /^(\d{4}-\d{2}-\d{2})\s+(\d{1,2})(?:[:：](\d{1,2}))?(?:\s+(.*))?$/.exec(
    args
  )
  const timeOnlyMatch = explicitMatch
    ? null
    : /^(\d{1,2})(?:[:：](\d{1,2}))?(?:\s+(.*))?$/.exec(args)
  if (!explicitMatch && !timeOnlyMatch) return ONE_TIME_CALL_USAGE_HINT

  const explicitDate = explicitMatch ? explicitMatch[1]! : null
  const hour = Number(explicitMatch ? explicitMatch[2]! : timeOnlyMatch![1]!)
  const minuteRaw = explicitMatch ? explicitMatch[3] : timeOnlyMatch![2]
  const minute = minuteRaw !== undefined ? Number(minuteRaw) : 0
  const reason = (explicitMatch ? explicitMatch[4] : timeOnlyMatch![3])?.trim() ?? ""

  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    return "小時格式無效，請輸入 00～23 之間的小時。"
  }
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
    return "分鐘格式無效，請輸入 00～59 之間的分鐘。"
  }
  if (minute % 10 !== 0) {
    return "排程每 10 分鐘執行一次，請使用 10 的倍數分鐘（00、10、20、30、40、50）。"
  }

  const todayTaipei = todayDateStr(now)
  const nowHour = currentHourTaipei(now)
  const nowMinute = currentMinuteTaipei(now)
  const nowSlotKey = `${todayTaipei}T${String(nowHour).padStart(2, "0")}:${String(nowMinute).padStart(2, "0")}`
  const timeStr = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`

  let targetDate = explicitDate ?? todayTaipei
  let rolledToTomorrow = false
  if (explicitDate) {
    if (!repo.isValidOneTimeVoiceCallSlotKey(`${explicitDate}T${timeStr}`)) {
      return "日期格式無效，請確認 YYYY-MM-DD 是有效的日曆日期。"
    }
    if (`${explicitDate}T${timeStr}` <= nowSlotKey) {
      return `這個時間已經過去囉（目前台北時間 ${formatOneTimeCallSlotDisplay(nowSlotKey)}），請改預約未來的 10 分鐘整點時間。`
    }
  } else if (`${targetDate}T${timeStr}` <= nowSlotKey) {
    // 省略日期且今天該時刻已過或恰好等同當前分鐘時，自動順延到台北時間明天。
    targetDate = todayDateStr(new Date(now.getTime() + 24 * 60 * 60 * 1000))
    rolledToTomorrow = true
  }

  const slotKey = `${targetDate}T${timeStr}`
  const saved = await repo.setOneTimeVoiceCallSchedule(db, householdId, {
    slotKey,
    reason,
    createdAt: now.toISOString()
  })
  const tomorrowHint = rolledToTomorrow ? "（今天的該時段已過，已自動預約明天）" : ""
  const reasonHint = saved.reason ? `\n備註主題：${saved.reason}` : ""
  return `已預約語音來電：台北時間 ${formatOneTimeCallSlotDisplay(saved.slotKey)}${tomorrowHint}${reasonHint}`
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

const handleVoiceCallFeedbackCommand = async (
  db: D1Database,
  householdId: number,
  trimmed: string,
  isCaregiverOrAdmin: boolean,
  isSharedChat: boolean
): Promise<string> => {
  // 未授權者與共享群組一律回禮貌提示而非 null，避免指令文字誤流入長輩對話或家人信箱造成隱私外洩。
  if (!isCaregiverOrAdmin) {
    return "通話回饋僅限家庭照護者或管理員在 1 對 1 私訊中記錄或查詢喔。"
  }
  if (isSharedChat) {
    return "為避免洗版家庭群組，請改在與小花田的 1 對 1 私訊中記錄或查詢通話回饋喔。"
  }

  const parsed = parseVoiceCallFeedbackCommand(trimmed)
  if (!parsed || parsed.action === "invalid") {
    return formatVoiceCallFeedbackHelp()
  }

  if (parsed.action === "record") {
    await repo.recordVoiceCallFeedback(db, householdId, todayDateStr(), parsed.tag)
    // 僅記錄純標籤代號，絕不記錄任何對話內容、使用者 ID 或姓名。
    safeLog({ type: "voice_call_feedback_recorded", detail: parsed.tag })
    return formatVoiceCallFeedbackRecorded(parsed.tag)
  }

  const startDateKey = daysAgoDateStr(parsed.days)
  const endDateKey = todayDateStr()
  const stats = await repo.getVoiceCallFeedbackStats(db, householdId, startDateKey, endDateKey)
  return formatVoiceCallFeedbackSummary(`最近${parsed.days}天`, stats)
}

// 回傳 null 代表「這不是一個 admin 指令」，讓呼叫端 fall through 到一般訊息處理。
export const handleAdminCommand = async (
  env: Env,
  db: D1Database,
  channel: "line",
  senderId: string,
  text: string,
  options: {
    householdId?: number
    role?: "elder" | "caregiver" | "family"
    canAdmin?: boolean
    lineGroupId?: string
    lineRoomId?: string
  } = {}
): Promise<string | null> => {
  const householdId = options.householdId ?? repo.DEFAULT_HOUSEHOLD_ID
  // 家庭群組與多人聊天室皆屬共享對話，不可回顯或操作敏感避開主題（綁定此群組仍僅限 lineGroupId）。
  const isSharedChat = Boolean(options.lineGroupId || options.lineRoomId)
  const isAuthorizedAdmin = Boolean(options.canAdmin || isAdmin(env, channel, senderId))
  const isCaregiverOrAdmin = isAuthorizedAdmin || options.role === "caregiver"
  const trimmed = text.trim()

  // 通話回饋必須早於 admin 守衛攔截，確保非管理員照護者可用，且未授權或群組輸入不會 fall through 到家人信箱。
  if (isVoiceCallFeedbackCommand(trimmed)) {
    return handleVoiceCallFeedbackCommand(
      db,
      householdId,
      trimmed,
      isCaregiverOrAdmin,
      isSharedChat
    )
  }

  // webhook 已解析 DB 成員時，以該家庭權限為準；舊環境變數白名單只當 fallback。
  if (!isAuthorizedAdmin) return null

  if (trimmed === "狀態") {
    const [session, paused, scheduledCall] = await Promise.all([
      repo.getSessionByDate(db, todayDateStr(), householdId),
      repo.isPaused(db, householdId),
      repo.getOneTimeVoiceCallSchedule(db, householdId)
    ])
    const pausedNote = paused ? "（目前暫停中）" : ""
    const sessionLine = session
      ? `今天狀態：${session.state}${pausedNote}`
      : `今天狀態：尚未出題${pausedNote}`
    const tabletLine = await formatTabletStatusLine(env, householdId)
    const scheduledLine = scheduledCall
      ? `\n預約來電：${formatOneTimeCallSlotDisplay(scheduledCall.slotKey)}${scheduledCall.reason ? `（備註：${scheduledCall.reason}）` : ""}`
      : ""
    return `${sessionLine}\n${tabletLine}${scheduledLine}`
  }

  if (trimmed === "設定") {
    const [settings, paused] = await Promise.all([
      repo.getHouseholdSettings(db, householdId),
      repo.isPaused(db, householdId)
    ])
    return formatSettingsSummary(householdId, settings, paused, isSharedChat)
  }

  const toggleMatch = trimmed.match(/^(開啟|關閉)\s*(.+)$/)
  if (toggleMatch) {
    const target = resolveToggleTarget(toggleMatch[2]!)
    if (target) {
      return handleToggleCommand(db, householdId, toggleMatch[1] === "開啟", target)
    }
  }

  const avoidReply = await handleAvoidTopicCommand(db, householdId, trimmed, isSharedChat)
  if (avoidReply !== null) return avoidReply

  const memoryReply = await handlePersonalMemoryCommand(db, householdId, trimmed, isSharedChat)
  if (memoryReply !== null) return memoryReply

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

  const photoCommand = parsePhotoCommand(trimmed)
  if (photoCommand) {
    // 為了不干擾家庭群組與多人聊天室裡的日常照片分享，新增老照片懷舊題僅限 1 對 1 私聊進行。
    if (isSharedChat) {
      return "為了不洗版家庭群組，請改在「與小花田的 1 對 1 私聊」裡傳送「新增照片 問題」，再接著傳照片喔 📷"
    }
    if (photoCommand.action === "cancel") {
      return cancelPhotoPromptDraft(db, householdId, senderId)
    }
    return stagePhotoPromptDraft(db, householdId, senderId, photoCommand)
  }

  const oneTimeCallReply = await handleOneTimeVoiceCallCommand(db, householdId, trimmed, new Date())
  if (oneTimeCallReply !== null) return oneTimeCallReply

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
        return "呼叫客廳平板或 Android 手機時發生暫時性錯誤，請稍後再試"
      }
      if (result.delivered === 0) {
        return "目前沒有在線待機的客廳平板或已註冊的 Android 手機，請確認裝置已開啟小花田電話或連線正常"
      }
      const targets: string[] = []
      if (result.wsDelivered > 0) targets.push(`客廳平板（${result.wsDelivered} 台）`)
      if (result.fcmSent > 0) targets.push(`Android 手機（${result.fcmSent} 台）`)
      const targetLabel = targets.length > 0 ? targets.join("與 ") : "通話裝置"
      return `已響鈴呼叫${targetLabel}，等待長輩接聽 📞`
    } catch {
      safeLog({ type: "voice_call_ring_failed", detail: String(householdId) })
      await sendOpsAlert("語音來電響鈴呼叫失敗，請檢查 Durable Object 狀態", env, householdId)
      return "呼叫客廳平板或 Android 手機時發生暫時性錯誤，請稍後再試"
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

  if (trimmed === "最近7天" || trimmed === "最近30天") {
    const days = trimmed === "最近7天" ? 7 : 30
    const sinceDate = daysAgoDateStr(days)
    const [stats, feedbackStats] = await Promise.all([
      repo.getParticipationStats(db, sinceDate, householdId),
      repo.getVoiceCallFeedbackStats(db, householdId, sinceDate, todayDateStr())
    ])
    const baseLine = formatParticipationStatsLine(trimmed, stats)
    const feedbackLine = formatVoiceCallFeedbackInline(feedbackStats)
    return feedbackLine ? `${baseLine}\n${feedbackLine}` : baseLine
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
