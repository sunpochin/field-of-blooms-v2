// 檔案用途：測試 Gemini Live API 協議組裝、二進位幀解碼與語音連線 HMAC Token 驗證邏輯。
// 所在層：test/voice；純單元測試，不建立實際網路或 Cloudflare runtime 依賴。
// 主要關聯：src/voice/liveProtocol.ts。

import { describe, expect, it } from "vitest"
import {
  buildGeminiLiveAudioChunk,
  buildGeminiLiveClientGreeting,
  buildGeminiLiveSetupMessage,
  buildGeminiLiveUrl,
  DEFAULT_CONTEXT_COMPRESSION_TARGET_TOKENS,
  DEFAULT_CONTEXT_COMPRESSION_TRIGGER_TOKENS,
  DEFAULT_VOICE_CALL_MAX_DURATION_MS,
  DEFAULT_VOICE_CALL_SILENCE_TIMEOUT_MS,
  DEFAULT_VOICE_CALL_TURN_SILENCE_MS,
  MAX_VOICE_CALL_TURN_SILENCE_MS,
  MIN_VOICE_CALL_TURN_SILENCE_MS,
  decodeWsPayloadText,
  deriveHouseholdVoiceToken,
  parseGeminiLiveServerMessage,
  resolveVoiceCallTurnSilenceMs,
  verifyVoiceCallToken
} from "../../src/voice/liveProtocol"

