import type { ParticipationStats } from "../db/repo"

export const formatAverageVoiceDuration = (stats: ParticipationStats): string =>
  // D1 AVG 沒有語音時回 null；0 秒仍是有效 metadata，不能用 truthy 判斷吃掉。
  stats.avgVoiceDurationSec !== null ? `${Math.round(stats.avgVoiceDurationSec)} 秒` : "無語音回答"

export const formatParticipationStatsLine = (label: string, stats: ParticipationStats): string => {
  const avg = formatAverageVoiceDuration(stats)
  return `${label}：完成 ${stats.answeredDays}/${stats.totalDays} 天，婉拒 ${stats.declinedDays} 次，語音平均 ${avg}`
}

export const formatWeeklyDigestMessage = (stats: ParticipationStats): string =>
  `📊 小花田本週摘要\n完成 ${stats.answeredDays}/${stats.totalDays} 天\n婉拒 ${stats.declinedDays} 次\n語音平均長度：${formatAverageVoiceDuration(stats)}`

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

## 備註

- 不含聊天內容。
- 不含語音逐字稿。
- 不做認知表現推論。
`
