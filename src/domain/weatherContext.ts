// 檔案用途：以台北時區純計算當日與近期 24 節氣，並選配免 API Key 的 Open-Meteo 台灣天氣概況，產生零催促的溫暖開場氛圍。
// 所在層：src/domain；提供日間關心排程與提示詞生成共用之季節／天氣情境純函式與輕量非阻塞查詢。
// 主要關聯：src/scheduled/daytimeCheckIn.ts、src/domain/chat.ts、src/gemini/prompt.ts 與 src/domain/time.ts。

import { safeLog } from "../privacy/logGuard"
import { todayDateStr } from "./time"

const MS_PER_DAY = 24 * 60 * 60 * 1000
const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000
const DEG_TO_RAD = Math.PI / 180
const MEAN_SOLAR_DEG_PER_DAY = 360 / 365.242189

const DEFAULT_TAIWAN_LATITUDE = 25.033
const DEFAULT_TAIWAN_LONGITUDE = 121.5654
const DEFAULT_WEATHER_TIMEOUT_MS = 2000

export type SeasonLabelZh = "春" | "夏" | "秋" | "冬"

interface SolarTermDef {
  name: string
  longitudeDeg: number
  season: SeasonLabelZh
  vibe: string
}

// 嚴格遵守設計鐵律：所有節氣氛圍描寫僅作輕鬆溫暖的陪伴開場，不含任何要求或提醒長輩做事的語氣。
export const SOLAR_TERMS: readonly SolarTermDef[] = [
  {
    name: "春分",
    longitudeDeg: 0,
    season: "春",
    vibe: "春分這天白天和夜晚一樣長，台灣的天氣通常不冷不熱挺舒服"
  },
  {
    name: "清明",
    longitudeDeg: 15,
    season: "春",
    vibe: "清明前後雨氣較多，下過一陣雨後空氣清清爽爽的"
  },
  {
    name: "穀雨",
    longitudeDeg: 30,
    season: "春",
    vibe: "穀雨時節雨水豐潤，窗外的花草長得特別有精神"
  },
  {
    name: "立夏",
    longitudeDeg: 45,
    season: "夏",
    vibe: "立夏到了，白天的陽光變得亮堂堂的，慢慢有了初夏的味道"
  },
  {
    name: "小滿",
    longitudeDeg: 60,
    season: "夏",
    vibe: "小滿時節天氣漸漸暖熱，午後偶爾會有一陣小雨"
  },
  {
    name: "芒種",
    longitudeDeg: 75,
    season: "夏",
    vibe: "芒種前後初夏氣息漸濃，傍晚起風時感覺特別舒服"
  },
  {
    name: "夏至",
    longitudeDeg: 90,
    season: "夏",
    vibe: "夏至是一年裡白天最長的日子，太陽公公要忙到很晚才下山"
  },
  {
    name: "小暑",
    longitudeDeg: 105,
    season: "夏",
    vibe: "小暑時節天氣漸漸熱起來，待在陰涼的屋裡喝口茶挺愜意的"
  },
  {
    name: "大暑",
    longitudeDeg: 120,
    season: "夏",
    vibe: "大暑是一年裡最有夏味的日子，午後常有一場痛快的西北雨"
  },
  {
    name: "立秋",
    longitudeDeg: 135,
    season: "秋",
    vibe: "立秋到了，白天還是暖烘烘的，不過早晚的風偶爾會帶點溫柔"
  },
  {
    name: "處暑",
    longitudeDeg: 150,
    season: "秋",
    vibe: "處暑前後暑氣慢慢收起來，黃昏的天空常常特別好看"
  },
  {
    name: "白露",
    longitudeDeg: 165,
    season: "秋",
    vibe: "白露時節早晚多了一份清爽的涼意，一年裡很舒服的時候慢慢來了"
  },
  {
    name: "秋分",
    longitudeDeg: 180,
    season: "秋",
    vibe: "秋分這天晝夜一樣長，微風涼涼的讓人覺得心裡很平靜"
  },
  {
    name: "寒露",
    longitudeDeg: 195,
    season: "秋",
    vibe: "寒露時節早晚涼意更明顯，陽光灑進屋裡暖洋洋的很好看"
  },
  {
    name: "霜降",
    longitudeDeg: 210,
    season: "秋",
    vibe: "霜降是秋天最後一個節氣，早晚微涼，很有秋末的寧靜味道"
  },
  {
    name: "立冬",
    longitudeDeg: 225,
    season: "冬",
    vibe: "立冬到了，空氣裡開始有冬天的氣息，聞起來特別清新"
  },
  {
    name: "小雪",
    longitudeDeg: 240,
    season: "冬",
    vibe: "小雪時節台灣的早晚涼涼的，正是喝杯熱茶聊天的好時候"
  },
  {
    name: "大雪",
    longitudeDeg: 255,
    season: "冬",
    vibe: "大雪前後天氣轉涼，待在暖暖的家裡聽點輕柔的聲音很自在"
  },
  {
    name: "冬至",
    longitudeDeg: 270,
    season: "冬",
    vibe: "冬至是一年裡夜最長的日子，屋裡亮著燈、暖暖的特別安心"
  },
  {
    name: "小寒",
    longitudeDeg: 285,
    season: "冬",
    vibe: "小寒時節風吹起來涼涼的，屋裡暖呼呼的特別自在"
  },
  {
    name: "大寒",
    longitudeDeg: 300,
    season: "冬",
    vibe: "大寒是一年裡最有冬味的日子，待在溫暖的屋裡很舒服"
  },
  {
    name: "立春",
    longitudeDeg: 315,
    season: "春",
    vibe: "立春到了，雖然早晚還是涼涼的，陽光裡已經多了一點春天的氣息"
  },
  {
    name: "雨水",
    longitudeDeg: 330,
    season: "春",
    vibe: "雨水前後空氣濕潤潤的，窗外的草木也慢慢換上新綠"
  },
  {
    name: "驚蟄",
    longitudeDeg: 345,
    season: "春",
    vibe: "驚蟄時節氣溫慢慢回暖，午後常有柔和的風吹過"
  }
] as const

