#!/usr/bin/env tsx
// 檔案用途：Phase 0 低延遲非 Live 語音管線基準測試腳本；支援 --dry-run 離線驗證音訊工具與成本模型，以及實機測量 STT/LLM/TTS 延遲。
// 所在層：scripts；重用 src/voice/pipelineProtocol.ts 與 pipelineProviders.ts，確保評測與線上邏輯零飄移。
// 主要關聯：src/voice/pipelineProtocol.ts、src/voice/pipelineProviders.ts、src/voice/tts.ts 與 package.json。

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import type { Env } from "../src/config/env"
import {
  concatBytes,
  createEvenBytePcmChunker,
  generateAckTonePcm24k,
  hasRequiredPipelineConfig,
  percentileMs,
  PIPELINE_INPUT_SAMPLE_RATE,
  PIPELINE_OUTPUT_SAMPLE_RATE,
  resolvePipelineConfig,
  splitTextIntoClauses
} from "../src/voice/pipelineProtocol"
import { createPipelineProviderClient } from "../src/voice/pipelineProviders"
import { bytesToBase64, stripForSpeech, wavFromPcm } from "../src/voice/tts"

const USAGE = `用法：
  npm run bench:voice-pipeline -- --dry-run
  npm run bench:voice-pipeline -- --wav <sample.wav> [--out-dir <dir>] [--runs 3] [--show-transcript]
  npm run bench:voice-pipeline -- --audio-dir <wav-dir> [--out-dir <dir>] [--show-transcript]

環境變數（實機模式依供應商設定，切勿寫進 repo）：
  GEMINI_API_KEY, DEEPGRAM_API_KEY, AZURE_SPEECH_KEY, AZURE_SPEECH_REGION,
  ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID, PIPELINE_STT_PROVIDER, PIPELINE_TTS_PROVIDER`

const DEFAULT_SYSTEM_PROMPT =
  "你是小花田，用溫暖自然的台灣長輩習慣口語回覆 1 到 2 句，不說教、不使用符號或表情符號。"

const getArgValue = (args: string[], flag: string): string | undefined => {
  const idx = args.indexOf(flag)
  return idx >= 0 ? args[idx + 1] : undefined
}

const runDryRun = () => {
  const sampleReply = "今天天氣真好，午飯準備好了嗎？要不要先到樓下大廳走十分鐘呢！"
  const split = splitTextIntoClauses(sampleReply, true)
  const ackPcm = generateAckTonePcm24k()
  const synth16kPcm = new Uint8Array(PIPELINE_INPUT_SAMPLE_RATE * 2) // 1 秒靜音測試樣本
  const wav16k = wavFromPcm(synth16kPcm, PIPELINE_INPUT_SAMPLE_RATE)
  const wav24k = wavFromPcm(ackPcm, PIPELINE_OUTPUT_SAMPLE_RATE)
  const b64 = bytesToBase64(wav24k)

  // 模擬奇數 HTTP chunk 分割，驗證偶數 PCM16 對齊。
  const chunker = createEvenBytePcmChunker()
  const alignedBytes =
    chunker.push(new Uint8Array([1, 2, 3])).length + chunker.push(new Uint8Array([4, 5])).length
  chunker.flush()

  const checks = {
    clauseSplit: split.clauses.length === 2,
    ackToneEvenNonEmpty: ackPcm.length > 0 && ackPcm.length % 2 === 0,
    wavHeaderSized: wav16k.length === 44 + synth16kPcm.length,
    base64NonEmpty: b64.length > 0,
    evenByteAligned: alignedBytes === 4
  }
  const offlineVerified = Object.values(checks).every(Boolean)

  const summary = {
    mode: "dry-run",
    offlineVerified,
    checks,
    clauses: split.clauses,
    ackToneBytes: ackPcm.length,
    wav16kBytes: wav16k.length,
    wav24kBase64Length: b64.length,
    evenByteAlignedOutput: alignedBytes,
    phase0Targets: {
      ttfaP50MsMax: 3000,
      ttfaP95MsMax: 4500,
      previousSerialSpikeP50Ms: 20400,
      previousSerialSpikeP95Ms: 23700
    },
    modeledMonthlyCost600MinUsd: {
      pipelineEstimated: "$3.0-$3.7",
      geminiLiveWithoutCaching: "$41-$88"
    },
    blindTestChecklist: [
      "Prepare 10-20 Taiwanese/Mandarin elderly speech WAV clips (16kHz mono PCM16)",
      "Compare Deepgram Nova-3 (zh-TW) vs Gemini STT transcripts (--show-transcript)",
      "Blind-listen Azure (zh-TW-HsiaoChenNeural) vs ElevenLabs output WAVs in --out-dir",
      "Keep VOICE_CALL_ENGINE defaulted to 'live' until P50/P95 and voice quality pass"
    ]
  }
  console.log(JSON.stringify(summary, null, 2))
  if (!offlineVerified) {
    process.exit(1)
  }
}

