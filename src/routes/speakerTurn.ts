import { Hono } from "hono"
import type { Env } from "../config/env"
import { verifySpeakerSignature } from "../speaker/signature"
import { generateMomReply, transcribeVoice } from "../domain/chat"
import { synthesizeToR2 } from "../voice/tts"
import { safeLog } from "../privacy/logGuard"

// 音箱形態延遲極限 spike（PROGRESS.md「音箱形態」）：
// 收一段 WAV → 跑既有 STT → Chat → TTS 管線 → 回傳文字＋語音 URL＋每段耗時。
// 用來量測「媽媽說完話到聽到回覆」的 p50/p95 極限，搭配 scripts/speaker-latency.ts。
//
// 刻意的取捨（spike 專屬，正式音箱版要重新決定）：
// - 不呼叫 recordExchange：測試對話不進 chat_turns 歷史、不佔每日聊天上限，
//   不汙染媽媽的真實對話脈絡。generateMomReply 仍讀真實歷史與 family facts，
//   這讓量測情境更接近真實。
// - 失敗只 safeLog 不發 ops alert：自己打的測試流量不該吵到告警通道；
//   正式音箱端點的失敗必須告警（fail loudly 鐵律）。
// - 同步在 handler 內跑完三段，不用 waitUntil：呼叫端就是要等結果計時。

// 約 40 秒的 24kHz mono 16-bit WAV。防濫用，也遠低於 Gemini inline 20MB 上限。
const MAX_BODY_BYTES = 2 * 1024 * 1024

interface StageTimings {
  sttMs?: number
  chatMs?: number
  ttsMs?: number
  totalMs: number
}

export const speakerTurnRoute = new Hono<{ Bindings: Env }>()

speakerTurnRoute.post("/speaker/v1/turn", async (c) => {
  const env = c.env
  // secret 未設定＝功能未啟用，直接裝作端點不存在
  if (!env.SPEAKER_DEVICE_SECRET) return c.notFound()

  // 第一道防線：讀 body 前先看 Content-Length，超大 payload 不進記憶體
  // （Worker 記憶體上限 128MB）。header 可造假或缺席，讀完後仍要實測大小。
  const contentLength = Number(c.req.header("content-length") ?? "0")
  if (!Number.isFinite(contentLength) || contentLength > MAX_BODY_BYTES) {
    safeLog({ type: "speaker_body_too_large", status: contentLength })
    return c.json({ ok: false, error: "body too large" }, 413)
  }

  const rawBody = await c.req.arrayBuffer()
  if (rawBody.byteLength === 0) return c.json({ ok: false, error: "empty body" }, 400)
  if (rawBody.byteLength > MAX_BODY_BYTES) {
    safeLog({ type: "speaker_body_too_large", status: rawBody.byteLength })
    return c.json({ ok: false, error: "body too large" }, 413)
  }

  const signature = c.req.header("x-speaker-signature") ?? null
  const isValid = await verifySpeakerSignature(rawBody, signature, env.SPEAKER_DEVICE_SECRET)
  if (!isValid) {
    safeLog({ type: "speaker_invalid_signature", status: 401 })
    return c.json({ ok: false, error: "invalid signature" }, 401)
  }

  const mimeType = c.req.header("content-type") ?? "audio/wav"
  const t0 = Date.now()

  const failWith = (failedStage: "stt" | "chat" | "tts", timings: StageTimings) => {
    // 失敗也是量測資料：回部分 timings 讓腳本統計失敗率與失敗點
    safeLog({ type: "speaker_turn_failed", detail: JSON.stringify({ failedStage, ...timings }) })
    return c.json({ ok: false, failedStage, timings }, 502)
  }

  const transcript = await transcribeVoice(env, rawBody, mimeType)
  const sttMs = Date.now() - t0
  if (!transcript) return failWith("stt", { sttMs, totalMs: Date.now() - t0 })

  const tChat = Date.now()
  const reply = await generateMomReply(env, env.DB, { mode: "chat", momText: transcript })
  const chatMs = Date.now() - tChat
  if (!reply) return failWith("chat", { sttMs, chatMs, totalMs: Date.now() - t0 })

  const tTts = Date.now()
  const voice = await synthesizeToR2(env, reply)
  const ttsMs = Date.now() - tTts
  if (!voice) return failWith("tts", { sttMs, chatMs, ttsMs, totalMs: Date.now() - t0 })

  const timings: StageTimings = { sttMs, chatMs, ttsMs, totalMs: Date.now() - t0 }
  // 只記 timings 不記內容（logGuard 慣例：對話內容不落 log）
  safeLog({ type: "speaker_turn_ok", detail: JSON.stringify(timings) })

  return c.json({
    ok: true,
    transcript,
    reply,
    audio: { url: voice.url, durationMs: voice.durationMs },
    timings
  })
})