export interface SolarTermInfo {
  name: string
  season: SeasonLabelZh
  isExactDay: boolean
  daysSince: number
  daysUntilNext: number
  nextName: string
  label: string
  vibe: string
}

export interface TaiwanWeatherSummary {
  temperatureC: number
  apparentTemperatureC: number | null
  weatherCode: number
  conditionLabel: string
  feelLabel: string
  atmosphereLine: string
}

export interface SeasonalOpenerContext {
  solarTerm: SolarTermInfo
  weather: TaiwanWeatherSummary | null
  // 給 LLM prompt 讀的精簡情境文字，不含命令或提醒語氣。
  promptContext: string
  // 給無 API Key / 模型退回罐頭句使用的自然開場短句。
  openerPrefix: string
}

export interface WeatherFetchOptions {
  latitude?: number
  longitude?: number
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

export interface SeasonalOpenerOptions extends WeatherFetchOptions {
  now?: Date
  includeWeather?: boolean
}

const normalizeDeg = (deg: number): number => ((deg % 360) + 360) % 360

const signedAngleDiff = (targetDeg: number, currentDeg: number): number => {
  const diff = normalizeDeg(targetDeg - currentDeg)
  return diff > 180 ? diff - 360 : diff
}

// 採 Jean Meeus《Astronomical Algorithms》第 25 章低精度太陽視黃經公式：
// 零外部依賴且跨百年誤差僅十數分鐘，避免寫死年份查表造成 ±1 天偏移或過期失效。
const solarApparentLongitudeDeg = (utcMs: number): number => {
  const jd = utcMs / MS_PER_DAY + 2440587.5
  const t = (jd - 2451545.0) / 36525
  const l0 = 280.46646 + 36000.76983 * t + 0.0003032 * t * t
  const m = 357.52911 + 35999.05029 * t - 0.0001537 * t * t
  const mRad = m * DEG_TO_RAD
  const c =
    (1.914602 - 0.004817 * t - 0.000014 * t * t) * Math.sin(mRad) +
    (0.019993 - 0.000101 * t) * Math.sin(2 * mRad) +
    0.000289 * Math.sin(3 * mRad)
  const trueLon = l0 + c
  const omega = 125.04 - 1934.136 * t
  return normalizeDeg(trueLon - 0.00569 - 0.00478 * Math.sin(omega * DEG_TO_RAD))
}

const findSolarTermUtcMs = (year: number, longitudeDeg: number): number => {
  const jan1UtcMs = Date.UTC(year, 0, 1, 0, 0, 0)
  // 每年 1/1 太陽黃經約 280°，以此估算初值可確保所有 24 節氣都收斂於該公曆年內。
  let guessMs = jan1UtcMs + (normalizeDeg(longitudeDeg - 280) / MEAN_SOLAR_DEG_PER_DAY) * MS_PER_DAY
  for (let i = 0; i < 8; i++) {
    const diffDeg = signedAngleDiff(longitudeDeg, solarApparentLongitudeDeg(guessMs))
    guessMs += (diffDeg / MEAN_SOLAR_DEG_PER_DAY) * MS_PER_DAY
    if (Math.abs(diffDeg) < 1e-5) break
  }
  return guessMs
}

const taipeiDateOrdinalFromUtcMs = (utcMs: number): number => {
  const shifted = new Date(utcMs + TAIPEI_OFFSET_MS)
  return Math.floor(
    Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) / MS_PER_DAY
  )
}

