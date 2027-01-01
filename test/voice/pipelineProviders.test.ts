// 檔案用途：以模擬 fetch 離線測試非 Live 語音管線的 STT/LLM/TTS 供應商轉接層（標頭、SSE 串流、區域防注入與奇數 PCM16 對齊）。
// 所在層：test/voice；不發出任何真實外部 HTTP 請求。
// 主要關聯：src/voice/pipelineProviders.ts。

import { describe, expect, it, vi } from "vitest"
import { concatBytes, resolvePipelineConfig } from "../../src/voice/pipelineProtocol"
import {
  createPipelineProviderClient,
  streamAzureTts,
  streamElevenLabsTts,
  streamGeminiReply,
  streamGeminiTts,
  transcribeWithDeepgram,
  transcribeWithGemini
} from "../../src/voice/pipelineProviders"

const makeByteStream = (chunks: Uint8Array[]): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    }
  })

describe("STT providers", () => {
  it("calls Deepgram Nova-3 with zh-TW and Token auth header", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          results: { channels: [{ alternatives: [{ transcript: "我剛吃完午飯" }] }] }
        }),
        { status: 200 }
      )
    )
    const res = await transcribeWithDeepgram(
      new Uint8Array([1, 2, 3, 4]),
      { apiKey: "dg-secret", model: "nova-3", language: "zh-TW" },
      new AbortController().signal,
      { fetchImpl: fetchMock, now: () => 100 }
    )
    expect(res.transcript).toBe("我剛吃完午飯")
    expect(res.provider).toBe("deepgram")
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toContain("https://api.deepgram.com/v1/listen?model=nova-3&language=zh-TW")
    expect(init?.headers).toEqual({
      Authorization: "Token dg-secret",
      "Content-Type": "audio/wav"
    })
  })

  it("throws on non-OK Deepgram response", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("err", { status: 401 }))
    await expect(
      transcribeWithDeepgram(
        new Uint8Array([1, 2]),
        { apiKey: "bad", model: "nova-3", language: "zh-TW" },
        new AbortController().signal,
        { fetchImpl: fetchMock }
      )
    ).rejects.toThrow("deepgram_stt_http_401")
  })

  it("calls Gemini STT using x-goog-api-key header and thinkingBudget=0", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "今天天氣不錯" }] } }]
        }),
        { status: 200 }
      )
    )
    const res = await transcribeWithGemini(
      new Uint8Array([1, 2, 3, 4]),
      { apiKey: "gem-key", model: "gemini-2.5-flash-lite" },
      new AbortController().signal,
      { fetchImpl: fetchMock }
    )
    expect(res.transcript).toBe("今天天氣不錯")
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).not.toContain("gem-key")
    expect(init?.headers).toMatchObject({ "x-goog-api-key": "gem-key" })
    const body = JSON.parse(String(init?.body))
    expect(body.generationConfig.thinkingConfig.thinkingBudget).toBe(0)
  })
})

describe("streamGeminiReply", () => {
  it("streams SSE deltas across split chunks and maps mom/bot roles properly", async () => {
    const enc = new TextEncoder()
    const stream = makeByteStream([
      enc.encode('data: {"candidates":[{"content":{"parts":[{"text":"早安，"}]}}]}\n'),
      enc.encode('data: {"candidates":[{"content":{"parts":[{"text":"吃飽了'),
      enc.encode('嗎？"}]}}]}\ndata: [DONE]\n')
    ])
    const fetchMock = vi.fn().mockResolvedValue(new Response(stream, { status: 200 }))
    let tick = 100
    const deltas: string[] = []

    const res = await streamGeminiReply(
      { apiKey: "gem-key", model: "gemini-2.5-flash-lite" },
      "你是小花田",
      [
        { role: "mom", content: "早安" },
        { role: "bot", content: "早安呀" }
      ],
      "剛起來",
      (d) => deltas.push(d),
      new AbortController().signal,
      { fetchImpl: fetchMock, now: () => (tick += 25) }
    )

    expect(deltas).toEqual(["早安，", "吃飽了嗎？"])
    expect(res.fullText).toBe("早安，吃飽了嗎？")
    expect(res.ttftMs).not.toBeNull()
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toContain(":streamGenerateContent?alt=sse")
    const body = JSON.parse(String(init?.body))
    expect(body.contents.map((c: { role: string }) => c.role)).toEqual(["user", "model", "user"])
    expect(body.generationConfig.thinkingConfig.thinkingBudget).toBe(0)
  })
})

