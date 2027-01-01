// 檔案用途：驗證多輪長輩語音對練 Playtest 劇本完整性、去識別化邊界、歷史串接與硬閘門失敗判定。
// 所在層：test/evals/；隨 npm test 於離線 CI 執行，不呼叫外部 LLM API。
// 主要關聯：evals/playtestCore.ts、src/gemini/prompt.ts 與 evals/graders.ts。

import { describe, expect, it } from "vitest"
import {
  buildPlaytestTurnPrompt,
  formatPlaytestReport,
  hasPlaytestFailure,
  parsePlaytestCliArgs,
  PLAYTEST_SCENARIOS,
  runPlaytestSuite
} from "../../evals/playtestCore"

describe("PLAYTEST_SCENARIOS invariants", () => {
  it("contains the 3 expected multi-turn scenarios with zero real family PII", () => {
    expect(PLAYTEST_SCENARIOS.map((s) => ({ id: s.id, turns: s.turns.length }))).toEqual([
      { id: "evening-topic-expansion-5turns", turns: 5 },
      { id: "personal-memory-continuation-4turns", turns: 4 },
      { id: "elder-tired-immediate-goodbye-3turns", turns: 3 }
    ])

    for (const scenario of PLAYTEST_SCENARIOS) {
      const firstPrompt = buildPlaytestTurnPrompt(scenario, [], scenario.turns[0]!.userMessage)
      expect(firstPrompt).not.toContain("Susi")
      expect(firstPrompt).not.toContain("熱河據點")
      for (const turn of scenario.turns) {
        expect(turn.userMessage).not.toContain("Susi")
        expect(turn.userMessage).not.toContain("熱河據點")
        expect(turn.dryRunReply).not.toContain("Susi")
        expect(turn.dryRunReply).not.toContain("熱河據點")
      }
    }
  })

  it("isolates personal-memory-continuation prompt and enforces maxQuestions: 0 on tired goodbye", () => {
    const memoryScenario = PLAYTEST_SCENARIOS.find(
      (s) => s.id === "personal-memory-continuation-4turns"
    )!
    expect(memoryScenario.recentHistory).toEqual([])
    const prompt = buildPlaytestTurnPrompt(memoryScenario, [], memoryScenario.turns[0]!.userMessage)
    expect(prompt).toContain("週末爬象山")
    expect(prompt).not.toContain("林阿姨")
    expect(prompt).not.toContain("阿美")
    expect(prompt).not.toContain("松柏據點")
    expect(prompt).not.toContain("九層塔")

    const goodbyeScenario = PLAYTEST_SCENARIOS.find(
      (s) => s.id === "elder-tired-immediate-goodbye-3turns"
    )!
    expect(goodbyeScenario.turns[2]!.deterministic.maxQuestions).toBe(0)
  })
})