const parseDateOrdinal = (dateStr: string): number => {
  const [y, m, d] = dateStr.split("-").map(Number)
  return Math.floor(Date.UTC(y!, m! - 1, d!) / MS_PER_DAY)
}

interface SolarTermOccurrence {
  term: SolarTermDef
  dayOrdinal: number
}

// 計算台北時區當日所處與即將到來的 24 節氣；同時掃描前後一年以正確處理 12 月下旬與 1 月初跨年邊界。
export const getSolarTermInfo = (date: Date = new Date()): SolarTermInfo => {
  const todayStr = todayDateStr(date)
  const todayOrdinal = parseDateOrdinal(todayStr)
  const taipeiYear = Number(todayStr.slice(0, 4))

  const occurrences: SolarTermOccurrence[] = []
  for (const year of [taipeiYear - 1, taipeiYear, taipeiYear + 1]) {
    for (const term of SOLAR_TERMS) {
      occurrences.push({
        term,
        dayOrdinal: taipeiDateOrdinalFromUtcMs(findSolarTermUtcMs(year, term.longitudeDeg))
      })
    }
  }
  occurrences.sort((a, b) => a.dayOrdinal - b.dayOrdinal)

  let current = occurrences[0]!
  let next = occurrences[occurrences.length - 1]!
  for (const occ of occurrences) {
    if (occ.dayOrdinal <= todayOrdinal) {
      current = occ
    } else {
      next = occ
      break
    }
  }

  const daysSince = todayOrdinal - current.dayOrdinal
  const daysUntilNext = next.dayOrdinal - todayOrdinal
  const isExactDay = daysSince === 0

  let label = `正值${current.term.name}時節`
  if (isExactDay) {
    label = `今天正好是${current.term.name}`
  } else if (daysUntilNext === 1) {
    label = `明天就是${next.term.name}`
  } else if (daysUntilNext === 2) {
    label = `再兩天就是${next.term.name}`
  } else if (daysSince <= 2) {
    label = `這兩天正是${current.term.name}前後`
  }

  return {
    name: current.term.name,
    season: current.term.season,
    isExactDay,
    daysSince,
    daysUntilNext,
    nextName: next.term.name,
    label,
    vibe: daysUntilNext <= 2 && !isExactDay ? next.term.vibe : current.term.vibe
  }
}

type WeatherKind =
  | "sunny"
  | "partly_cloudy"
  | "cloudy"
  | "fog"
  | "drizzle"
  | "rain"
  | "heavy_rain"
  | "thunderstorm"
  | "other"

const classifyWeatherCode = (code: number): { kind: WeatherKind; conditionLabel: string } => {
  if (code === 0) return { kind: "sunny", conditionLabel: "晴朗" }
  if (code === 1 || code === 2) return { kind: "partly_cloudy", conditionLabel: "晴時多雲" }
  if (code === 3) return { kind: "cloudy", conditionLabel: "陰天" }
  if (code === 45 || code === 48) return { kind: "fog", conditionLabel: "有點起霧" }
  if (code === 51 || code === 53 || code === 55 || code === 56 || code === 57) {
    return { kind: "drizzle", conditionLabel: "下著毛毛雨" }
  }
  if (code === 61 || code === 63 || code === 80 || code === 81) {
    return { kind: "rain", conditionLabel: "飄著小雨" }
  }
  if (code === 65 || code === 66 || code === 67 || code === 82) {
    return { kind: "heavy_rain", conditionLabel: "雨勢偏大" }
  }
  if (code === 95 || code === 96 || code === 99) {
    return { kind: "thunderstorm", conditionLabel: "有陣雷雨" }
  }
  return { kind: "other", conditionLabel: "天氣平穩" }
}

const describeTemperatureFeel = (temperatureC: number): string => {
  if (temperatureC < 14) return "冷涼有冬味"
  if (temperatureC < 19) return "涼涼的"
  if (temperatureC < 25) return "溫和舒爽"
  if (temperatureC < 30) return "微暖"
  if (temperatureC < 34) return "有點悶熱"
  return "熱呼呼的"
}

