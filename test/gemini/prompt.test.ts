// 檔案用途：驗證即時語音通話系統提示詞組裝邏輯（話題延伸展開、禁止主動催睡、婉拒立即道別與跨戶背景隔離）。
// 所在層：test/gemini；純函式單元測試，無外部網路或資料庫依賴。
// 主要關聯：src/gemini/prompt.ts。

import { describe, expect, it } from "vitest"
import { buildVoiceCallSystemPrompt, type ChatTurn } from "../../src/gemini/prompt"

describe("buildVoiceCallSystemPrompt", () => {
  it("instructs the model to expand on the elder's topic and prohibits proactive bedtime pushing while keeping decline-as-first-class", () => {
    const prompt = buildVoiceCallSystemPrompt("喜歡種九層塔與看歌仔戲", [], {
      caregiverName: "阿美",
      gatheringPlaceName: "松柏據點",
      elderProfileHint: "退休小學老師"
    })

    expect(prompt).toContain("順著長輩剛提到的事情往外開展")
    expect(prompt).toContain("讓她越聊越多")
    expect(prompt).toContain("嚴禁主動催促去休息、去睡覺或提前收尾")
    expect(prompt).toContain("只有當長輩自己明確表示累了、想睡或想掛電話時")
    expect(prompt).toContain("喜歡種九層塔與看歌仔戲")
    expect(prompt).toContain("阿美")
  })

  it("includes only the most recent 6 chat turns and omits caregiver references when hasCaregiver is false", () => {
    const turns: ChatTurn[] = [
      { role: "mom", content: "第一句舊對話" },
      { role: "bot", content: "第二句舊回覆" },
      { role: "mom", content: "第三句" },
      { role: "bot", content: "第四句" },
      { role: "mom", content: "第五句" },
      { role: "bot", content: "第六句" },
      { role: "mom", content: "第七句最新話題" },
      { role: "bot", content: "第八句最新回覆" }
    ]

    const prompt = buildVoiceCallSystemPrompt("獨居喜歡園藝", turns, {
      elderProfileHint: "喜歡園藝的退休長輩",
      hasCaregiver: false,
      avoidTopics: ["政治爭執\n換行測試"]
    })

    expect(prompt).not.toContain("第一句舊對話")
    expect(prompt).not.toContain("第二句舊回覆")
    expect(prompt).toContain("第三句")
    expect(prompt).toContain("第八句最新回覆")
    expect(prompt).not.toContain("看護")
    expect(prompt).toContain("- 政治爭執 換行測試")
  })

  it("stays bit-identical when personalMemories is empty and injects filtered continuation notes without memory quizzing when present", () => {
    const withoutArg = buildVoiceCallSystemPrompt("喜歡種九層塔", [], { hasCaregiver: false })
    const withEmptyArg = buildVoiceCallSystemPrompt("喜歡種九層塔", [], { hasCaregiver: false }, [])
    expect(withEmptyArg).toBe(withoutArg)

    const withMemories = buildVoiceCallSystemPrompt(
      "喜歡種九層塔",
      [],
      { hasCaregiver: false, avoidTopics: ["股票"] },
      [
        {
          topic: "陽台九層塔煎蛋",
          summary: "前天說週末想摘九層塔來煎蛋",
          followUpHook: "上次聽您說陽台九層塔長得好茂盛，這兩天有摘來煎蛋嗎"
        },
        {
          topic: "股票行情",
          summary: "上次聊到股票波動"
        },
        {
          topic: "敏感詞攔截",
          summary: "含失智禁詞的舊項目"
        }
      ]
    )

    expect(withMemories).toContain("這位通話對象前幾次聊過的個人記憶")
    expect(withMemories).toContain("【陽台九層塔煎蛋】前天說週末想摘九層塔來煎蛋")
    expect(withMemories).toContain("絕不考問或說「您還記得上次說過嗎」")
    // 事後新增的 avoidTopics 與禁詞在提示詞組裝階段即刻過濾，不會注入模型。
    expect(withMemories).not.toContain("股票行情")
    expect(withMemories).not.toContain("含失智禁詞")
  })
})
