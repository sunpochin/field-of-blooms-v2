// 音箱形態延遲極限量測腳本（搭配 src/routes/speakerTurn.ts）。
//
// 用法：
//   SPEAKER_DEVICE_SECRET=... npm run speaker:latency -- \
//     --url https://<worker-host>/speaker/v1/turn \
//     [--n 10] [--file a.wav --file b.wav | --record 4] [--no-play]
//
// --file：預錄 WAV，多個檔案輪流用（round-robin）
// --record <秒>：用 sox 從 Mac 麥克風錄一段（需 `brew install sox`）
// --no-play：不播回覆語音（純量測）
//
// 量測欄位：
//   sttMs / chatMs / ttsMs / totalMs  — Worker 回報的伺服器端各段耗時
//   requestMs                          — POST 全程 wall-clock（含網路）
//   downloadMs                         — 下載 R2 回覆語音的 wall-clock
//   e2eMs = requestMs + downloadMs     — 「說完話到可以開始播」的裝置真實路徑

import { createHmac } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"

// 與 Worker 端 chat.ts 的 CAP_MESSAGE 同步：拿到罐頭收尾句代表當天聊天額度已滿，
// chatMs 會趨近 0，該筆數據要標註失真。
const CAP_MESSAGE_PREFIX = "今天跟老師聊了好多"

// 最壞情況：三段各 15s timeout ＋ callGemini 429/503 重試，可能超過 60s——
// 那正是我們要量的極限，所以 timeout 放到 120s 而不是提早放棄。
const FETCH_TIMEOUT_MS = 120_000

interface RunResult {
  ok: boolean
  failedStage?: string
  capped?: boolean
  sttMs?: number
  chatMs?: number
  ttsMs?: number
  totalMs?: number
  requestMs: number
  downloadMs?: number
  e2eMs?: number
}

interface TurnResponse {
  ok: boolean
  failedStage?: string
  transcript?: string
  reply?: string
  audio?: { url: string; durationMs: number }
  timings?: { sttMs?: number; chatMs?: number; ttsMs?: number; totalMs: number }
}

const parseArgs = (argv: string[]) => {
  const files: string[] = []
  let url = ""
  let n = 10
  let recordSec = 0
  let play = true
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--url") url = argv[++i]
    else if (a === "--n") n = Number(argv[++i])
    else if (a === "--file") files.push(argv[++i])
    else if (a === "--record") recordSec = Number(argv[++i])
    else if (a === "--no-play") play = false
    else {
      console.error(`未知參數：${a}`)
      process.exit(1)
    }
  }
  return { url, n, files, recordSec, play }
}

const recordWithSox = (seconds: number): string => {
  const check = spawnSync("sox", ["--version"], { stdio: "ignore" })
  if (check.error || check.status !== 0) {
    console.error("找不到 sox，請先 `brew install sox`，或改用 --file 指定預錄 WAV")
    process.exit(1)
  }
  const out = join(tmpdir(), `speaker-latency-${Date.now()}.wav`)
  console.log(`🎙  錄音 ${seconds} 秒，請開始說話…`)
  // 24kHz mono 16-bit，與 Worker 端 TTS 輸出同格式
  const rec = spawnSync(
    "sox",
    ["-d", "-r", "24000", "-c", "1", "-b", "16", out, "trim", "0", String(seconds)],
    { stdio: "inherit" }
  )
  if (rec.status !== 0) {
    console.error("sox 錄音失敗")
    process.exit(1)
  }
  return out
}

const percentile = (sorted: number[], p: number): number => {
  if (sorted.length === 0) return NaN
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, idx)]
}

const summarize = (label: string, values: number[]): string => {
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 0) return `${label.padEnd(12)} （無資料）`
  const fmt = (v: number) => String(Math.round(v)).padStart(7)
  return (
    `${label.padEnd(12)} p50=${fmt(percentile(sorted, 50))}  p95=${fmt(percentile(sorted, 95))}` +
    `  min=${fmt(sorted[0])}  max=${fmt(sorted[sorted.length - 1])}  (n=${sorted.length})`
  )
}

