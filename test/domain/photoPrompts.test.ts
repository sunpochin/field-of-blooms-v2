// 檔案用途：測試 LINE 一鍵新增老照片懷舊題的指令解析、敏感詞阻擋、格式驗證、R2 寫入、失敗告警與跨戶隔離。
// 所在層：test/domain；搭配真實 SQLite FakeD1 驗證 prompts + config 原子寫入與多租戶查詢邊界。
// 主要關聯：src/domain/photoPrompts.ts、src/db/repo.ts 與 src/config/r2Keys.ts。

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Env } from "../../src/config/env"
import { FakeD1 } from "../testUtils/fakeD1"

vi.mock("../../src/line/client", () => ({
  replyText: vi.fn().mockResolvedValue(true),
  pushText: vi.fn().mockResolvedValue(true),
  fetchImageContent: vi.fn()
}))

vi.mock("../../src/ops/alert", () => ({
  sendOpsAlert: vi.fn().mockResolvedValue(undefined)
}))

const lineClient = await import("../../src/line/client")
const opsAlert = await import("../../src/ops/alert")
const repo = await import("../../src/db/repo")
const {
  DEFAULT_PHOTO_FOLLOW_UP,
  DEFAULT_PHOTO_QUESTION,
  MAX_PHOTO_BYTES,
  PHOTO_DRAFT_TTL_MS,
  cancelPhotoPromptDraft,
  detectAllowedImageFormat,
  handleAdminNonImageWhileDrafting,
  handleAdminPhotoUpload,
  parsePhotoCommand,
  stagePhotoPromptDraft
} = await import("../../src/domain/photoPrompts")

const asD1 = (fake: FakeD1) => fake as unknown as D1Database

const makeJpegBytes = (extraSize = 0): ArrayBuffer => {
  const bytes = new Uint8Array(4 + extraSize)
  bytes[0] = 0xff
  bytes[1] = 0xd8
  bytes[2] = 0xff
  bytes[3] = 0xe0
  return bytes.buffer
}

const makePngBytes = (): ArrayBuffer =>
  new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]).buffer

const textToArrayBuffer = (text: string): ArrayBuffer => {
  const encoded = new TextEncoder().encode(text)
  const copy = new ArrayBuffer(encoded.byteLength)
  new Uint8Array(copy).set(encoded)
  return copy
}

const makeEnv = (overrides: Partial<Env> = {}): Env => ({
  DB: undefined as unknown as D1Database,
  VOICE_BUCKET: {
    put: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined)
  } as unknown as R2Bucket,
  VOICE_PUBLIC_BASE_URL: "https://pub.example/",
  LINE_CHANNEL_SECRET: "secret",
  LINE_CHANNEL_ACCESS_TOKEN: "token",
  MOM_LINE_USER_ID: "MOM",
  SON_LINE_USER_ID: "SON",
  ...overrides
})

describe("parsePhotoCommand", () => {
  it("parses default question, custom question, follow-up, and cancel command", () => {
    expect(parsePhotoCommand("新增照片")).toEqual({
      action: "stage",
      question: DEFAULT_PHOTO_QUESTION,
      followUp: DEFAULT_PHOTO_FOLLOW_UP,
      usedDefaultQuestion: true
    })
    expect(parsePhotoCommand("新增照片：這張是誰？｜那天去哪裡玩？")).toEqual({
      action: "stage",
      question: "這張是誰？",
      followUp: "那天去哪裡玩？",
      usedDefaultQuestion: false
    })
    expect(parsePhotoCommand("加照片 外婆年輕時 | 還記得那件衣服嗎？")).toEqual({
      action: "stage",
      question: "外婆年輕時",
      followUp: "還記得那件衣服嗎？",
      usedDefaultQuestion: false
    })
    expect(parsePhotoCommand("取消照片")).toEqual({ action: "cancel" })
  })

  it("ignores casual messages containing photo words without command separator", () => {
    expect(parsePhotoCommand("老照片真好看")).toBeNull()
    expect(parsePhotoCommand("今天天氣好好")).toBeNull()
  })
})

