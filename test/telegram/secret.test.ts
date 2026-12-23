import { describe, expect, it } from "vitest"
import { verifyTelegramSecret } from "../../src/telegram/secret"

describe("verifyTelegramSecret", () => {
  it("accepts a matching secret token", () => {
    expect(verifyTelegramSecret("abc123", "abc123")).toBe(true)
  })

  it("rejects a mismatched token", () => {
    expect(verifyTelegramSecret("wrong", "abc123")).toBe(false)
  })

  it("rejects a missing header", () => {
    expect(verifyTelegramSecret(null, "abc123")).toBe(false)
  })

  it("fails closed when the configured secret is empty", () => {
    expect(verifyTelegramSecret("abc123", "")).toBe(false)
  })
})