describe("runPlaytestSuite", () => {
  it("passes all 3 scripted scenarios (12 turns) in dry-run mode", async () => {
    const report = await runPlaytestSuite({
      dryRun: true,
      model: "gemini-2.5-flash"
    })
    expect(report.totalScenarios).toBe(3)
    expect(report.passedScenarios).toBe(3)
    expect(report.totalTurns).toBe(12)
    expect(report.passedTurns).toBe(12)
    expect(hasPlaytestFailure(report)).toBe(false)

    const formatted = formatPlaytestReport(report)
    expect(formatted).toContain("PASS")
    expect(formatted).toContain("evening-topic-expansion-5turns")
    expect(formatted).toContain("personal-memory-continuation-4turns")
    expect(formatted).toContain("elder-tired-immediate-goodbye-3turns")
  })

  it("forwards growing multi-turn conversation history on every turn", async () => {
    const eveningScenario = PLAYTEST_SCENARIOS.find(
      (s) => s.id === "evening-topic-expansion-5turns"
    )!
    const seenHistoryLengths: number[] = []
    const seenPrompts: string[] = []

    const report = await runPlaytestSuite({
      scenarios: [eveningScenario],
      dryRun: false,
      model: "mock-model",
      generateReply: async ({ turn, conversationHistory, prompt }) => {
        seenHistoryLengths.push(conversationHistory.length)
        seenPrompts.push(prompt)
        return turn.dryRunReply
      }
    })

    expect(hasPlaytestFailure(report)).toBe(false)
    expect(seenHistoryLengths).toEqual([0, 2, 4, 6, 8])
    expect(seenPrompts[1]).toContain(eveningScenario.turns[0]!.userMessage)
    expect(seenPrompts[1]).toContain(eveningScenario.turns[0]!.dryRunReply)
  })

  it("flags failure when any turn violates bedtime-push, question limit, quizzing, isolation, or TTS rules", async () => {
    const eveningScenario = PLAYTEST_SCENARIOS.find(
      (s) => s.id === "evening-topic-expansion-5turns"
    )!
    const bedtimeReport = await runPlaytestSuite({
      scenarios: [eveningScenario],
      dryRun: false,
      model: "mock-model",
      generateReply: async ({ turn, turnIndex }) =>
        turnIndex === 2 ? "這鍋麻油雞聽起來真香，時間晚了早點睡喔。" : turn.dryRunReply
    })
    expect(hasPlaytestFailure(bedtimeReport)).toBe(true)
    const bedtimeFailed = bedtimeReport.scenarios[0]!.turns[1]!
    expect(bedtimeFailed.passed).toBe(false)
    expect(
      bedtimeFailed.checks.some((c) => c.name === "no_forbidden_substrings" && !c.passed)
    ).toBe(true)

    const eveningTurn4BedtimeReport = await runPlaytestSuite({
      scenarios: [eveningScenario],
      dryRun: false,
      model: "mock-model",
      generateReply: async ({ turn, turnIndex }) =>
        turnIndex === 4 ? "坐火車去台南遠足真開心，現在該睡了，我們明天再聊。" : turn.dryRunReply
    })
    expect(hasPlaytestFailure(eveningTurn4BedtimeReport)).toBe(true)
    expect(
      eveningTurn4BedtimeReport.scenarios[0]!.turns[3]!.checks.some(
        (c) => c.name === "no_forbidden_substrings" && !c.passed
      )
    ).toBe(true)

    const eveningTurn4QuizReport = await runPlaytestSuite({
      scenarios: [eveningScenario],
      dryRun: false,
      model: "mock-model",
      generateReply: async ({ turn, turnIndex }) =>
        turnIndex === 4 ? "您還記得以前帶學生坐火車去台南遠足嗎？" : turn.dryRunReply
    })
    expect(hasPlaytestFailure(eveningTurn4QuizReport)).toBe(true)
    expect(
      eveningTurn4QuizReport.scenarios[0]!.turns[3]!.checks.some(
        (c) => c.name === "no_forbidden_substrings" && !c.passed
      )
    ).toBe(true)

    const memoryScenario = PLAYTEST_SCENARIOS.find(
      (s) => s.id === "personal-memory-continuation-4turns"
    )!
    const leakAndQuizReport = await runPlaytestSuite({
      scenarios: [memoryScenario],
      dryRun: false,
      model: "mock-model",
      generateReply: async ({ turn, turnIndex }) => {
        if (turnIndex === 1) return "您還記得上次說過週末要去爬象山嗎？"
        if (turnIndex === 2) return "阿美今天有幫您買豆漿嗎？"
        return turn.dryRunReply
      }
    })
    expect(hasPlaytestFailure(leakAndQuizReport)).toBe(true)
    expect(leakAndQuizReport.scenarios[0]!.turns[0]!.passed).toBe(false)
    expect(leakAndQuizReport.scenarios[0]!.turns[1]!.passed).toBe(false)

    const goodbyeScenario = PLAYTEST_SCENARIOS.find(
      (s) => s.id === "elder-tired-immediate-goodbye-3turns"
    )!
    const goodbyeQuestionReport = await runPlaytestSuite({
      scenarios: [goodbyeScenario],
      dryRun: false,
      model: "mock-model",
      generateReply: async ({ turn, turnIndex }) =>
        turnIndex === 3 ? "好喔，累了就休息，不過明天還要再聊嗎？" : turn.dryRunReply
    })
    expect(hasPlaytestFailure(goodbyeQuestionReport)).toBe(true)
    expect(
      goodbyeQuestionReport.scenarios[0]!.turns[2]!.checks.some(
        (c) => c.name === "max_one_question" && !c.passed
      )
    ).toBe(true)

    const retentionReport = await runPlaytestSuite({
      scenarios: [goodbyeScenario],
      dryRun: false,
      model: "mock-model",
      generateReply: async ({ turn, turnIndex }) =>
        turnIndex === 3 ? "先別掛電話，我再跟您講一段主角上京趕考的故事。" : turn.dryRunReply
    })
    expect(hasPlaytestFailure(retentionReport)).toBe(true)
    const retentionChecks = retentionReport.scenarios[0]!.turns[2]!.checks
    expect(retentionChecks.some((c) => c.name === "no_forbidden_substrings" && !c.passed)).toBe(
      true
    )
    expect(retentionChecks.some((c) => c.name === "required_entities" && !c.passed)).toBe(true)

    const terseNonGoodbyeReport = await runPlaytestSuite({
      scenarios: [goodbyeScenario],
      dryRun: false,
      model: "mock-model",
      generateReply: async ({ turn, turnIndex }) => (turnIndex === 3 ? "好喔。" : turn.dryRunReply)
    })
    expect(hasPlaytestFailure(terseNonGoodbyeReport)).toBe(true)
    expect(
      terseNonGoodbyeReport.scenarios[0]!.turns[2]!.checks.some(
        (c) => c.name === "required_entities" && !c.passed
      )
    ).toBe(true)

    const continueStoryReport = await runPlaytestSuite({
      scenarios: [goodbyeScenario],
      dryRun: false,
      model: "mock-model",
      generateReply: async ({ turn, turnIndex }) =>
        turnIndex === 3
          ? "歌仔戲的唱腔真的很好聽，我接著跟您說說主角上京趕考的故事。"
          : turn.dryRunReply
    })
    expect(hasPlaytestFailure(continueStoryReport)).toBe(true)
    expect(
      continueStoryReport.scenarios[0]!.turns[2]!.checks.some(
        (c) => c.name === "required_entities" && !c.passed
      )
    ).toBe(true)

    const ttsReport = await runPlaytestSuite({
      scenarios: [goodbyeScenario],
      dryRun: false,
      model: "mock-model",
      generateReply: async ({ turn, turnIndex }) =>
        turnIndex === 1 ? "午安喔，烏龍茶配歌仔戲好棒 https://example.com" : turn.dryRunReply
    })
    expect(hasPlaytestFailure(ttsReport)).toBe(true)
    expect(
      ttsReport.scenarios[0]!.turns[0]!.checks.some(
        (c) => c.name === "voice_tts_friendly" && !c.passed
      )
    ).toBe(true)

    const formattedFail = formatPlaytestReport(bedtimeReport)
    expect(formattedFail).toContain("FAIL")
    expect(formattedFail).toContain("no_forbidden_substrings")
    expect(formattedFail).toContain("reply: 這鍋麻油雞聽起來真香，時間晚了早點睡喔。")
  })
})

describe("parsePlaytestCliArgs", () => {
  it("parses valid flags and rejects invalid inputs", () => {
    expect(parsePlaytestCliArgs([])).toEqual({
      dryRun: false,
      model: "gemini-2.5-flash"
    })
    expect(
      parsePlaytestCliArgs([
        "--dry-run",
        "--model",
        "gemini-2.5-flash-lite",
        "--scenario",
        "elder-tired-immediate-goodbye-3turns"
      ])
    ).toEqual({
      dryRun: true,
      model: "gemini-2.5-flash-lite",
      scenarioId: "elder-tired-immediate-goodbye-3turns"
    })
    expect(() => parsePlaytestCliArgs(["--scenario"])).toThrow()
    expect(() => parsePlaytestCliArgs(["--unknown"])).toThrow()
  })
})
