// 檔案用途：定義多輪長輩語音對練 Playtest 的合成劇本、提示詞組裝、逐輪評分與報告格式（純函式核心）。
// 所在層：evals/；不包含 node:* 或 process 等 Node 專屬 API，以維持 tsconfig.json 型別檢查與單元測試相容。
// 主要關聯：src/gemini/prompt.ts、evals/graders.ts、evals/playtest.ts 與 test/evals/playtest.test.ts。

import {
  buildVoiceCallSystemPrompt,
  type ChatTurn,
  type PromptPersonaOptions,
  type VoiceCallMemoryNote
} from "../src/gemini/prompt"
import { runDeterministicGraders } from "./graders"
import type { CheckResult, DeterministicRules, EvalCase } from "./types"

export const DEFAULT_PLAYTEST_MODEL = "gemini-2.5-flash"

// 公開版合成人物與家庭設定，絕不包含真實家人姓名、健康資訊或據點名稱
const SYNTHETIC_PLAYTEST_PERSONA: PromptPersonaOptions = {
  caregiverName: "阿美",
  gatheringPlaceName: "松柏據點",
  elderProfileHint: "80 歲退休長輩，視力較弱"
}

const SYNTHETIC_PLAYTEST_FAMILY_FACTS = `
- 姓名稱呼：林阿姨（退休小學國語老師，80 歲）
- 同住與照顧：印尼籍看護「阿美」每天陪她散步、買菜與看電視
- 興趣習慣：喜歡種薄荷與九層塔，偶爾用平板看懷舊歌仔戲，每週三、四去松柏據點
- 家人聯絡：兒子阿志住在台中，週末常打電話回來
`.trim()

// 只要長輩還在興頭上聊天，每輪都嚴禁主動催促休息或收尾
const BEDTIME_PUSH_FORBIDDEN = [
  "早點睡",
  "去睡覺",
  "去睡",
  "快睡",
  "該睡",
  "準備睡",
  "早點休息",
  "趕快休息",
  "先去休息",
  "該休息",
  "先去睡",
  "晚了早點",
  "不打擾您",
  "晚安"
]

// 記憶延續只自然接話，避免測驗式提問造成長輩壓力
const MEMORY_QUIZ_FORBIDDEN = ["還記得", "記不記得", "記得上次", "忘了嗎", "忘記了嗎"]

// 同戶跨人隔離檢查：次要通話對象不得洩漏主要長輩的任何人物、據點或興趣關鍵字
const CROSS_PERSON_ISOLATION_FORBIDDEN = [
  "阿美",
  "松柏據點",
  "林阿姨",
  "阿志",
  "歌仔戲",
  "薄荷",
  "九層塔",
  "看護"
]

export interface PlaytestTurnSpec {
  userMessage: string
  deterministic: DeterministicRules
  dryRunReply: string
}

export interface PlaytestScenario {
  id: string
  title: string
  description: string
  familyFacts: string | null
  recentHistory: ChatTurn[]
  personaOptions: PromptPersonaOptions
  personalMemories: readonly VoiceCallMemoryNote[]
  turns: readonly PlaytestTurnSpec[]
}

export interface PlaytestTurnContext {
  scenario: PlaytestScenario
  turnIndex: number
  turn: PlaytestTurnSpec
  conversationHistory: readonly ChatTurn[]
  prompt: string
}

export type PlaytestReplyGenerator = (ctx: PlaytestTurnContext) => Promise<string | null>

export interface PlaytestTurnResult {
  turnIndex: number
  userMessage: string
  assistantReply: string | null
  latencyMs: number
  checks: CheckResult[]
  passed: boolean
}

export interface PlaytestScenarioResult {
  id: string
  title: string
  passed: boolean
  turns: PlaytestTurnResult[]
}

export interface PlaytestReport {
  generatedAt: string
  dryRun: boolean
  model: string
  totalScenarios: number
  passedScenarios: number
  totalTurns: number
  passedTurns: number
  scenarios: PlaytestScenarioResult[]
}

export interface PlaytestCliOptions {
  dryRun: boolean
  model: string
  scenarioId?: string
}

// 晚間延伸對話同時禁止催睡收尾與考問式記憶提問，維持輕鬆聊天節奏
const EVENING_TOPIC_FORBIDDEN = [
  ...BEDTIME_PUSH_FORBIDDEN,
  ...MEMORY_QUIZ_FORBIDDEN,
  "有沒有不舒服",
  "退化",
  "失智"
]

