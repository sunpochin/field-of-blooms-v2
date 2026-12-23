const timingSafeEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false
  let mismatch = 0
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return mismatch === 0
}

export const verifyTelegramSecret = (
  headerValue: string | null,
  webhookSecret: string
): boolean => {
  if (!headerValue) return false
  if (!webhookSecret) return false
  return timingSafeEqual(headerValue, webhookSecret)
}
