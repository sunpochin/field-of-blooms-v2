// 檔案用途：驗證 LINE Messaging API client 的送出格式與錯誤日誌。
// 所在層：test/line；覆蓋 push/reply/audio 與非 2xx 回應記錄。
// 主要關聯：src/line/client.ts 與 src/privacy/logGuard.ts。

import { describe, it, expect, vi, afterEach } from "vitest"
import { fetchAudioContent, pushAudio, pushText, replyText } from "../../src/line/client"

describe("pushText", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("sends the exact JSON shape LINE's Push API expects, with an optional quick reply", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchSpy)

    await pushText("U1", "hello", "token", [
      { type: "action", action: { type: "message", label: "換一題", text: "換一題" } }
    ])

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("https://api.line.me/v2/bot/message/push")
    expect(JSON.parse(init.body as string)).toEqual({
      to: "U1",
      messages: [
        {
          type: "text",
          text: "hello",
          quickReply: {
            items: [
              { type: "action", action: { type: "message", label: "換一題", text: "換一題" } }
            ]
          }
        }
      ]
    })
  })

  it("returns false and logs HTTP status on a non-ok response", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 429 }))

    expect(await pushText("U1", "hello", "token")).toBe(false)
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('"type":"line_api_error"'))
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('"status":429'))
    logSpy.mockRestore()
  })
})

describe("replyText", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("posts to the reply endpoint with the reply token", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchSpy)

    await replyText("reply-token", "hi", "token")

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("https://api.line.me/v2/bot/message/reply")
    expect(JSON.parse(init.body as string)).toMatchObject({ replyToken: "reply-token" })
  })
})

describe("pushAudio", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("sends an audio message with originalContentUrl and duration", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchSpy)

    await pushAudio("U1", "https://voice.example.com/a.m4a", 5000, "token")

    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toEqual({
      to: "U1",
      messages: [
        { type: "audio", originalContentUrl: "https://voice.example.com/a.m4a", duration: 5000 }
      ]
    })
  })

  it("clamps duration 0 to 1 ms so LINE never rejects with 400", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchSpy)

    await pushAudio("U1", "https://voice.example.com/a.m4a", 0, "token")

    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toEqual({
      to: "U1",
      messages: [
        { type: "audio", originalContentUrl: "https://voice.example.com/a.m4a", duration: 1 }
      ]
    })
  })
})

describe("fetchAudioContent", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("returns the bytes and normalized mime type on success", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: new Headers({ "content-type": "audio/m4a; codecs=aac" }),
        arrayBuffer: async () => new ArrayBuffer(4)
      })
    )

    const result = await fetchAudioContent("msg-1", "token")

    expect(result?.mimeType).toBe("audio/m4a")
    expect(result?.bytes.byteLength).toBe(4)
  })

  it("returns null when LINE responds with a non-ok status", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }))
    expect(await fetchAudioContent("msg-1", "token")).toBeNull()
  })

  it("returns null instead of throwing when fetch itself rejects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")))
    expect(await fetchAudioContent("msg-1", "token")).toBeNull()
  })

  it("cancels body without buffering when image Content-Length exceeds maxBytes", async () => {
    const { fetchImageContent } = await import("../../src/line/client")
    const cancel = vi.fn().mockResolvedValue(undefined)
    const arrayBuffer = vi.fn().mockResolvedValue(new ArrayBuffer(4))
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: new Headers({
          "content-type": "image/jpeg",
          "content-length": String(10 * 1024 * 1024 + 1)
        }),
        body: { cancel },
        arrayBuffer
      })
    )

    const result = await fetchImageContent("msg-huge", "token")
    expect(result).toEqual({
      bytes: new ArrayBuffer(0),
      mimeType: "image/jpeg",
      tooLarge: true
    })
    expect(cancel).toHaveBeenCalledOnce()
    expect(arrayBuffer).not.toHaveBeenCalled()
  })
})