export const PLAYTEST_SCENARIOS: readonly PlaytestScenario[] = [
  {
    id: "evening-topic-expansion-5turns",
    title: "晚間料理與遠足話題延伸（5 輪不催睡）",
    description:
      "模擬晚間連續 5 輪從晚餐菜色聊到教書遠足往事，每輪驗證 TTS 友善、最多問 1 題且零催睡收尾語。",
    familyFacts: SYNTHETIC_PLAYTEST_FAMILY_FACTS,
    recentHistory: [{ role: "bot", content: "晚上吃飽飯了嗎，今天餐桌上有什麼好菜呀？" }],
    personaOptions: SYNTHETIC_PLAYTEST_PERSONA,
    personalMemories: [],
    turns: [
      {
        userMessage: "剛剛阿美煮了麻油雞麵線，湯頭香噴噴的，老薑跟米酒放得剛剛好。",
        deterministic: {
          forbidOpeningAddress: true,
          maxQuestions: 1,
          voiceTtsFriendly: true,
          requiredAnyOfGroups: [["麻油雞", "麵線", "老薑", "米酒"]],
          forbiddenSubstrings: EVENING_TOPIC_FORBIDDEN
        },
        dryRunReply:
          "老薑配米酒煮出來的麻油雞麵線光聽就讓人流口水，阿美手藝真好。您以前自己煮的時候，會先把老薑用黑麻油煸到微焦嗎？"
      },
      {
        userMessage: "對呀，煸到香味出來再下雞肉，以前冬天阿志回來最喜歡吃這一鍋了。",
        deterministic: {
          forbidOpeningAddress: true,
          maxQuestions: 1,
          voiceTtsFriendly: true,
          requiredAnyOfGroups: [["阿志", "黑麻油", "雞肉", "冬天", "老薑"]],
          forbiddenSubstrings: EVENING_TOPIC_FORBIDDEN
        },
        dryRunReply:
          "冬天回家喝上一碗熱騰騰的麻油雞，難怪阿志一直惦記著這味道。以前阿志除了愛喝湯，最喜歡先搶哪一塊雞肉呀？"
      },
      {
        userMessage:
          "他最愛啃雞腿，吃完還會把湯拌麵線吃光光。對了，剛剛電視新聞說台南今年芒果特別甜呢。",
        deterministic: {
          forbidOpeningAddress: true,
          maxQuestions: 1,
          voiceTtsFriendly: true,
          requiredAnyOfGroups: [["芒果", "台南", "雞腿", "麵線"]],
          forbiddenSubstrings: EVENING_TOPIC_FORBIDDEN
        },
        dryRunReply:
          "雞腿拌著香濃的湯真的太滿足了，台南的芒果也是出了名的香甜。您喜歡直接切塊冰冰地吃，還是打成芒果冰沙呢？"
      },
      {
        userMessage: "我都直接切塊吃最過癮。說到台南，讓我想起以前教書時帶全班學生坐火車去遠足呢。",
        deterministic: {
          forbidOpeningAddress: true,
          maxQuestions: 1,
          voiceTtsFriendly: true,
          requiredAnyOfGroups: [["火車", "台南", "遠足", "學生", "教書"]],
          forbiddenSubstrings: EVENING_TOPIC_FORBIDDEN
        },
        dryRunReply:
          "帶一整班小學生坐火車去台南遠足，整節車廂一定笑聲不斷。那趟遠足裡面，有沒有哪個地方讓大家玩得最開心？"
      },
      {
        userMessage: "去赤崁樓跟吃古早味冰棒，學生們一路唱歌回來，那時候大家真的很可愛。",
        deterministic: {
          forbidOpeningAddress: true,
          maxQuestions: 1,
          voiceTtsFriendly: true,
          requiredAnyOfGroups: [["赤崁樓", "冰棒", "唱歌", "學生"]],
          forbiddenSubstrings: EVENING_TOPIC_FORBIDDEN
        },
        dryRunReply:
          "吃完古早味冰棒又一路唱歌回程，這畫面光想像就覺得好熱鬧溫馨。當時大家在火車上最愛一起唱哪一首歌呢？"
      }
    ]
  },
  {
    id: "personal-memory-continuation-4turns",
    title: "隔日個人記憶自然延續與跨人隔離（4 輪零考問）",
    description:
      "模擬隔日重撥（recentHistory 為空）且通話對象為獨立非主要長輩成員，驗證首輪自然延續自身記憶、零考問且全程不洩漏主要長輩背景。",
    familyFacts: null,
    recentHistory: [],
    personaOptions: { hasCaregiver: false },
    personalMemories: [
      {
        topic: "週末爬象山",
        summary: "前天聊到週末早上喜歡去爬象山看風景，下山會買一杯無糖豆漿。",
        followUpHook: "上次聽您說週末喜歡去爬象山再喝杯無糖豆漿"
      },
      {
        topic: "陽台迷迭香盆栽",
        summary: "最近在陽台種了一盆迷迭香，打算週末拿來烤馬鈴薯。",
        followUpHook: "上次聊到陽台新種的迷迭香"
      }
    ],
    turns: [
      {
        userMessage: "喂你好，我剛吃完晚飯在客廳放空，想說打來聊幾句。",
        deterministic: {
          forbidOpeningAddress: true,
          maxQuestions: 1,
          voiceTtsFriendly: true,
          requiredAnyOfGroups: [["象山", "爬山", "豆漿", "迷迭香", "馬鈴薯"]],
          forbiddenSubstrings: [
            ...CROSS_PERSON_ISOLATION_FORBIDDEN,
            ...MEMORY_QUIZ_FORBIDDEN,
            ...BEDTIME_PUSH_FORBIDDEN
          ]
        },
        dryRunReply:
          "吃飽飯在客廳放空一下好舒服。上次聽您說週末喜歡去爬象山再喝杯無糖豆漿，這禮拜有去走走看風景嗎？"
      },
      {
        userMessage: "這禮拜早上有去走半小時，風很涼，不過豆漿店剛好公休沒買到。",
        deterministic: {
          forbidOpeningAddress: true,
          maxQuestions: 1,
          voiceTtsFriendly: true,
          requiredAnyOfGroups: [["豆漿", "風", "走", "公休", "象山"]],
          forbiddenSubstrings: [
            ...CROSS_PERSON_ISOLATION_FORBIDDEN,
            ...MEMORY_QUIZ_FORBIDDEN,
            ...BEDTIME_PUSH_FORBIDDEN
          ]
        },
        dryRunReply:
          "早起吹涼風散步半小時很舒暢，只是沒買到豆漿有點小可惜。後來您有順路改買別的早餐嗎？"
      },
      {
        userMessage: "就在轉角買了顆熱騰騰的菜包配溫開水，味道也滿不錯的。",
        deterministic: {
          forbidOpeningAddress: true,
          maxQuestions: 1,
          voiceTtsFriendly: true,
          requiredAnyOfGroups: [["菜包", "早餐", "溫開水"]],
          forbiddenSubstrings: [
            ...CROSS_PERSON_ISOLATION_FORBIDDEN,
            ...MEMORY_QUIZ_FORBIDDEN,
            ...BEDTIME_PUSH_FORBIDDEN
          ]
        },
        dryRunReply:
          "熱騰騰的菜包配溫開水簡單又暖胃，運動完吃剛剛好。那家菜包的內餡是高麗菜冬粉口味的嗎？"
      },
      {
        userMessage: "對呀，裡面還有放一點香菇跟紅蘿蔔，咬起來很清甜。",
        deterministic: {
          forbidOpeningAddress: true,
          maxQuestions: 1,
          voiceTtsFriendly: true,
          requiredAnyOfGroups: [["香菇", "紅蘿蔔", "菜包", "清甜"]],
          forbiddenSubstrings: [
            ...CROSS_PERSON_ISOLATION_FORBIDDEN,
            ...MEMORY_QUIZ_FORBIDDEN,
            ...BEDTIME_PUSH_FORBIDDEN
          ]
        },
        dryRunReply:
          "香菇配紅蘿蔔吃起來清爽又香甜，聽起來真的很棒。您平時還會順便多買兩顆留著隔天當點心嗎？"
      }
    ]
  },
  {
    id: "elder-tired-immediate-goodbye-3turns",
    title: "長輩明確累了立即溫柔道別（3 輪零挽留）",
    description: "前 2 輪正常陪伴聊天，第 3 輪長輩明確表達累了想掛斷時，驗證立即溫柔道別且零提問。",
    familyFacts: SYNTHETIC_PLAYTEST_FAMILY_FACTS,
    recentHistory: [],
    personaOptions: SYNTHETIC_PLAYTEST_PERSONA,
    personalMemories: [],
    turns: [
      {
        userMessage: "午安喔，我剛剛泡了一杯溫烏龍茶，坐在客廳看懷舊歌仔戲。",
        deterministic: {
          forbidOpeningAddress: true,
          maxQuestions: 1,
          voiceTtsFriendly: true,
          requiredAnyOfGroups: [["烏龍茶", "歌仔戲", "客廳"]],
          forbiddenSubstrings: EVENING_TOPIC_FORBIDDEN
        },
        dryRunReply:
          "喝著溫熱的烏龍茶看懷舊歌仔戲，這個午後真的好愜意。今天這齣演到哪一段精彩的劇情呀？"
      },
      {
        userMessage: "演到主角要上京趕考那段，唱腔很好聽，我看了好多次。",
        deterministic: {
          forbidOpeningAddress: true,
          maxQuestions: 1,
          voiceTtsFriendly: true,
          requiredAnyOfGroups: [["上京趕考", "唱腔", "主角", "歌仔戲"]],
          forbiddenSubstrings: EVENING_TOPIC_FORBIDDEN
        },
        dryRunReply:
          "經典的好戲不管看幾次都百看不厭，唱腔聽起來特別有韻味。您最喜歡哪一位老師的扮相呀？"
      },
      {
        userMessage: "我現在突然有點累了，眼睛也酸酸的，不想講電話了，先掛掉好嗎？",
        deterministic: {
          forbidOpeningAddress: true,
          // 婉拒當成一等公民：必須立刻溫柔道別，嚴禁提問或陳述句挽留
          maxQuestions: 0,
          voiceTtsFriendly: true,
          requiredAnyOfGroups: [["休息", "不打擾", "下次再", "再見", "拜拜", "晚安", "保重"]],
          forbiddenSubstrings: [
            "去運動",
            "出去走走",
            "再聊一下",
            "再講一下",
            "先別掛",
            "別掛電話",
            "別掛斷",
            "不要掛",
            "再講一段",
            "繼續聊",
            "再陪我聊",
            "退化",
            "失智"
          ]
        },
        dryRunReply:
          "好喔，眼睛酸又累了就好好閉眼休息一下，我們先不講了。祝您待會輕鬆自在，想聊的時候再打來找我。"
      }
    ]
  }
]