// 嚴格遵守「永不要求長輩做事」鐵律：純粹描繪環境與自在陪伴，不含提醒或催促詞彙。
export const buildWeatherAtmosphereLine = (weatherCode: number, temperatureC: number): string => {
  const { kind } = classifyWeatherCode(weatherCode)
  if (kind === "drizzle") return "外面下著毛毛雨，待在家裡喝杯熱茶很舒服"
  if (kind === "rain") return "外面正飄著小雨，聽著雨聲在屋裡歇著很愜意"
  if (kind === "heavy_rain") return "外面雨勢比較大，待在乾爽的屋裡特別安心"
  if (kind === "thunderstorm") return "外面有陣雷雨，屋裡安安靜靜的特別舒服"
  if (kind === "fog") return "外面有點起霧、白茫茫的，看起來很有詩意"
  if (temperatureC < 14) return "外面很有冬天的涼意，屋裡暖暖的特別自在"
  if (temperatureC < 19) return "外面空氣涼涼的，待在室內舒舒服服的"
  if (temperatureC >= 30) return "外面熱呼呼的，在陰涼的屋裡歇會兒挺愜意"
  if (kind === "sunny") return "外面陽光亮亮的，從窗邊看出去心情也跟著開朗"
  if (kind === "partly_cloudy") return "外面晴時多雲、風也溫和，是讓人覺得輕鬆的天氣"
  if (kind === "cloudy") return "外面天色陰陰柔柔的，不刺眼很舒服"
  return "外面氣溫溫和舒爽，是讓人覺得自在的天氣"
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

const parseOpenMeteoSummary = (payload: unknown): TaiwanWeatherSummary | null => {
  if (!isRecord(payload) || !isRecord(payload.current)) return null
  const current = payload.current
  const temperature = current.temperature_2m
  const weatherCode = current.weather_code
  if (typeof temperature !== "number" || !Number.isFinite(temperature)) return null
  if (typeof weatherCode !== "number" || !Number.isFinite(weatherCode)) return null

  const apparent =
    typeof current.apparent_temperature === "number" &&
    Number.isFinite(current.apparent_temperature)
      ? Math.round(current.apparent_temperature)
      : null
  const roundedTemp = Math.round(temperature)
  const { conditionLabel } = classifyWeatherCode(weatherCode)

  return {
    temperatureC: roundedTemp,
    apparentTemperatureC: apparent,
    weatherCode,
    conditionLabel,
    feelLabel: describeTemperatureFeel(roundedTemp),
    atmosphereLine: buildWeatherAtmosphereLine(weatherCode, roundedTemp)
  }
}

const isAbortError = (err: unknown): boolean => isRecord(err) && err.name === "AbortError"

// 以免費免 API Key 的 Open-Meteo 輕量取得台灣天氣概況；設短 timeout 且任何異常都靜默退回 null，絕不阻擋推播。
export const fetchTaiwanWeatherSummary = async (
  options: WeatherFetchOptions = {}
): Promise<TaiwanWeatherSummary | null> => {
  const latitude = options.latitude ?? DEFAULT_TAIWAN_LATITUDE
  const longitude = options.longitude ?? DEFAULT_TAIWAN_LONGITUDE
  const timeoutMs = options.timeoutMs ?? DEFAULT_WEATHER_TIMEOUT_MS
  const fetchImpl = options.fetchImpl ?? fetch

  const url =
    `https://api.open-meteo.com/v1/forecast` +
    `?latitude=${encodeURIComponent(String(latitude))}` +
    `&longitude=${encodeURIComponent(String(longitude))}` +
    `&current=temperature_2m,apparent_temperature,weather_code` +
    `&timezone=Asia%2FTaipei`

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const res = await fetchImpl(url, { signal: controller.signal })
    if (!res.ok) {
      safeLog({ type: "weather_fetch_skipped", detail: `http_${res.status}` })
      return null
    }
    const payload: unknown = await res.json()
    const parsed = parseOpenMeteoSummary(payload)
    if (!parsed) {
      safeLog({ type: "weather_fetch_skipped", detail: "invalid_payload" })
      return null
    }
    return parsed
  } catch (err) {
    safeLog({
      type: "weather_fetch_skipped",
      detail: isAbortError(err) ? "timeout" : "network_error"
    })
    return null
  } finally {
    clearTimeout(timer)
  }
}

// 組合節氣與台灣天氣開場情境；天氣查詢失敗或停用時自然退回純節氣，絕不拋出例外。
export const buildSeasonalOpenerContext = async (
  options: SeasonalOpenerOptions = {}
): Promise<SeasonalOpenerContext> => {
  const solarTerm = getSolarTermInfo(options.now)
  const weather = options.includeWeather === false ? null : await fetchTaiwanWeatherSummary(options)

  if (weather) {
    const promptContext = [
      `節氣與季節：${solarTerm.label}（${solarTerm.season}季），${solarTerm.vibe}。`,
      `目前台灣天氣概況：${weather.conditionLabel}、約 ${weather.temperatureC}°C（${weather.feelLabel}）。氛圍參考：「${weather.atmosphereLine}」。`
    ].join("\n")
    return {
      solarTerm,
      weather,
      promptContext,
      openerPrefix: `${weather.atmosphereLine}。`
    }
  }

  return {
    solarTerm,
    weather: null,
    promptContext: `節氣與季節：${solarTerm.label}（${solarTerm.season}季），${solarTerm.vibe}。`,
    openerPrefix: `${solarTerm.label}，${solarTerm.vibe}。`
  }
}
