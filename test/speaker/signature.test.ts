import { describe, it, expect } from "vitest"
import { verifySpeakerSignature } from "../../src/speaker/signature"

const SECRET = "test-device-secret"

const signBytes = async (body: ArrayBuffer, secret: string): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  )
  const bytes = await crypto.subtle.sign("HMAC", key, body)
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
}

const fakeWav = (): ArrayBuffer => new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]).buffer

describe("verifySpeakerSignature", () => {
  it("accepts a correct HMAC over raw bytes", async () => {
    const body = fakeWav()
    const signature = await signBytes(body, SECRET)
    expect(await verifySpeakerSignature(body, signature, SECRET)).toBe(true)
  })

  it("rejects a signature made with the wrong secret", async () => {
    const body = fakeWav()
    const signature = await signBytes(body, "wrong-secret")
    expect(await verifySpeakerSignature(body, signature, SECRET)).toBe(false)
  })

  it("rejects when the body was tampered with", async () => {
    const body = fakeWav()
    const signature = await signBytes(body, SECRET)
    const tampered = new Uint8Array([9, 9, 9, 9]).buffer
    expect(await verifySpeakerSignature(tampered, signature, SECRET)).toBe(false)
  })

  it("rejects a missing signature header", async () => {
    expect(await verifySpeakerSignature(fakeWav(), null, SECRET)).toBe(false)
  })

  it("rejects when the device secret is empty", async () => {
    const body = fakeWav()
    const signature = await signBytes(body, SECRET)
    expect(await verifySpeakerSignature(body, signature, "")).toBe(false)
  })
})
