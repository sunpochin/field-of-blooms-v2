// 檔案用途：測試非 Live 串流語音管線的純函式（引擎切換、供應商驗證、子句切分、SSE 解析、奇數位元組 PCM16 對齊、應答音與 XML 轉義）。
// 所在層：test/voice；離線純單元測試，無外部網路依賴。
// 主要關聯：src/voice/pipelineProtocol.ts。

import { describe, expect, it } from "vitest"
import {
  buildAzureSsml,
  computePcm16Rms,
  concatBytes,
  createEvenBytePcmChunker,
  DEFAULT_PIPELINE_UTTERANCE_SILENCE_MS,
  escapeXmlText,
  extractDeepgramTranscript,
  generateAckTonePcm24k,
  hasRequiredPipelineConfig,
  parseGeminiAudioSseChunk,
  parseGeminiSseChunk,
  percentileMs,
  resolvePipelineConfig,
  resolveVoiceCallEngine,
  splitTextIntoClauses
} from "../../src/voice/pipelineProtocol"

describe("resolveVoiceCallEngine", () => {
  it("aligns default pipeline utterance silence wait to 2 seconds", () => {
    expect(DEFAULT_PIPELINE_UTTERANCE_SILENCE_MS).toBe(2_000)
  })

  it("defaults safely to live for undefined, blank, live, or unknown values", () => {
    expect(resolveVoiceCallEngine(undefined)).toBe("live")
    expect(resolveVoiceCallEngine("")).toBe("live")
    expect(resolveVoiceCallEngine("live")).toBe("live")
    expect(resolveVoiceCallEngine("unknown")).toBe("live")
  })

  it("enables pipeline only when explicitly configured", () => {
    expect(resolveVoiceCallEngine("pipeline")).toBe("pipeline")
    expect(resolveVoiceCallEngine("  PIPELINE  ")).toBe("pipeline")
  })
})

describe("resolvePipelineConfig & hasRequiredPipelineConfig", () => {
  it("auto-selects deepgram + azure when their keys exist", () => {
    const env = {
      GEMINI_API_KEY: "gem",
      DEEPGRAM_API_KEY: "dg",
      AZURE_SPEECH_KEY: "az",
      AZURE_SPEECH_REGION: "eastasia"
    }
    const cfg = resolvePipelineConfig(env)
    expect(cfg.sttProvider).toBe("deepgram")
    expect(cfg.sttModel).toBe("nova-3")
    expect(cfg.sttLanguage).toBe("zh-TW")
    expect(cfg.ttsProvider).toBe("azure")
    expect(cfg.ttsVoice).toBe("zh-TW-HsiaoChenNeural")
    expect(cfg.ackToneEnabled).toBe(true)
    expect(hasRequiredPipelineConfig(env, cfg)).toEqual({ ok: true })
  })

  it("falls back to gemini STT and elevenlabs TTS when deepgram/azure are absent and reports missing keys", () => {
    const env = { PIPELINE_ACK_TONE_ENABLED: "false" }
    const cfg = resolvePipelineConfig(env)
    expect(cfg.sttProvider).toBe("gemini")
    expect(cfg.ttsProvider).toBe("elevenlabs")
    expect(cfg.ackToneEnabled).toBe(false)
    expect(hasRequiredPipelineConfig(env, cfg)).toEqual({
      ok: false,
      missing: ["GEMINI_API_KEY", "ELEVENLABS_API_KEY", "ELEVENLABS_VOICE_ID"]
    })
  })

  it("supports explicit gemini streaming TTS using only GEMINI_API_KEY and falls back to GEMINI_TTS_* settings", () => {
    const defaultEnv = { GEMINI_API_KEY: "gem", PIPELINE_TTS_PROVIDER: "gemini" }
    const defaultCfg = resolvePipelineConfig(defaultEnv)
    expect(defaultCfg.ttsProvider).toBe("gemini")
    expect(defaultCfg.ttsModel).toBe("gemini-2.5-flash-preview-tts")
    expect(defaultCfg.ttsVoice).toBe("Leda")
    expect(hasRequiredPipelineConfig(defaultEnv, defaultCfg)).toEqual({ ok: true })

    const customEnv = {
      GEMINI_API_KEY: "gem",
      PIPELINE_TTS_PROVIDER: "gemini",
      GEMINI_TTS_MODEL: "gemini-custom-tts",
      GEMINI_TTS_VOICE: "Puck"
    }
    const customCfg = resolvePipelineConfig(customEnv)
    expect(customCfg.ttsModel).toBe("gemini-custom-tts")
    expect(customCfg.ttsVoice).toBe("Puck")
    expect(hasRequiredPipelineConfig(customEnv, customCfg)).toEqual({ ok: true })
  })
})