describe("TTS streaming providers", () => {
  it("rejects invalid Azure regions to prevent hostname injection", async () => {
    await expect(
      streamAzureTts(
        "早安",
        { apiKey: "k", region: "evil.example.com/x", voiceName: "zh-TW-HsiaoChenNeural" },
        { onPcmChunk: () => {} },
        new AbortController().signal
      )
    ).rejects.toThrow("azure_tts_invalid_region")
  })

  it("streams Azure PCM24k while keeping odd HTTP chunks sample-aligned", async () => {
    const stream = makeByteStream([new Uint8Array([10, 20, 30]), new Uint8Array([40, 50, 60])])
    const fetchMock = vi.fn().mockResolvedValue(new Response(stream, { status: 200 }))
    const chunks: Uint8Array[] = []
    const onFirstChunk = vi.fn()

    const res = await streamAzureTts(
      "早安 & 慢慢喝水",
      { apiKey: "az-key", region: "eastasia", voiceName: "zh-TW-HsiaoChenNeural" },
      { onPcmChunk: (c) => chunks.push(c), onFirstChunk },
      new AbortController().signal,
      { fetchImpl: fetchMock }
    )

    expect(chunks.every((c) => c.length % 2 === 0)).toBe(true)
    expect([...concatBytes(chunks)]).toEqual([10, 20, 30, 40, 50, 60])
    expect(onFirstChunk).toHaveBeenCalledOnce()
    expect(res.totalBytes).toBe(6)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toBe("https://eastasia.tts.speech.microsoft.com/cognitiveservices/v1")
    expect(init?.headers).toMatchObject({
      "X-Microsoft-OutputFormat": "raw-24khz-16bit-mono-pcm",
      "Content-Type": "application/ssml+xml"
    })
    expect(String(init?.body)).toContain("早安 &amp; 慢慢喝水")
  })

  it("streams ElevenLabs PCM24k via factory client with odd-byte alignment", async () => {
    const stream = makeByteStream([new Uint8Array([1]), new Uint8Array([2, 3, 4])])
    const fetchMock = vi.fn().mockResolvedValue(new Response(stream, { status: 200 }))
    const chunks: Uint8Array[] = []

    const env = {
      GEMINI_API_KEY: "gem",
      ELEVENLABS_API_KEY: "el-key",
      ELEVENLABS_VOICE_ID: "voice123",
      PIPELINE_TTS_PROVIDER: "elevenlabs"
    }
    const client = createPipelineProviderClient(env, resolvePipelineConfig(env), {
      fetchImpl: fetchMock
    })

    const res = await client.streamTts(
      "午安",
      { onPcmChunk: (c) => chunks.push(c) },
      new AbortController().signal
    )
    expect(chunks.map((c) => [...c])).toEqual([[1, 2, 3, 4]])
    expect(res.provider).toBe("elevenlabs")
    expect(res.totalBytes).toBe(4)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toContain("/v1/text-to-speech/voice123/stream?output_format=pcm_24000")
    expect(init?.headers).toMatchObject({ "xi-api-key": "el-key" })
  })

  it("surfaces ElevenLabs HTTP errors cleanly", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("rate_limit", { status: 429 }))
    await expect(
      streamElevenLabsTts(
        "午安",
        { apiKey: "el", voiceId: "v", modelId: "eleven_flash_v2_5" },
        { onPcmChunk: () => {} },
        new AbortController().signal,
        { fetchImpl: fetchMock }
      )
    ).rejects.toThrow("elevenlabs_tts_http_429")
  })

  it("streams Gemini PCM24k via SSE using x-goog-api-key header and odd-byte sample alignment", async () => {
    const enc = new TextEncoder()
    // 0x01, 0x02, 0x03 (3 bytes = "AQID") 與 0x04, 0x05, 0x06 (3 bytes = "BAUG")
    const stream = makeByteStream([
      enc.encode(
        'data: {"candidates":[{"content":{"parts":[{"inlineData":{"mimeType":"audio/pcm;rate=24000","data":"AQID"}}]}}]}\n'
      ),
      enc.encode(
        'data: {"candidates":[{"content":{"parts":[{"inline_data":{"mime_type":"audio/L16;rate=24000","data":"BAUG"'
      ),
      enc.encode("}}]}}]}\ndata: [DONE]\n")
    ])
    const fetchMock = vi.fn().mockResolvedValue(new Response(stream, { status: 200 }))
    const chunks: Uint8Array[] = []
    const onFirstChunk = vi.fn()

    const env = {
      GEMINI_API_KEY: "gem-secret",
      PIPELINE_TTS_PROVIDER: "gemini"
    }
    const client = createPipelineProviderClient(env, resolvePipelineConfig(env), {
      fetchImpl: fetchMock
    })

    const res = await client.streamTts(
      "午安呀",
      { onPcmChunk: (c) => chunks.push(c), onFirstChunk },
      new AbortController().signal
    )
    expect(chunks.every((c) => c.length % 2 === 0)).toBe(true)
    expect([...concatBytes(chunks)]).toEqual([1, 2, 3, 4, 5, 6])
    expect(onFirstChunk).toHaveBeenCalledOnce()
    expect(res.provider).toBe("gemini")
    expect(res.totalBytes).toBe(6)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toContain("gemini-2.5-flash-preview-tts:streamGenerateContent?alt=sse")
    expect(String(url)).not.toContain("gem-secret")
    expect(init?.headers).toMatchObject({ "x-goog-api-key": "gem-secret" })
    const body = JSON.parse(String(init?.body))
    expect(body.generationConfig).toEqual({
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Leda" } } }
    })
  })

  it("surfaces Gemini TTS HTTP and malformed base64 errors cleanly", async () => {
    const httpErrFetch = vi.fn().mockResolvedValue(new Response("err", { status: 503 }))
    await expect(
      streamGeminiTts(
        "午安",
        { apiKey: "g", model: "gemini-2.5-flash-preview-tts", voiceName: "Leda" },
        { onPcmChunk: () => {} },
        new AbortController().signal,
        { fetchImpl: httpErrFetch }
      )
    ).rejects.toThrow("gemini_tts_http_503")

    const badB64Fetch = vi
      .fn()
      .mockResolvedValue(
        new Response(
          'data: {"candidates":[{"content":{"parts":[{"inlineData":{"mimeType":"audio/pcm;rate=24000","data":"!!!bad!!!"}}]}}]}\n',
          { status: 200 }
        )
      )
    await expect(
      streamGeminiTts(
        "午安",
        { apiKey: "g", model: "gemini-2.5-flash-preview-tts", voiceName: "Leda" },
        { onPcmChunk: () => {} },
        new AbortController().signal,
        { fetchImpl: badB64Fetch }
      )
    ).rejects.toThrow("gemini_tts_invalid_audio")
  })

  it("aborts stalled provider requests via per-operation deadline signal", async () => {
    const fetchMock = vi.fn().mockImplementation(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted_by_deadline"))
          })
        })
    )
    await expect(
      transcribeWithDeepgram(
        new Uint8Array([1, 2, 3, 4]),
        { apiKey: "dg", model: "nova-3", language: "zh-TW" },
        new AbortController().signal,
        { fetchImpl: fetchMock, sttTimeoutMs: 20 }
      )
    ).rejects.toThrow("aborted_by_deadline")
  })
})
