// 檔案用途：封裝 Gemini Multimodal Live API WebSocket 協議格式、二進位幀解碼與語音頁 HMAC Token 驗證。
// 所在層：src/voice；純函式模組，供 VoiceCallRoom Durable Object、語音路由與單元測試共用。
// 主要關聯：src/voice/voiceCallRoom.ts、src/routes/voiceCall.ts 與 test/voice/liveProtocol.test.ts。

export const DEFAULT_GEMINI_LIVE_MODEL = "gemini-2.5-flash-native-audio-latest"
// 預設 20 分鐘安全保險絲：搭配 contextWindowCompression 與 sessionResumption，
// 可安全跨過 Gemini Live 單條 WebSocket 約 10 分鐘與純語音約 15 分鐘上限，同時防止忘記掛斷整晚計費。
export const DEFAULT_VOICE_CALL_MAX_DURATION_MS = 1_200_000
// 傳輸層逾時：完全沒收到客戶端封包（例如鎖螢幕／切背景／斷網）超過 60 秒即結束通話。
export const DEFAULT_VOICE_CALL_IDLE_TIMEOUT_MS = 60_000
// 對話層靜音逾時：網頁／App 開著麥克風時就算安靜也會持續送背景音訊封包，
// 因此改以實際語音轉錄與對話活動計時，連續 2 分 30 秒無人說話即自動掛斷。
export const DEFAULT_VOICE_CALL_SILENCE_TIMEOUT_MS = 150_000
// 長輩說話中途常有換氣與思考停頓，預設等待 2 秒靜音再判定說完，避免模型過早搶話造成雙方疊音；
// 上下限鎖在 0.5～5 秒，防止環境變數誤設成 0（無限搶話）或過大（看似斷線）。
export const DEFAULT_VOICE_CALL_TURN_SILENCE_MS = 2_000
export const MIN_VOICE_CALL_TURN_SILENCE_MS = 500
export const MAX_VOICE_CALL_TURN_SILENCE_MS = 5_000

export const resolveVoiceCallTurnSilenceMs = (raw?: string | number | null): number => {
  if (raw === undefined || raw === null) return DEFAULT_VOICE_CALL_TURN_SILENCE_MS
  const trimmed = typeof raw === "string" ? raw.trim() : raw
  if (trimmed === "") return DEFAULT_VOICE_CALL_TURN_SILENCE_MS
  const parsed = typeof trimmed === "number" ? trimmed : Number(trimmed)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_VOICE_CALL_TURN_SILENCE_MS
  return Math.min(
    MAX_VOICE_CALL_TURN_SILENCE_MS,
    Math.max(MIN_VOICE_CALL_TURN_SILENCE_MS, Math.round(parsed))
  )
}
// 滑動視窗壓縮門檻：留足最近對話脈絡，同時避免反覆壓縮造成回覆延遲抖動。
export const DEFAULT_CONTEXT_COMPRESSION_TRIGGER_TOKENS = 64_000
export const DEFAULT_CONTEXT_COMPRESSION_TARGET_TOKENS = 32_000
export const GEMINI_LIVE_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"

export const buildGeminiLiveUrl = (apiKey: string): string =>
  `${GEMINI_LIVE_WS_BASE}?key=${encodeURIComponent(apiKey)}`

export const buildGeminiLiveSetupMessage = (options: {
  model: string
  voiceName: string
  systemInstruction: string
  resumptionHandle?: string
  turnSilenceMs?: number
}) => ({
  setup: {
    model: options.model.startsWith("models/") ? options.model : `models/${options.model}`,
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: options.voiceName
          }
        }
      }
    },
    systemInstruction: {
      parts: [{ text: options.systemInstruction }]
    },
    // 調低伺服器端結束語音靈敏度並強制等待 2 秒靜音才結束回合，避免長輩講話換氣時被模型搶話打斷。
    realtimeInputConfig: {
      automaticActivityDetection: {
        disabled: false,
        endOfSpeechSensitivity: "END_SENSITIVITY_LOW" as const,
        silenceDurationMs: resolveVoiceCallTurnSilenceMs(options.turnSilenceMs)
      }
    },
    // 啟用滑動視窗壓縮與連線續接，讓單通對話可穩定跨過 10 分鐘單線壽命與 15 分鐘純語音上限。
    contextWindowCompression: {
      triggerTokens: DEFAULT_CONTEXT_COMPRESSION_TRIGGER_TOKENS,
      slidingWindow: {
        targetTokens: DEFAULT_CONTEXT_COMPRESSION_TARGET_TOKENS
      }
    },
    sessionResumption: options.resumptionHandle ? { handle: options.resumptionHandle } : {},
    // 開啟即時語音雙向轉錄，讓通話結束／斷句時能寫回 D1 記憶並即時掃描高風險照護紅旗詞。
    inputAudioTranscription: {},
    outputAudioTranscription: {}
  }
})

export const buildGeminiLiveClientGreeting = (greetingText: string) => ({
  clientContent: {
    turns: [{ role: "user", parts: [{ text: greetingText }] }],
    turnComplete: true
  }
})

