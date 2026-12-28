// 檔案用途：集中定義 R2 物件前綴常數與生命週期防誤刪安全護欄。
// 所在層：src/config；作為所有 R2 寫入與 lifecycle 檢查的單一權威來源。
// 主要關聯：src/voice/forward.ts、src/voice/tts.ts、src/domain/familyMailbox.ts、src/domain/photoPrompts.ts、scripts/check-r2-lifecycle.ts。

// ⚠️ 生命週期契約：expire-voice-90d 規則「僅能」套用於 EPHEMERAL_VOICE_R2_PREFIXES，
// 絕對不可套用於 PERMANENT_PHOTO_R2_PREFIX（photos/）或全 bucket（空 prefix），
// 否則家庭老照片懷舊題會在 90 天後被自動刪除變成死圖。
export const EPHEMERAL_VOICE_R2_PREFIXES = ["voice/", "tts/", "mailbox/"] as const
export const PERMANENT_PHOTO_R2_PREFIX = "photos/" as const

export type EphemeralVoicePrefix = (typeof EPHEMERAL_VOICE_R2_PREFIXES)[number]

// 統一驗證 R2 key 是否位於允許的暫存語音前綴內，並排除路徑穿越片段。
export const isEphemeralVoiceKey = (key: string): boolean =>
  EPHEMERAL_VOICE_R2_PREFIXES.some((prefix) => key.startsWith(prefix)) && !key.includes("..")

// 永久老照片必須嚴格位於 photos/<正整數 householdId>/<檔名>，不得落入任何會過期的前綴。
export const isPermanentPhotoKey = (key: string): boolean =>
  key.startsWith(PERMANENT_PHOTO_R2_PREFIX) &&
  !isEphemeralVoiceKey(key) &&
  !key.includes("..") &&
  /^photos\/[1-9]\d*\/[A-Za-z0-9._-]+$/.test(key)

export const buildEphemeralVoiceKey = (prefix: EphemeralVoicePrefix, filename: string): string => {
  const key = `${prefix}${filename}`
  if (!isEphemeralVoiceKey(key)) {
    throw new Error(`Invalid ephemeral voice R2 key: ${key}`)
  }
  return key
}

// 強制將老照片存至 photos/<householdId>/<uuid>.<ext>，同時提供防枚舉與租戶路徑隔離。
export const buildPhotoR2Key = (
  householdId: number,
  ext: string,
  uuid: string = crypto.randomUUID()
): string => {
  if (!Number.isInteger(householdId) || householdId <= 0) {
    throw new Error(`Invalid householdId for photo R2 key: ${householdId}`)
  }
  const normalizedExt = ext.trim().toLowerCase().replace(/^\./, "")
  if (!/^[a-z0-9]{1,8}$/.test(normalizedExt)) {
    throw new Error(`Invalid image extension for photo R2 key: ${ext}`)
  }
  const normalizedUuid = uuid.trim().toLowerCase()
  const key = `${PERMANENT_PHOTO_R2_PREFIX}${householdId}/${normalizedUuid}.${normalizedExt}`
  if (!isPermanentPhotoKey(key)) {
    throw new Error(`Photo R2 key violates permanent storage guardrail: ${key}`)
  }
  return key
}

// 從公開 image_url 或 R2 key 解析照片所屬 householdId，作為 D1 config 對應之外的第二層隔離防線。
export const extractPhotoHouseholdId = (
  imageUrlOrKey: string | null | undefined
): number | null => {
  if (!imageUrlOrKey) return null
  const match = imageUrlOrKey.match(/(?:^|\/)photos\/([1-9]\d*)\//i)
  if (!match) return null
  const id = Number(match[1])
  return Number.isInteger(id) && id > 0 ? id : null
}

export interface R2LifecycleRuleLike {
  id?: string
  enabled?: boolean
  conditions?: { prefix?: string }
  deleteObjectsTransition?: unknown
}

export interface R2LifecycleCheckResult {
  safe: boolean
  violations: string[]
}

// 檢查 R2 lifecycle 刪除規則是否安全：阻擋全 bucket（空/缺失 prefix）、涵蓋 photos/ 或超出暫存前綴清單的規則。
export const validateR2LifecycleRules = (
  rules: readonly R2LifecycleRuleLike[]
): R2LifecycleCheckResult => {
  const violations: string[] = []
  for (const rule of rules) {
    if (rule.enabled === false) continue
    if (!rule.deleteObjectsTransition) continue
    const ruleName = rule.id ?? "<unnamed>"
    const prefix = rule.conditions?.prefix ?? ""
    if (prefix === "") {
      violations.push(
        `規則「${ruleName}」套用於全 bucket（空 prefix），會誤刪永久老照片（${PERMANENT_PHOTO_R2_PREFIX}）`
      )
      continue
    }
    const overlapsPhotos =
      PERMANENT_PHOTO_R2_PREFIX.startsWith(prefix) || prefix.startsWith(PERMANENT_PHOTO_R2_PREFIX)
    if (overlapsPhotos) {
      violations.push(
        `規則「${ruleName}」prefix「${prefix}」涵蓋永久老照片區（${PERMANENT_PHOTO_R2_PREFIX}），必須移除或改限縮於 ${EPHEMERAL_VOICE_R2_PREFIXES.join("、")}`
      )
      continue
    }
    const isAllowedPrefix = EPHEMERAL_VOICE_R2_PREFIXES.some((allowed) =>
      prefix.startsWith(allowed)
    )
    if (!isAllowedPrefix) {
      violations.push(
        `規則「${ruleName}」prefix「${prefix}」不在允許的暫存語音前綴（${EPHEMERAL_VOICE_R2_PREFIXES.join("、")}）內`
      )
    }
  }
  return { safe: violations.length === 0, violations }
}

// 產生建議的安全 lifecycle 規則範本，供維運人員手動套用（本專案不主動修改線上 R2）。
export const RECOMMENDED_R2_LIFECYCLE_RULES = EPHEMERAL_VOICE_R2_PREFIXES.map((prefix) => ({
  id: `expire-${prefix.slice(0, -1)}-90d`,
  enabled: true,
  conditions: { prefix },
  deleteObjectsTransition: {
    condition: {
      maxAge: 90 * 24 * 60 * 60,
      type: "Age"
    }
  }
}))