describe("splitTextIntoClauses", () => {
  it("flushes hard sentence endings immediately and requires >=10 chars for soft commas", () => {
    const first = splitTextIntoClauses("對，今天天氣很舒服喔，我們去", false)
    expect(first.clauses).toEqual(["對，今天天氣很舒服喔，"])
    expect(first.rest).toBe("我們去")

    const second = splitTextIntoClauses("好啊！接下來呢", false)
    expect(second.clauses).toEqual(["好啊！"])
    expect(second.rest).toBe("接下來呢")

    const flushed = splitTextIntoClauses("慢慢說", true)
    expect(flushed.clauses).toEqual(["慢慢說"])
    expect(flushed.rest).toBe("")
  })
})

describe("parseGeminiSseChunk", () => {
  it("handles split chunks, CRLF, [DONE], malformed lines, and skips thought parts", () => {
    const part1 =
      'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"secret"},{"text":"早安"}]}}]}\r\n' +
      'data: {"candidates":[{"content":{"parts":[{"text":"您"}]}}'
    const r1 = parseGeminiSseChunk(part1, false)
    expect(r1.texts).toEqual(["早安"])
    expect(r1.rest).toContain('{"text":"您"}')

    const r2 = parseGeminiSseChunk(r1.rest + "]}\r\ndata: not-json\r\ndata: [DONE]\r\n", true)
    expect(r2.texts).toEqual(["您"])
    expect(r2.rest).toBe("")
  })

  it("parses Gemini audio SSE chunks across inlineData/inline_data and skips thought or non-PCM parts", () => {
    const part1 =
      'data: {"candidates":[{"content":{"parts":[{"thought":true,"inlineData":{"mimeType":"audio/pcm;rate=24000","data":"AAAA"}},{"inlineData":{"mimeType":"audio/pcm;rate=24000","data":"AQI="}}]}}]}\r\n' +
      'data: {"candidates":[{"content":{"parts":[{"inline_data":{"mime_type":"text/plain","data":"skip"}},{"inline_data":{"mime_type":"audio/L16;codec=pcm;rate=24000","data":"'
    const r1 = parseGeminiAudioSseChunk(part1, false)
    expect(r1.audioBase64Chunks).toEqual(["AQI="])
    const r2 = parseGeminiAudioSseChunk(r1.rest + 'AwQ="}}]}}]}\r\ndata: [DONE]\r\n', true)
    expect(r2.audioBase64Chunks).toEqual(["AwQ="])
    expect(r2.rest).toBe("")
  })
})

describe("PCM helpers", () => {
  it("keeps odd-byte streaming HTTP chunks aligned to even PCM16 sample boundaries", () => {
    const chunker = createEvenBytePcmChunker()
    const a = chunker.push(new Uint8Array([1, 2, 3]))
    const b = chunker.push(new Uint8Array([4, 5]))
    const c = chunker.push(new Uint8Array([6, 7]))
    expect([...a]).toEqual([1, 2])
    expect([...b]).toEqual([3, 4])
    expect([...c]).toEqual([5, 6])
    expect(chunker.flush()).toEqual({ droppedTrailingByte: true })
  })

  it("concatenates bytes, computes PCM16 RMS, and generates soft even-byte ack tone", () => {
    expect([...concatBytes([new Uint8Array([1, 2]), new Uint8Array([3])])]).toEqual([1, 2, 3])
    expect(computePcm16Rms(new Uint8Array(0))).toBe(0)
    const ack = generateAckTonePcm24k(100)
    expect(ack.length % 2).toBe(0)
    expect(computePcm16Rms(ack)).toBeGreaterThan(100)
  })
})

describe("SSML, Deepgram extraction, and percentiles", () => {
  it("escapes XML special characters in Azure SSML", () => {
    expect(escapeXmlText(`<a & "b" 'c'>`)).toBe("&lt;a &amp; &quot;b&quot; &apos;c&apos;&gt;")
    const ssml = buildAzureSsml("午安 & 慢慢喝水", "zh-TW-HsiaoChenNeural")
    expect(ssml).toContain('name="zh-TW-HsiaoChenNeural"')
    expect(ssml).toContain("午安 &amp; 慢慢喝水")
  })

  it("extracts Deepgram transcripts safely without assertions", () => {
    expect(extractDeepgramTranscript(null)).toBe("")
    expect(
      extractDeepgramTranscript({
        results: { channels: [{ alternatives: [{ transcript: "  今天想去散步  " }] }] }
      })
    ).toBe("今天想去散步")
  })

  it("computes p50 and p95 latencies", () => {
    expect(percentileMs([], 50)).toBe(0)
    const samples = [100, 500, 200, 400, 300]
    expect(percentileMs(samples, 50)).toBe(300)
    expect(percentileMs(samples, 95)).toBe(500)
  })
})