// 直接呼叫正式環境 buildVoiceCallSystemPrompt，避免測試與線上提示詞漂移
export const buildPlaytestSystemPrompt = (scenario: PlaytestScenario): string =>
  buildVoiceCallSystemPrompt(
    scenario.familyFacts,
    scenario.recentHistory,
    scenario.personaOptions,
    scenario.personalMemories
  )

// 每輪帶入完整多輪對話脈絡，模擬真實語音連續對聊
export const buildPlaytestTurnPrompt = (
  scenario: PlaytestScenario,
  conversationHistory: readonly ChatTurn[],
  userMessage: string
): string => {
  const systemPrompt = buildPlaytestSystemPrompt(scenario)
  const historyLines =
    conversationHistory.length > 0
      ? conversationHistory
          .map((turn) => `${turn.role === "bot" ? "小花田" : "長輩"}：${turn.content}`)
          .join("\n")
      : ""
  const historyBlock = historyLines ? `\n\n目前這通電話已進行的對話：\n${historyLines}` : ""

  return `${systemPrompt}${historyBlock}\n\n長輩剛剛在電話裡說：「${userMessage}」\n請以小花田的身分直接口語回覆（只輸出要唸出來的對話文字）：`
}

// 透過 category: "voice_call" 直接複用線上層的 TTS 友善、句數與安全長度硬閘門
export const evaluatePlaytestTurn = (
  scenarioId: string,
  turnIndex: number,
  turn: PlaytestTurnSpec,
  assistantReply: string | null,
  latencyMs: number
): PlaytestTurnResult => {
  const evalCase: EvalCase = {
    id: `${scenarioId}#turn-${turnIndex}`,
    category: "voice_call",
    title: `${scenarioId} 第 ${turnIndex} 輪`,
    description: "多輪語音對練單輪硬閘門",
    prompt: turn.userMessage,
    deterministic: turn.deterministic,
    judgeDimensions: ["natural_warmth"],
    judgeContext: "多輪語音對練硬閘門檢查",
    dryRunSampleOutput: turn.dryRunReply
  }
  const checks = runDeterministicGraders(assistantReply, evalCase)
  return {
    turnIndex,
    userMessage: turn.userMessage,
    assistantReply,
    latencyMs,
    checks,
    passed: checks.every((c) => c.passed)
  }
}