describe("detectAllowedImageFormat", () => {
  it("accepts valid JPEG and PNG magic bytes and rejects non-images or oversized files", () => {
    expect(detectAllowedImageFormat(makeJpegBytes())).toEqual({
      ext: "jpg",
      mimeType: "image/jpeg"
    })
    expect(detectAllowedImageFormat(makePngBytes())).toEqual({
      ext: "png",
      mimeType: "image/png"
    })
    expect(detectAllowedImageFormat(new ArrayBuffer(0))).toBeNull()
    expect(detectAllowedImageFormat(textToArrayBuffer("<svg></svg>"))).toBeNull()
    expect(detectAllowedImageFormat(makeJpegBytes(MAX_PHOTO_BYTES))).toBeNull()
  })
})

describe("photo prompt upload workflow", () => {
  let fake: FakeD1

  beforeEach(() => {
    fake = new FakeD1()
    fake.addHousehold({ id: 1 })
    fake.addHousehold({ id: 2 })
    vi.clearAllMocks()
  })

  it("rejects blocked/testing wording when staging a photo question", async () => {
    const cmd = parsePhotoCommand("新增照片 妳忘了嗎？這是誰")
    if (!cmd || cmd.action !== "stage") throw new Error("expected stage command")

    const reply = await stagePhotoPromptDraft(asD1(fake), 1, "SON", cmd, 1000)

    expect(reply).toContain("壓力")
    expect(fake.config.has("photo_draft:1:SON")).toBe(false)
  })

  it("stages, uploads to photos/<householdId>/<uuid>.jpg, inserts D1 prompt+owner, and confirms", async () => {
    const cmd = parsePhotoCommand("新增照片 這是哪一年去花蓮拍的？｜那天吃了什麼？")
    if (!cmd || cmd.action !== "stage") throw new Error("expected stage command")
    const stageReply = await stagePhotoPromptDraft(asD1(fake), 2, "ADMIN_2", cmd, 1000)
    expect(stageReply).toContain("10 分鐘內")

    const put = vi.fn().mockResolvedValue(undefined)
    const env = makeEnv({
      VOICE_BUCKET: { put, delete: vi.fn() } as unknown as R2Bucket
    })
    vi.mocked(lineClient.fetchImageContent).mockResolvedValueOnce({
      bytes: makeJpegBytes(10),
      mimeType: "image/jpeg"
    })

    await handleAdminPhotoUpload(env, asD1(fake), {
      householdId: 2,
      senderId: "ADMIN_2",
      messageId: "img-1",
      replyToken: "r1",
      isAuthorized: true,
      nowMs: 2000
    })

    expect(put).toHaveBeenCalledOnce()
    const [key, , options] = put.mock.calls[0] as [
      string,
      ArrayBuffer,
      { httpMetadata: { contentType: string } }
    ]
    expect(key).toMatch(/^photos\/2\/[0-9a-f-]+\.jpg$/)
    expect(options.httpMetadata.contentType).toBe("image/jpeg")

    // 草稿已清空且已確認回覆
    expect(fake.config.has("photo_draft:2:ADMIN_2")).toBe(false)
    expect(lineClient.replyText).toHaveBeenCalledWith(
      "r1",
      expect.stringContaining("已新增老照片懷舊題"),
      "token"
    )

    // 跨戶隔離驗證：家庭 2 看得到、家庭 1 看不到
    const hh2Prompt = await repo.pickNextPrompt(asD1(fake), "2026-12-29", undefined, 2)
    const hh1Prompt = await repo.pickNextPrompt(asD1(fake), "2026-12-29", undefined, 1)
    expect(hh2Prompt?.image_url).toBe(`https://pub.example/${key}`)
    expect(hh1Prompt).toBeNull()
    expect(await repo.getPromptById(asD1(fake), hh2Prompt!.id, 1)).toBeNull()
    expect(await repo.getPromptById(asD1(fake), hh2Prompt!.id, 2)).not.toBeNull()
  })

  it("denies non-admin upload without downloading or storing", async () => {
    const env = makeEnv()

    await handleAdminPhotoUpload(env, asD1(fake), {
      householdId: 1,
      senderId: "FAMILY",
      messageId: "img-x",
      replyToken: "r-deny",
      isAuthorized: false
    })

    expect(lineClient.fetchImageContent).not.toHaveBeenCalled()
    expect(lineClient.replyText).toHaveBeenCalledWith(
      "r-deny",
      expect.stringContaining("只有家庭管理員"),
      "token"
    )
  })

  it("prompts caregiver for caption when image arrives without a staged draft", async () => {
    const env = makeEnv()

    await handleAdminPhotoUpload(env, asD1(fake), {
      householdId: 1,
      senderId: "SON",
      messageId: "img-no-draft",
      replyToken: "r-guide",
      isAuthorized: true
    })

    expect(lineClient.fetchImageContent).not.toHaveBeenCalled()
    expect(lineClient.replyText).toHaveBeenCalledWith(
      "r-guide",
      expect.stringContaining("新增照片"),
      "token"
    )
  })

  it("clears expired drafts and asks caregiver to restart", async () => {
    const cmd = parsePhotoCommand("新增照片 舊照片")
    if (!cmd || cmd.action !== "stage") throw new Error("expected stage command")
    await stagePhotoPromptDraft(asD1(fake), 1, "SON", cmd, 1000)

    await handleAdminPhotoUpload(makeEnv(), asD1(fake), {
      householdId: 1,
      senderId: "SON",
      messageId: "img-expired",
      replyToken: "r-exp",
      isAuthorized: true,
      nowMs: 1000 + PHOTO_DRAFT_TTL_MS + 1
    })

    expect(fake.config.has("photo_draft:1:SON")).toBe(false)
    expect(lineClient.replyText).toHaveBeenCalledWith(
      "r-exp",
      expect.stringContaining("逾時"),
      "token"
    )
  })

  it("rejects non-image payloads while keeping the staged draft for retry", async () => {
    const cmd = parsePhotoCommand("新增照片 這是外公")
    if (!cmd || cmd.action !== "stage") throw new Error("expected stage command")
    await stagePhotoPromptDraft(asD1(fake), 1, "SON", cmd, 1000)
    vi.mocked(lineClient.fetchImageContent).mockResolvedValueOnce({
      bytes: textToArrayBuffer("<html>not an image</html>"),
      mimeType: "image/jpeg"
    })

    await handleAdminPhotoUpload(makeEnv(), asD1(fake), {
      householdId: 1,
      senderId: "SON",
      messageId: "img-bad",
      replyToken: "r-bad",
      isAuthorized: true,
      nowMs: 2000
    })

    expect(fake.config.has("photo_draft:1:SON")).toBe(true)
    expect(lineClient.replyText).toHaveBeenCalledWith(
      "r-bad",
      expect.stringContaining("不是支援的圖片格式"),
      "token"
    )
  })

  it("fails loudly and preserves draft when R2 put fails or R2 is missing", async () => {
    const cmd = parsePhotoCommand("新增照片 廚房合影")
    if (!cmd || cmd.action !== "stage") throw new Error("expected stage command")
    await stagePhotoPromptDraft(asD1(fake), 1, "SON", cmd, 1000)

    await handleAdminPhotoUpload(makeEnv({ VOICE_BUCKET: undefined }), asD1(fake), {
      householdId: 1,
      senderId: "SON",
      messageId: "img-nobucket",
      replyToken: "r-nb",
      isAuthorized: true,
      nowMs: 2000
    })
    expect(opsAlert.sendOpsAlert).toHaveBeenCalledTimes(1)
    expect(fake.config.has("photo_draft:1:SON")).toBe(true)

    vi.clearAllMocks()
    vi.mocked(lineClient.fetchImageContent).mockResolvedValueOnce({
      bytes: makePngBytes(),
      mimeType: "image/png"
    })
    const failingPut = vi.fn().mockRejectedValue(new Error("R2 down"))
    await handleAdminPhotoUpload(
      makeEnv({ VOICE_BUCKET: { put: failingPut, delete: vi.fn() } as unknown as R2Bucket }),
      asD1(fake),
      {
        householdId: 1,
        senderId: "SON",
        messageId: "img-r2-err",
        replyToken: "r-err",
        isAuthorized: true,
        nowMs: 3000
      }
    )

    expect(opsAlert.sendOpsAlert).toHaveBeenCalledTimes(1)
    expect(fake.config.has("photo_draft:1:SON")).toBe(true)
    expect(lineClient.replyText).toHaveBeenCalledWith(
      "r-err",
      expect.stringContaining("照片存檔失敗"),
      "token"
    )
  })

  it("cleans up the R2 object and alerts loudly if D1 insert fails", async () => {
    const cmd = parsePhotoCommand("新增照片 公園散步")
    if (!cmd || cmd.action !== "stage") throw new Error("expected stage command")
    await stagePhotoPromptDraft(asD1(fake), 1, "SON", cmd, 1000)
    vi.mocked(lineClient.fetchImageContent).mockResolvedValueOnce({
      bytes: makePngBytes(),
      mimeType: "image/png"
    })
    const put = vi.fn().mockResolvedValue(undefined)
    const del = vi.fn().mockResolvedValue(undefined)
    vi.spyOn(repo, "createPhotoPrompt").mockRejectedValueOnce(new Error("D1 down"))

    await handleAdminPhotoUpload(
      makeEnv({ VOICE_BUCKET: { put, delete: del } as unknown as R2Bucket }),
      asD1(fake),
      {
        householdId: 1,
        senderId: "SON",
        messageId: "img-d1-err",
        replyToken: "r-d1",
        isAuthorized: true,
        nowMs: 2000
      }
    )

    const uploadedKey = put.mock.calls[0]?.[0] as string
    expect(del).toHaveBeenCalledWith(uploadedKey)
    expect(opsAlert.sendOpsAlert).toHaveBeenCalledTimes(1)
    expect(fake.config.has("photo_draft:1:SON")).toBe(true)
    expect(lineClient.replyText).toHaveBeenCalledWith(
      "r-d1",
      expect.stringContaining("寫入懷舊題庫失敗"),
      "token"
    )
  })

  it("falls back to DM pushText when replyToken has expired", async () => {
    const cmd = parsePhotoCommand("新增照片 陽台種花")
    if (!cmd || cmd.action !== "stage") throw new Error("expected stage command")
    await stagePhotoPromptDraft(asD1(fake), 1, "SON", cmd, 1000)
    vi.mocked(lineClient.fetchImageContent).mockResolvedValueOnce({
      bytes: makeJpegBytes(),
      mimeType: "image/jpeg"
    })
    vi.mocked(lineClient.replyText).mockResolvedValueOnce(false)

    await handleAdminPhotoUpload(makeEnv(), asD1(fake), {
      householdId: 1,
      senderId: "SON",
      messageId: "img-fallback",
      replyToken: "expired-token",
      isAuthorized: true,
      nowMs: 2000
    })

    expect(lineClient.pushText).toHaveBeenCalledWith(
      "SON",
      expect.stringContaining("已新增老照片懷舊題"),
      "token"
    )
  })

  it("supports cancelling a draft and reminding on sticker while drafting", async () => {
    expect(await cancelPhotoPromptDraft(asD1(fake), 1, "SON")).toContain("沒有等待上傳")
    const cmd = parsePhotoCommand("新增照片 老家")
    if (!cmd || cmd.action !== "stage") throw new Error("expected stage command")
    await stagePhotoPromptDraft(asD1(fake), 1, "SON", cmd, 1000)

    await handleAdminNonImageWhileDrafting(makeEnv(), asD1(fake), 1, "SON", "r-sticker", 2000)
    expect(lineClient.replyText).toHaveBeenCalledWith(
      "r-sticker",
      expect.stringContaining("不是圖片檔案"),
      "token"
    )

    expect(await cancelPhotoPromptDraft(asD1(fake), 1, "SON")).toContain("已取消")
    expect(fake.config.has("photo_draft:1:SON")).toBe(false)
  })

  it("rejects oversized Content-Length responses with a friendly message and no ops alert", async () => {
    const cmd = parsePhotoCommand("新增照片 老家照片")
    if (!cmd || cmd.action !== "stage") throw new Error("expected stage command")
    await stagePhotoPromptDraft(asD1(fake), 1, "SON", cmd, 1000)
    vi.mocked(lineClient.fetchImageContent).mockResolvedValueOnce({
      bytes: new ArrayBuffer(0),
      mimeType: "image/jpeg",
      tooLarge: true
    })

    await handleAdminPhotoUpload(makeEnv(), asD1(fake), {
      householdId: 1,
      senderId: "SON",
      messageId: "img-huge",
      replyToken: "r-huge",
      isAuthorized: true,
      nowMs: 2000
    })

    expect(lineClient.fetchImageContent).toHaveBeenCalledWith("img-huge", "token", MAX_PHOTO_BYTES)
    expect(opsAlert.sendOpsAlert).not.toHaveBeenCalled()
    expect(lineClient.replyText).toHaveBeenCalledWith(
      "r-huge",
      expect.stringContaining("超過 10 MB"),
      "token"
    )
  })
})
