// 檔案用途：將每日出題與即時語音電話的純參與 metadata 格式化為照護者通知與週摘要文字。
// 所在層：src/domain；純函式層，不含任何對話原文或認知表現推論。
// 主要關聯：src/db/repo.ts、src/domain/adminCommands.ts、src/scheduled/weeklyDigest.ts 與 src/voice/voiceCallRoom.ts。

import type { ParticipationStats } from "../db/repo"

export const formatDurationZh = (seconds: number): string => {
  const safeSec = Math.max(0, Math.round(seconds))
  const minutes = Math.floor(safeSec / 60)
  const remainSec = safeSec % 60
  if (minutes === 0) return `${remainSec} 秒`
  if (remainSec === 0) return `${minutes} 分`
  return `${minutes} 分 ${remainSec} 秒`
}

export const formatAverageVoiceDuration = (stats: ParticipationStats): string =>
  // D1 AVG 沒有語音時回 null；0 秒仍是有效 metadata，不能用 truthy 判斷吃掉。
  stats.avgVoiceDurationSec !== null ? `${Math.round(stats.avgVoiceDurationSec)} 秒` : "無語音回答"

export const formatVoiceCallSummary = (stats: ParticipationStats): string => {
  const answered = stats.voiceCallCount ?? 0
  const missed = stats.voiceCallMissedCount ?? 0
  const totalSec = stats.voiceCallTotalDurationSec ?? 0
  if (answered === 0 && missed === 0) return "無通話紀錄"
  const parts: string[] = []
  if (answered > 0) parts.push(`接聽 ${answered} 通（共 ${formatDurationZh(totalSec)}）`)
  if (missed > 0) parts.push(`未接 ${missed} 通`)
  return parts.join("，")
}

export const formatParticipationStatsLine = (label: string, stats: ParticipationStats): string => {
  const avg = formatAverageVoiceDuration(stats)
  const calls = formatVoiceCallSummary(stats)
  return `${label}：完成 ${stats.answeredDays}/${stats.totalDays} 天，婉拒 ${stats.declinedDays} 次，語音平均 ${avg}，語音電話 ${calls}`
}

export const formatWeeklyDigestMessage = (stats: ParticipationStats): string =>
  `📊 小花田本週摘要\n完成 ${stats.answeredDays}/${stats.totalDays} 天\n婉拒 ${stats.declinedDays} 次\n語音平均長度：${formatAverageVoiceDuration(stats)}\n語音電話：${formatVoiceCallSummary(stats)}`

export const formatWeeklyDigestMarkdown = (
  stats: ParticipationStats,
  sinceDate: string,
  throughDate: string
): string => `# 小花田週摘要 ${sinceDate} ~ ${throughDate}

> 為什麼只保存參與率：這份摘要是給長期照護觀察用，不是認知評分，也不保存媽媽的回答內容。

## 參與

- 完成：${stats.answeredDays}/${stats.totalDays} 天
- 婉拒：${stats.declinedDays} 次
- 語音平均長度：${formatAverageVoiceDuration(stats)}
- 語音電話：${formatVoiceCallSummary(stats)}

## 備註

- 不含聊天內容。
- 不含語音逐字稿。
- 不做認知表現推論。
`