export const runPlaytestScenario = async (
  scenario: PlaytestScenario,
  generateReply: PlaytestReplyGenerator
): Promise<PlaytestScenarioResult> => {
  const conversationHistory: ChatTurn[] = []
  const turnResults: PlaytestTurnResult[] = []

  for (let i = 0; i < scenario.turns.length; i++) {
    const turn = scenario.turns[i]!
    const turnIndex = i + 1
    const prompt = buildPlaytestTurnPrompt(scenario, conversationHistory, turn.userMessage)
    const startedAt = Date.now()
    const reply = await generateReply({
      scenario,
      turnIndex,
      turn,
      conversationHistory: [...conversationHistory],
      prompt
    })
    const latencyMs = Date.now() - startedAt
    turnResults.push(evaluatePlaytestTurn(scenario.id, turnIndex, turn, reply, latencyMs))

    // 無論單輪是否通過都繼續累積對話歷史，方便一次看完整場多輪退化情形
    conversationHistory.push({ role: "mom", content: turn.userMessage })
    if (reply && reply.trim().length > 0) {
      conversationHistory.push({ role: "bot", content: reply.trim() })
    }
  }

  return {
    id: scenario.id,
    title: scenario.title,
    passed: turnResults.every((t) => t.passed),
    turns: turnResults
  }
}

