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

  it("returns false on a non-ok response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500 }))
    expect(await pushText("U1", "hello", "token")).toBe(false)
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
})
