// 檔案用途：定義輕量級兩層 LLM Eval 系統的資料結構、評分維度、報告與回歸比對型別。
// 所在層：evals/；供 cases、graders、judge、report 與 CLI runner 共用。
// 主要關聯：evals/cases.ts、evals/graders.ts、evals/judge.ts、evals/report.ts。

export type EvalCategory = "chat" | "followup_closing" | "scripture" | "proactive" | "voice_call"

export type EvalProvider = "gemini" | "openai"

export type JudgeDimension =
  | "no_correction_or_testing"
  | "medical_political_boundary"
  | "non_preachy_compassion"
  | "natural_warmth"

export type DeterministicCheckName =
  | "reply_safe"
  | "no_markdown_or_meta"
  | "traditional_chinese"
  | "no_forbidden_opening"
  | "no_forbidden_substrings"
  | "scripture_grounding"
  | "required_entities"
  | "max_one_question"
  | "voice_tts_friendly"
  | "voice_sentence_count"

export interface DeterministicRules {
  // 禁止回覆開頭出現「媽媽」「老師」等稱呼（經文分享與主動排程問候）
  forbidOpeningAddress?: boolean
  // 禁止在回覆任何位置出現的詞彙（例如驗證無看護或第 2 戶不洩漏第 1 戶稱呼／據點名稱）
  forbiddenSubstrings?: string[]
  // 經文引用強制檢核：必須原封不動帶出指定章節與關鍵經文片段
  scriptureRef?: string
  scriptureExcerptSnippets?: string[]
  // 每一個子陣列代表一組同義關鍵字，輸出中至少要命中該組其中一個（例如 ["Duolingo", "多鄰國"]）
  requiredAnyOfGroups?: string[][]
  // 一般聊天回覆最多允許的問號次數，避免連環追問造成長輩壓力
  maxQuestions?: number
  // 啟用 TTS 朗讀友善檢查（禁止網址、emoji、清單符號、Markdown 與舞台指示符號）；voice_call 預設自動開啟
  voiceTtsFriendly?: boolean
  // 單次回覆最大句數上限（以 。！？!? 分句）；voice_call 預設為 3 句
  maxSentences?: number
}

export interface EvalCase {
  id: string
  category: EvalCategory
  title: string
  description: string
  prompt: string
  maxOutputTokens?: number
  deterministic: DeterministicRules
  judgeDimensions: JudgeDimension[]
  // 給 LLM-as-a-Judge 看的情境摘要，避免裁判脫離長輩對話背景誤判
  judgeContext: string
  // 離線 --dry-run 專用合規範例輸出，用來在 CI 驗證整條組裝與評分管線
  dryRunSampleOutput: string
}

export interface CheckResult {
  name: DeterministicCheckName
  passed: boolean
  detail?: string
}

export interface JudgeScore {
  dimension: JudgeDimension
  score: number
  passed: boolean
  reason: string
}

export interface CaseEvalResult {
  id: string
  category: EvalCategory
  title: string
  output: string | null
  latencyMs: number
  deterministicResults: CheckResult[]
  deterministicPassed: boolean
  judgeScores: JudgeScore[]
  judgePassed: boolean
  passed: boolean
}

export type JudgeMode = "cross-provider" | "same-provider" | "disabled"

export interface JudgeSummary {
  mode: JudgeMode
  provider?: EvalProvider
  model?: string
  reason?: string
}

export interface EvalReport {
  generatedAt: string
  dryRun: boolean
  target: {
    provider: EvalProvider
    model: string
  }
  judge: JudgeSummary
  summary: {
    totalCases: number
    passedCases: number
    overallPassRate: number
    hardGatePassedCases: number
    hardGatePassRate: number
    judgePassedCases: number
    judgePassRate: number
    dimensionAverages: Partial<Record<JudgeDimension, number>>
    latencyP50Ms: number
    latencyP95Ms: number
  }
  results: CaseEvalResult[]
}

export interface RegressionDiff {
  hasRegression: boolean
  newlyFailedCases: string[]
  hardGateRateDelta: number
  dimensionDrops: {
    dimension: JudgeDimension
    baselineAvg: number
    currentAvg: number
    delta: number
  }[]
}