describe("Gemini Live protocol builders & decoders", () => {
  it("defaults max call duration to 20 minutes, true silence timeout to 2.5 minutes, and turn silence to 2 seconds", () => {
    expect(DEFAULT_VOICE_CALL_MAX_DURATION_MS).toBe(1_200_000)
    expect(DEFAULT_VOICE_CALL_SILENCE_TIMEOUT_MS).toBe(150_000)
    expect(DEFAULT_VOICE_CALL_TURN_SILENCE_MS).toBe(2_000)
  })

  it("resolves and clamps turn silence duration safely between 500ms and 5000ms", () => {
    expect(resolveVoiceCallTurnSilenceMs(undefined)).toBe(2_000)
    expect(resolveVoiceCallTurnSilenceMs(null)).toBe(2_000)
    expect(resolveVoiceCallTurnSilenceMs("")).toBe(2_000)
    expect(resolveVoiceCallTurnSilenceMs("   ")).toBe(2_000)
    expect(resolveVoiceCallTurnSilenceMs("not-a-number")).toBe(2_000)
    expect(resolveVoiceCallTurnSilenceMs(0)).toBe(2_000)
    expect(resolveVoiceCallTurnSilenceMs("-500")).toBe(2_000)
    expect(resolveVoiceCallTurnSilenceMs("2500")).toBe(2_500)
    expect(resolveVoiceCallTurnSilenceMs(100)).toBe(MIN_VOICE_CALL_TURN_SILENCE_MS)
    expect(resolveVoiceCallTurnSilenceMs("99999")).toBe(MAX_VOICE_CALL_TURN_SILENCE_MS)
  })

  it("builds Live WebSocket URL with encoded API key", () => {
    const url = buildGeminiLiveUrl("key+123/abc")
    expect(url).toContain("BidiGenerateContent?key=key%2B123%2Fabc")
  })

  it("builds setup message with models/ prefix, Leda voice, dual transcriptions, compression, and session resumption", () => {
    const msg = buildGeminiLiveSetupMessage({
      model: "gemini-2.5-flash-native-audio-latest",
      voiceName: "Leda",
      systemInstruction: "你是小花田"
    })
    expect(msg.setup.model).toBe("models/gemini-2.5-flash-native-audio-latest")
    expect(msg.setup.generationConfig.responseModalities).toEqual(["AUDIO"])
    expect(msg.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe(
      "Leda"
    )
    expect(msg.setup.systemInstruction.parts[0]?.text).toBe("你是小花田")
    expect(msg.setup.realtimeInputConfig).toEqual({
      automaticActivityDetection: {
        disabled: false,
        endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
        silenceDurationMs: 2_000
      }
    })
    expect(msg.setup.contextWindowCompression).toEqual({
      triggerTokens: DEFAULT_CONTEXT_COMPRESSION_TRIGGER_TOKENS,
      slidingWindow: { targetTokens: DEFAULT_CONTEXT_COMPRESSION_TARGET_TOKENS }
    })
    expect(msg.setup.sessionResumption).toEqual({})
    expect(msg.setup.inputAudioTranscription).toEqual({})
    expect(msg.setup.outputAudioTranscription).toEqual({})

    const resumed = buildGeminiLiveSetupMessage({
      model: "gemini-2.5-flash-native-audio-latest",
      voiceName: "Leda",
      systemInstruction: "你是小花田",
      resumptionHandle: "resume-handle-abc",
      turnSilenceMs: 2_600
    })
    expect(resumed.setup.sessionResumption).toEqual({ handle: "resume-handle-abc" })
    expect(resumed.setup.realtimeInputConfig).toEqual({
      automaticActivityDetection: {
        disabled: false,
        endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
        silenceDurationMs: 2_600
      }
    })
  })

  it("builds client greeting and 16kHz PCM realtimeInput messages", () => {
    const greeting = buildGeminiLiveClientGreeting("早安")
    expect(greeting.clientContent.turnComplete).toBe(true)
    expect(greeting.clientContent.turns[0]?.parts[0]?.text).toBe("早安")

    const chunk = buildGeminiLiveAudioChunk("AAAA")
    expect(chunk.realtimeInput.audio).toEqual({
      mimeType: "audio/pcm;rate=16000",
      data: "AAAA"
    })
  })

  it("decodes string, ArrayBuffer, Uint8Array, and Blob payloads", async () => {
    const encoder = new TextEncoder()
    const raw = '{"setupComplete":{}}'
    const bytes = encoder.encode(raw)

    expect(await decodeWsPayloadText(raw)).toBe(raw)
    expect(await decodeWsPayloadText(bytes.buffer)).toBe(raw)
    expect(await decodeWsPayloadText(bytes)).toBe(raw)
    expect(await decodeWsPayloadText(new Blob([raw]))).toBe(raw)
    expect(await decodeWsPayloadText(12345)).toBeNull()
  })

  it("parses setupComplete, audio chunks, interrupted, turnComplete, transcripts, and invalid JSON", () => {
    expect(parseGeminiLiveServerMessage("not-json")).toEqual({ kind: "invalid" })

    const parsed = parseGeminiLiveServerMessage(
      JSON.stringify({
        setupComplete: {},
        serverContent: {
          interrupted: true,
          turnComplete: true,
          inputTranscription: { text: "我膝蓋有點緊" },
          outputTranscription: { text: "那我們今天就先在樓下大廳走走喔" },
          modelTurn: {
            parts: [
              { inlineData: { mimeType: "audio/pcm;rate=24000", data: "PCM_1" } },
              { inlineData: { mimeType: "text/plain", data: "IGNORE" } },
              { inlineData: { data: "PCM_2" } }
            ]
          }
        }
      })
    )

    expect(parsed).toEqual({
      kind: "event",
      setupComplete: true,
      audioChunks: ["PCM_1", "PCM_2"],
      interrupted: true,
      turnComplete: true,
      inputTranscript: "我膝蓋有點緊",
      outputTranscript: "那我們今天就先在樓下大廳走走喔",
      hasGoAway: false,
      goAwayTimeLeft: undefined,
      sessionResumptionUpdate: undefined
    })

    const lifecycle = parseGeminiLiveServerMessage(
      JSON.stringify({
        goAway: { timeLeft: "45s" },
        sessionResumptionUpdate: { newHandle: "h_123", resumable: true }
      })
    )
    expect(lifecycle).toEqual({
      kind: "event",
      setupComplete: false,
      audioChunks: [],
      interrupted: false,
      turnComplete: false,
      inputTranscript: undefined,
      outputTranscript: undefined,
      hasGoAway: true,
      goAwayTimeLeft: "45s",
      sessionResumptionUpdate: { newHandle: "h_123", resumable: true }
    })

    const blankHandle = parseGeminiLiveServerMessage(
      JSON.stringify({
        sessionResumptionUpdate: { newHandle: "   ", resumable: false }
      })
    )
    expect(blankHandle).toMatchObject({
      kind: "event",
      sessionResumptionUpdate: { newHandle: undefined, resumable: false }
    })
  })
})

describe("verifyVoiceCallToken", () => {
  it("fails closed when expected secret or provided token is blank", async () => {
    expect(await verifyVoiceCallToken("abc", undefined, 1)).toBe(false)
    expect(await verifyVoiceCallToken("", "secret", 1)).toBe(false)
    expect(await verifyVoiceCallToken("secret", "secret", 0)).toBe(false)
  })

  it("accepts master token only for household 1 and derived HMAC tokens for specific households", async () => {
    const secret = "top-secret-token"
    expect(await verifyVoiceCallToken(secret, secret, 1)).toBe(true)
    expect(await verifyVoiceCallToken(secret, secret, 2)).toBe(false)

    const hh2Token = await deriveHouseholdVoiceToken(secret, 2)
    expect(await verifyVoiceCallToken(hh2Token, secret, 2)).toBe(true)
    expect(await verifyVoiceCallToken(hh2Token, secret, 3)).toBe(false)
    expect(await verifyVoiceCallToken("wrong", secret, 1)).toBe(false)
  })
})
