import { describe, it, expect, vi, afterEach } from "vitest"
import { fetchVoiceContent, sendMessage, sendVoice } from "../../src/telegram/client"

describe("sendMessage", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("posts to the sendMessage endpoint with an optional custom keyboard", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchSpy)

    await sendMessage("42", "hello", "bot-token", [{ text: "今天不想回答" }, { text: "換一題" }])

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("https://api.telegram.org/botbot-token/sendMessage")
    const body = JSON.parse(init.body as string)
    expect(body.chat_id).toBe("42")
    expect(body.reply_markup.keyboard).toEqual([[{ text: "今天不想回答" }], [{ text: "換一題" }]])
  })

  it("returns false on a non-ok response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500 }))
    expect(await sendMessage("42", "hi", "bot-token")).toBe(false)
  })
})

describe("sendVoice", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("posts a voice URL with duration in seconds", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchSpy)

    await sendVoice("42", "https://voice.example.com/a.ogg", 12, "bot-token")

    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toEqual({
      chat_id: "42",
      voice: "https://voice.example.com/a.ogg",
      duration: 12
    })
  })

  it("posts a voice URL with an optional custom keyboard", async () => {
    // 驗證語音訊息在攜帶快速回覆按鈕時，能夠正確將其轉換為 Telegram 的 reply_markup 欄位。
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchSpy)

    await sendVoice("42", "https://voice.example.com/a.ogg", 12, "bot-token", [
      { text: "今天不想回答" },
      { text: "換一題" }
    ])

    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    const body = JSON.parse(init.body as string)
    expect(body.reply_markup.keyboard).toEqual([[{ text: "今天不想回答" }], [{ text: "換一題" }]])
  })
})

describe("fetchVoiceContent", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("resolves file_path via getFile then downloads the content", async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, result: { file_path: "voice/f1.oga" } })
      })
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })
    vi.stubGlobal("fetch", fetchSpy)

    const result = await fetchVoiceContent("file-1", "bot-token")

    expect(fetchSpy).toHaveBeenNthCalledWith(
      1,
      "https://api.telegram.org/botbot-token/getFile?file_id=file-1"
    )
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      "https://api.telegram.org/file/botbot-token/voice/f1.oga"
    )
    expect(result?.bytes.byteLength).toBe(8)
    expect(result?.mimeType).toBe("audio/ogg")
  })

  it("returns null when getFile fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 400 }))
    expect(await fetchVoiceContent("file-1", "bot-token")).toBeNull()
  })

  it("returns null instead of throwing when fetch rejects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")))
    expect(await fetchVoiceContent("file-1", "bot-token")).toBeNull()
  })
})