const runOnce = async (
  url: string,
  secret: string,
  wavBytes: Buffer,
  play: boolean
): Promise<RunResult> => {
  const signature = createHmac("sha256", secret).update(wavBytes).digest("base64")

  const tReq = Date.now()
  let res: Response
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "audio/wav", "x-speaker-signature": signature },
      body: new Uint8Array(wavBytes),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })
  } catch (err) {
    return { ok: false, failedStage: `network(${String(err)})`, requestMs: Date.now() - tReq }
  }
  // Cloudflare 的 502/504 錯誤頁是 HTML 不是 JSON——解析失敗也是量測資料，
  // 記成失敗繼續跑，不讓腳本中途崩潰。
  let body: TurnResponse | null = null
  try {
    body = (await res.json()) as TurnResponse
  } catch {
    body = null
  }
  const requestMs = Date.now() - tReq

  if (!res.ok || !body?.ok || !body.audio) {
    return {
      ok: false,
      failedStage: body?.failedStage ?? `http_${res.status}`,
      ...body?.timings,
      requestMs
    }
  }

  const tDl = Date.now()
  let audioBytes: ArrayBuffer
  try {
    const audioRes = await fetch(body.audio.url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!audioRes.ok) {
      return {
        ok: false,
        failedStage: `audio_download_${audioRes.status}`,
        ...body.timings,
        requestMs
      }
    }
    audioBytes = await audioRes.arrayBuffer()
  } catch (err) {
    return { ok: false, failedStage: `audio_download(${String(err)})`, ...body.timings, requestMs }
  }
  const downloadMs = Date.now() - tDl

  const capped = body.reply?.startsWith(CAP_MESSAGE_PREFIX) ?? false
  console.log(`  逐字稿：${body.transcript}`)
  console.log(`  回覆　：${body.reply}${capped ? "（⚠️ 每日上限罐頭句，chatMs 失真）" : ""}`)

  if (play) {
    const wavPath = join(tmpdir(), `speaker-reply-${Date.now()}.wav`)
    writeFileSync(wavPath, Buffer.from(audioBytes))
    spawnSync("afplay", [wavPath], { stdio: "ignore" })
  }

  return { ok: true, capped, ...body.timings, requestMs, downloadMs, e2eMs: requestMs + downloadMs }
}

const main = async () => {
  const { url, n, files, recordSec, play } = parseArgs(process.argv.slice(2))
  const secret = process.env.SPEAKER_DEVICE_SECRET

  if (!url) {
    console.error("缺 --url（例：--url https://<worker-host>/speaker/v1/turn）")
    process.exit(1)
  }
  if (!secret) {
    console.error("缺環境變數 SPEAKER_DEVICE_SECRET")
    process.exit(1)
  }
  if (files.length === 0 && recordSec <= 0) {
    console.error("要嘛 --file <wav>（可多個），要嘛 --record <秒>")
    process.exit(1)
  }

  const wavPaths = files.length > 0 ? files : [recordWithSox(recordSec)]
  const wavBuffers = wavPaths.map((p) => readFileSync(p))

  console.log(`\n開始量測：${n} 次 → ${url}\n`)
  const results: RunResult[] = []
  for (let i = 0; i < n; i++) {
    const wav = wavBuffers[i % wavBuffers.length]
    console.log(`--- Run ${i + 1}/${n}（${wavPaths[i % wavPaths.length]}，${wav.length} bytes）---`)
    const r = await runOnce(url, secret, wav, play)
    results.push(r)
    if (r.ok) {
      console.log(
        `  stt=${r.sttMs}ms chat=${r.chatMs}ms tts=${r.ttsMs}ms | ` +
          `server=${r.totalMs}ms request=${r.requestMs}ms download=${r.downloadMs}ms e2e=${r.e2eMs}ms`
      )
    } else {
      console.log(`  ❌ 失敗於 ${r.failedStage}（request=${r.requestMs}ms）`)
    }
  }

  const okRuns = results.filter((r) => r.ok)
  const failures = results.filter((r) => !r.ok)
  const cappedCount = okRuns.filter((r) => r.capped).length
  const pick = (key: keyof RunResult) =>
    okRuns.map((r) => r[key]).filter((v): v is number => typeof v === "number")

  console.log(`\n========== 量測結果（單位 ms）==========`)
  console.log(summarize("sttMs", pick("sttMs")))
  console.log(summarize("chatMs", pick("chatMs")))
  console.log(summarize("ttsMs", pick("ttsMs")))
  console.log(summarize("totalMs", pick("totalMs")))
  console.log(summarize("requestMs", pick("requestMs")))
  console.log(summarize("downloadMs", pick("downloadMs")))
  console.log(summarize("e2eMs", pick("e2eMs")))
  const overheads = okRuns
    .filter((r) => typeof r.requestMs === "number" && typeof r.totalMs === "number")
    .map((r) => r.requestMs - (r.totalMs as number))
  console.log(summarize("網路overhead", overheads))
  console.log(`失敗：${failures.length}/${results.length}`)
  for (const f of failures) console.log(`  - ${f.failedStage}`)
  if (cappedCount > 0) {
    console.log(`⚠️ 有 ${cappedCount} 筆拿到每日上限罐頭句，chatMs 統計偏低`)
  }
  console.log(`\ne2eMs ＝ 未來音箱「說完話 → 可以開始播回覆」的真實路徑（POST ＋ 下載 R2 語音）`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