const loadWavFiles = (args: string[]): string[] => {
  const wavPath = getArgValue(args, "--wav")
  if (wavPath) return [wavPath]
  const dir = getArgValue(args, "--audio-dir")
  if (!dir) return []
  return readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith(".wav"))
    .sort()
    .map((f) => join(dir, f))
}

const maybePercentile = (samples: number[], p: number): number | null =>
  samples.length === 0 ? null : percentileMs(samples, p)

const runLiveBenchmark = async (args: string[]) => {
  const files = loadWavFiles(args)
  if (files.length === 0) {
    console.error(USAGE)
    process.exit(1)
  }

  const runsRaw = Number(getArgValue(args, "--runs") ?? "1")
  const runs = Number.isInteger(runsRaw) && runsRaw >= 1 ? runsRaw : 1
  const outDir = getArgValue(args, "--out-dir")
  const showTranscript = args.includes("--show-transcript")
  if (outDir) mkdirSync(outDir, { recursive: true })

  const env: Partial<Env> = {
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GEMINI_AUDIO_MODEL: process.env.GEMINI_AUDIO_MODEL,
    DEEPGRAM_API_KEY: process.env.DEEPGRAM_API_KEY,
    AZURE_SPEECH_KEY: process.env.AZURE_SPEECH_KEY,
    AZURE_SPEECH_REGION: process.env.AZURE_SPEECH_REGION,
    ELEVENLABS_API_KEY: process.env.ELEVENLABS_API_KEY,
    ELEVENLABS_VOICE_ID: process.env.ELEVENLABS_VOICE_ID,
    PIPELINE_LLM_MODEL: process.env.PIPELINE_LLM_MODEL,
    PIPELINE_STT_PROVIDER: process.env.PIPELINE_STT_PROVIDER,
    PIPELINE_STT_MODEL: process.env.PIPELINE_STT_MODEL,
    PIPELINE_STT_LANGUAGE: process.env.PIPELINE_STT_LANGUAGE,
    PIPELINE_TTS_PROVIDER: process.env.PIPELINE_TTS_PROVIDER,
    PIPELINE_TTS_VOICE: process.env.PIPELINE_TTS_VOICE,
    PIPELINE_TTS_MODEL: process.env.PIPELINE_TTS_MODEL
  }

  const config = resolvePipelineConfig(env)
  const check = hasRequiredPipelineConfig(env, config)
  if (!check.ok) {
    console.error(`缺少必要環境變數：${check.missing.join(", ")}`)
    process.exit(1)
  }

  const providers = createPipelineProviderClient(env, config)
  const sttMsList: number[] = []
  const llmTtftMsList: number[] = []
  const ttsTtfbMsList: number[] = []
  const ttfaMsList: number[] = []
  const samples: Array<Record<string, unknown>> = []

  for (const file of files) {
    const wavBytes = new Uint8Array(readFileSync(file))
    for (let r = 1; r <= runs; r++) {
      const abort = new AbortController()
      const startAt = Date.now()
      let sttMs: number | null = null
      let llmTtftMs: number | null = null
      let firstClause: string | null = null
      let firstAudioAt: number | null = null
      let ttsTtfbMs: number | null = null
      const pcmOutChunks: Uint8Array[] = []
      let ttsPromise: Promise<void> | null = null
      let ttsError: unknown = null

      try {
        const stt = await providers.transcribe(wavBytes, abort.signal)
        sttMs = stt.latencyMs
        sttMsList.push(stt.latencyMs)

        // 空白逐字稿不可偽造「午安」補跑 LLM/TTS，避免污染實機基準延遲數據。
        if (!stt.transcript.trim()) {
          samples.push({
            file: basename(file),
            run: r,
            status: "empty_transcript",
            sttMs: stt.latencyMs,
            llmTtftMs: null,
            ttsTtfbMs: null,
            ttfaMs: null,
            firstClauseChars: 0,
            ...(showTranscript ? { transcript: stt.transcript } : {})
          })
          continue
        }

        let clauseBuffer = ""

        const startFirstClauseTts = (text: string) => {
          if (ttsPromise) return
          const speech = stripForSpeech(text)
          if (!speech) return
          firstClause = speech
          // 建立當下立即接住 rejection，避免 streamReply 尚未結束前觸發 Node unhandledRejection 直接中斷程序。
          ttsPromise = providers
            .streamTts(
              speech,
              {
                onFirstChunk: (ms) => {
                  ttsTtfbMs = ms
                  if (firstAudioAt === null) firstAudioAt = Date.now()
                },
                onPcmChunk: (chunk) => {
                  if (outDir) pcmOutChunks.push(chunk)
                }
              },
              abort.signal
            )
            .then(
              () => undefined,
              (error: unknown) => {
                ttsError = error
              }
            )
        }

        const llm = await providers.streamReply(
          DEFAULT_SYSTEM_PROMPT,
          [],
          stt.transcript,
          (delta) => {
            clauseBuffer += delta
            const split = splitTextIntoClauses(clauseBuffer, false)
            clauseBuffer = split.rest
            if (split.clauses.length > 0 && split.clauses[0]) {
              startFirstClauseTts(split.clauses[0])
            }
          },
          abort.signal
        )
        llmTtftMs = llm.ttftMs
        if (!ttsPromise && clauseBuffer.trim()) {
          startFirstClauseTts(clauseBuffer.trim())
        }
        if (ttsPromise) await ttsPromise
        if (ttsError !== null) throw ttsError

        const hasAudio = firstAudioAt !== null
        const ttfaMs =
          hasAudio && firstAudioAt !== null ? Math.max(0, firstAudioAt - startAt) : null
        if (llm.ttftMs !== null) llmTtftMsList.push(llm.ttftMs)
        if (ttsTtfbMs !== null) ttsTtfbMsList.push(ttsTtfbMs)
        if (ttfaMs !== null) ttfaMsList.push(ttfaMs)

        if (outDir && pcmOutChunks.length > 0) {
          const merged = concatBytes(pcmOutChunks)
          const outName = `${basename(file, ".wav")}-run${r}-${config.ttsProvider}.wav`
          writeFileSync(join(outDir, outName), wavFromPcm(merged, PIPELINE_OUTPUT_SAMPLE_RATE))
        }

        samples.push({
          file: basename(file),
          run: r,
          status: hasAudio ? "ok" : "missing_audio",
          sttMs: stt.latencyMs,
          llmTtftMs: llm.ttftMs,
          ttsTtfbMs,
          ttfaMs,
          firstClauseChars: firstClause ? firstClause.length : 0,
          ...(showTranscript ? { transcript: stt.transcript } : {})
        })
      } catch (error) {
        abort.abort()
        if (ttsPromise) await ttsPromise
        // 單次失敗僅記錄錯誤樣本與代碼並繼續跑完其餘樣本，避免整份基準報告歸零。
        const errorCode =
          error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120)
        samples.push({
          file: basename(file),
          run: r,
          status: "error",
          error: errorCode,
          sttMs,
          llmTtftMs,
          ttsTtfbMs,
          ttfaMs: null,
          firstClauseChars: firstClause ? firstClause.length : 0
        })
      }
    }
  }

  const successCount = samples.filter((s) => s.status === "ok").length
  const failedCount = samples.length - successCount

  console.log(
    JSON.stringify(
      {
        mode: "live",
        sttProvider: config.sttProvider,
        ttsProvider: config.ttsProvider,
        llmModel: config.llmModel,
        summary: {
          count: samples.length,
          successCount,
          failedCount,
          sttP50Ms: maybePercentile(sttMsList, 50),
          sttP95Ms: maybePercentile(sttMsList, 95),
          llmTtftP50Ms: maybePercentile(llmTtftMsList, 50),
          llmTtftP95Ms: maybePercentile(llmTtftMsList, 95),
          ttsTtfbP50Ms: maybePercentile(ttsTtfbMsList, 50),
          ttsTtfbP95Ms: maybePercentile(ttsTtfbMsList, 95),
          ttfaP50Ms: maybePercentile(ttfaMsList, 50),
          ttfaP95Ms: maybePercentile(ttfaMsList, 95)
        },
        samples
      },
      null,
      2
    )
  )
  if (successCount === 0) {
    process.exitCode = 1
  }
}

const args = process.argv.slice(2)
if (args.includes("--dry-run")) {
  runDryRun()
  process.exit(0)
}

void runLiveBenchmark(args).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