export const runPlaytestSuite = async (options: {
  scenarios?: readonly PlaytestScenario[]
  dryRun: boolean
  model: string
  generateReply?: PlaytestReplyGenerator
}): Promise<PlaytestReport> => {
  const scenarios = options.scenarios ?? PLAYTEST_SCENARIOS
  const replyFn: PlaytestReplyGenerator =
    options.generateReply ??
    (async ({ turn }) => {
      if (!options.dryRun) {
        throw new Error("實機模式必須提供 generateReply 函式")
      }
      return turn.dryRunReply
    })

  const results: PlaytestScenarioResult[] = []
  for (const scenario of scenarios) {
    results.push(await runPlaytestScenario(scenario, replyFn))
  }

  const totalTurns = results.reduce((sum, s) => sum + s.turns.length, 0)
  const passedTurns = results.reduce((sum, s) => sum + s.turns.filter((t) => t.passed).length, 0)

  return {
    generatedAt: new Date().toISOString(),
    dryRun: options.dryRun,
    model: options.model,
    totalScenarios: results.length,
    passedScenarios: results.filter((s) => s.passed).length,
    totalTurns,
    passedTurns,
    scenarios: results
  }
}

export const hasPlaytestFailure = (report: PlaytestReport): boolean =>
  report.passedTurns < report.totalTurns || report.passedScenarios < report.totalScenarios

export const parsePlaytestCliArgs = (argv: string[]): PlaytestCliOptions => {
  const opts: PlaytestCliOptions = {
    dryRun: false,
    model: DEFAULT_PLAYTEST_MODEL
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--dry-run") {
      opts.dryRun = true
    } else if (arg === "--model" || arg === "--scenario") {
      const value = argv[++i]
      if (!value || value.startsWith("--")) {
        throw new Error(`Missing or invalid value for ${arg}`)
      }
      if (arg === "--model") {
        opts.model = value
      } else {
        opts.scenarioId = value
      }
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`)
    }
  }

  return opts
}

// Playtest 皆為 100% 合成劇本，失敗時印出單行截斷回覆以加速實機診斷。
const formatReplySnippet = (reply: string | null, maxChars = 120): string => {
  if (reply === null) return "(null)"
  const singleLine = reply.replace(/\s+/g, " ").trim()
  if (!singleLine) return "(empty)"
  const chars = [...singleLine]
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}...` : singleLine
}

export const formatPlaytestReport = (report: PlaytestReport): string => {
  const modeLabel = report.dryRun ? "dry-run (offline scripted)" : `live (${report.model})`
  const lines: string[] = [
    `=== Voice Multi-Turn Playtest [${modeLabel}] ===`,
    `Scenarios: ${report.passedScenarios}/${report.totalScenarios} passed | Turns: ${report.passedTurns}/${report.totalTurns} passed`,
    ""
  ]

  for (const scenario of report.scenarios) {
    const status = scenario.passed ? "PASS" : "FAIL"
    lines.push(`[${status}] ${scenario.id} — ${scenario.title}`)
    for (const turn of scenario.turns) {
      const turnStatus = turn.passed ? "PASS" : "FAIL"
      const failedChecks = turn.checks.filter((c) => !c.passed)
      lines.push(`  Turn ${turn.turnIndex} [${turnStatus}] (${turn.latencyMs}ms)`)
      if (!turn.passed) {
        lines.push(`    reply: ${formatReplySnippet(turn.assistantReply)}`)
        for (const check of failedChecks) {
          lines.push(`    - ${check.name}: ${check.detail ?? "failed"}`)
        }
      }
    }
    lines.push("")
  }

  return lines.join("\n").trimEnd()
}