export const buildGeminiLiveAudioChunk = (base64Pcm16k: string) => ({
  realtimeInput: {
    audio: {
      mimeType: "audio/pcm;rate=16000",
      data: base64Pcm16k
    }
  }
})

const utf8Decoder = new TextDecoder()

// Gemini Live API 常以二進位 Blob 或 ArrayBuffer 傳送 JSON 幀；若只處理 string 會整段漏接音訊與轉錄。
export const decodeWsPayloadText = async (data: unknown): Promise<string | null> => {
  if (typeof data === "string") return data
  if (data instanceof ArrayBuffer) return utf8Decoder.decode(new Uint8Array(data))
  if (ArrayBuffer.isView(data)) {
    return utf8Decoder.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return data.text()
  }
  return null
}

export type ParsedGeminiLiveEvent =
  | { kind: "invalid" }
  | {
      kind: "event"
      setupComplete: boolean
      audioChunks: string[]
      interrupted: boolean
      turnComplete: boolean
      inputTranscript?: string
      outputTranscript?: string
      hasGoAway: boolean
      goAwayTimeLeft?: string
      sessionResumptionUpdate?: {
        newHandle?: string
        resumable: boolean
      }
    }

interface GeminiLiveRawPayload {
  setupComplete?: unknown
  goAway?: { timeLeft?: string }
  sessionResumptionUpdate?: { newHandle?: string; resumable?: boolean }
  serverContent?: {
    interrupted?: boolean
    turnComplete?: boolean
    inputTranscription?: { text?: string }
    outputTranscription?: { text?: string }
    modelTurn?: {
      parts?: Array<{
        inlineData?: { mimeType?: string; data?: string }
      }>
    }
  }
}

export const parseGeminiLiveServerMessage = (rawText: string): ParsedGeminiLiveEvent => {
  let parsed: GeminiLiveRawPayload
  try {
    parsed = JSON.parse(rawText) as GeminiLiveRawPayload
  } catch {
    return { kind: "invalid" }
  }
  if (!parsed || typeof parsed !== "object") return { kind: "invalid" }

  const sc = parsed.serverContent
  const audioChunks: string[] = []
  for (const part of sc?.modelTurn?.parts ?? []) {
    const inline = part?.inlineData
    if (
      inline?.data &&
      typeof inline.data === "string" &&
      (!inline.mimeType || inline.mimeType.startsWith("audio/pcm"))
    ) {
      audioChunks.push(inline.data)
    }
  }

  const hasGoAway =
    parsed.goAway !== undefined && parsed.goAway !== null && typeof parsed.goAway === "object"
  const goAwayTimeLeft =
    hasGoAway && typeof parsed.goAway?.timeLeft === "string" ? parsed.goAway.timeLeft : undefined
  const rawResumption = parsed.sessionResumptionUpdate
  const sessionResumptionUpdate =
    rawResumption && typeof rawResumption === "object"
      ? {
          newHandle:
            typeof rawResumption.newHandle === "string" && rawResumption.newHandle.trim().length > 0
              ? rawResumption.newHandle
              : undefined,
          resumable: rawResumption.resumable === true
        }
      : undefined

  return {
    kind: "event",
    setupComplete: parsed.setupComplete !== undefined,
    audioChunks,
    interrupted: Boolean(sc?.interrupted),
    turnComplete: Boolean(sc?.turnComplete),
    inputTranscript:
      typeof sc?.inputTranscription?.text === "string" ? sc.inputTranscription.text : undefined,
    outputTranscript:
      typeof sc?.outputTranscription?.text === "string" ? sc.outputTranscription.text : undefined,
    hasGoAway,
    goAwayTimeLeft,
    sessionResumptionUpdate
  }
}

const utf8Encoder = new TextEncoder()

// 常數時間字串比對，避免平板連線密碼驗證受 timing side-channel 推測。
const timingSafeEqualStr = (a: string, b: string): boolean => {
  const aBytes = utf8Encoder.encode(a)
  const bBytes = utf8Encoder.encode(b)
  let diff = aBytes.length ^ bBytes.length
  const maxLen = Math.max(aBytes.length, bBytes.length)
  for (let i = 0; i < maxLen; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0)
  }
  return diff === 0
}

export const deriveHouseholdVoiceToken = async (
  secret: string,
  householdId: number
): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw",
    utf8Encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  )
  const sig = await crypto.subtle.sign("HMAC", key, utf8Encoder.encode(`household:${householdId}`))
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

// Fail-closed：未設定 VOICE_CALL_TOKEN 或來訪未帶密碼一律拒絕；第 1 戶接受主密碼或衍生密碼，其餘家庭僅接受該戶專屬 HMAC 衍生密碼。
export const verifyVoiceCallToken = async (
  provided: string | null | undefined,
  expectedSecret: string | undefined,
  householdId: number
): Promise<boolean> => {
  const secret = expectedSecret?.trim()
  const token = provided?.trim()
  if (!secret || !token || !Number.isInteger(householdId) || householdId < 1) return false

  if (householdId === 1 && timingSafeEqualStr(token, secret)) return true
  const derived = await deriveHouseholdVoiceToken(secret, householdId)
  return timingSafeEqualStr(token, derived)
}
