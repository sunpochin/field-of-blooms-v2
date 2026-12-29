// 檔案用途：測試 R2 物件前綴常數、永久照片與暫存語音護欄，以及 lifecycle 規則安全檢查邏輯。
// 所在層：test/config；直接驗證單一權威來源的 R2 防誤刪安全閥。
// 主要關聯：src/config/r2Keys.ts 與 scripts/check-r2-lifecycle.ts。

import { describe, expect, it } from "vitest"
import {
  EPHEMERAL_VOICE_R2_PREFIXES,
  PERMANENT_PHOTO_R2_PREFIX,
  RECOMMENDED_R2_LIFECYCLE_RULES,
  buildEphemeralVoiceKey,
  buildPhotoR2Key,
  extractPhotoHouseholdId,
  isEphemeralVoiceKey,
  isPermanentPhotoKey,
  validateR2LifecycleRules
} from "../../src/config/r2Keys"

describe("r2Keys guardrails", () => {
  it("defines disjoint ephemeral voice prefixes and permanent photo prefix", () => {
    expect(EPHEMERAL_VOICE_R2_PREFIXES).toEqual(["voice/", "tts/", "mailbox/"])
    expect(PERMANENT_PHOTO_R2_PREFIX).toBe("photos/")
  })

  it("builds valid ephemeral voice keys and rejects disallowed prefixes or traversal", () => {
    expect(buildEphemeralVoiceKey("voice/", "2026-12-29-abc.m4a")).toBe("voice/2026-12-29-abc.m4a")
    expect(buildEphemeralVoiceKey("tts/", "2026-12-29-abc.wav")).toBe("tts/2026-12-29-abc.wav")
    expect(buildEphemeralVoiceKey("mailbox/", "2026-12-29-abc.m4a")).toBe(
      "mailbox/2026-12-29-abc.m4a"
    )
    expect(isEphemeralVoiceKey("photos/1/abc.jpg")).toBe(false)
    expect(() => buildEphemeralVoiceKey("voice/", "../photos/1/abc.jpg")).toThrow()
  })

  it("builds household-scoped permanent photo keys and rejects invalid inputs", () => {
    const key = buildPhotoR2Key(2, ".JPEG", "123e4567-e89b-12d3-a456-426614174000")
    expect(key).toBe("photos/2/123e4567-e89b-12d3-a456-426614174000.jpeg")
    expect(isPermanentPhotoKey(key)).toBe(true)
    expect(isEphemeralVoiceKey(key)).toBe(false)

    expect(isPermanentPhotoKey("photos/2026-07-07-legacy.jpg")).toBe(false)
    expect(isPermanentPhotoKey("voice/1/abc.jpg")).toBe(false)
    expect(isPermanentPhotoKey("photos/2/../voice/abc.jpg")).toBe(false)
    expect(() => buildPhotoR2Key(0, "jpg", "uuid")).toThrow()
    expect(() => buildPhotoR2Key(1, "jpg/../../bad", "uuid")).toThrow()
  })

  it("extracts householdId from canonical photo URLs and keys", () => {
    expect(extractPhotoHouseholdId("photos/12/abc.jpg")).toBe(12)
    expect(extractPhotoHouseholdId("https://pub.example/photos/3/abc.png")).toBe(3)
    expect(extractPhotoHouseholdId("https://pub.example/photos/2026-07-07-abc.jpg")).toBeNull()
    expect(extractPhotoHouseholdId("https://pub.example/photos/0/abc.jpg")).toBeNull()
    expect(extractPhotoHouseholdId(null)).toBeNull()
  })

  it("accepts the recommended lifecycle rules restricted to voice/, tts/, and mailbox/", () => {
    const result = validateR2LifecycleRules(RECOMMENDED_R2_LIFECYCLE_RULES)
    expect(result.safe).toBe(true)
    expect(result.violations).toEqual([])
  })

  it("blocks all-prefix, photos/-overlapping, and unknown-prefix delete rules", () => {
    const allPrefix = validateR2LifecycleRules([
      {
        id: "expire-voice-90d",
        enabled: true,
        conditions: { prefix: "" },
        deleteObjectsTransition: { condition: { maxAge: 7776000, type: "Age" } }
      }
    ])
    expect(allPrefix.safe).toBe(false)
    expect(allPrefix.violations[0]).toContain("全 bucket")

    const partialPhotoPrefix = validateR2LifecycleRules([
      {
        id: "bad-pho",
        enabled: true,
        conditions: { prefix: "pho" },
        deleteObjectsTransition: { condition: { maxAge: 7776000, type: "Age" } }
      },
      {
        id: "bad-photos",
        enabled: true,
        conditions: { prefix: "photos/" },
        deleteObjectsTransition: { condition: { maxAge: 7776000, type: "Age" } }
      }
    ])
    expect(partialPhotoPrefix.safe).toBe(false)
    expect(partialPhotoPrefix.violations).toHaveLength(2)

    const looseVoicePrefix = validateR2LifecycleRules([
      {
        id: "loose-voice",
        enabled: true,
        conditions: { prefix: "voice" },
        deleteObjectsTransition: { condition: { maxAge: 7776000, type: "Age" } }
      }
    ])
    expect(looseVoicePrefix.safe).toBe(false)
  })

  it("ignores disabled rules and non-delete rules", () => {
    const result = validateR2LifecycleRules([
      {
        id: "disabled-all",
        enabled: false,
        conditions: { prefix: "" },
        deleteObjectsTransition: { condition: { maxAge: 7776000, type: "Age" } }
      },
      {
        id: "storage-class-only",
        enabled: true,
        conditions: { prefix: "" }
      }
    ])
    expect(result.safe).toBe(true)
  })
})
