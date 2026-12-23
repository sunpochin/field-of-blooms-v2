// 音箱 device API 的簽章驗證：HMAC-SHA256 簽原始 bytes（WAV 是 binary，
// 不能先轉字串再簽）。用 Web Crypto 原生的 crypto.subtle.verify 做比對——
// 它保證 timing-safe；手寫的逐字比對可能被 V8 JIT 優化破功（PR #17 review）。
//
// TODO（正式裝置上線前必補）：目前沒有 timestamp/nonce 防重放，
// 攔截到的請求可以原封不動重送。spike 階段可接受，家中常駐裝置不行。

export const verifySpeakerSignature = async (
  rawBody: ArrayBuffer,
  signatureHeader: string | null,
  deviceSecret: string
): Promise<boolean> => {
  if (!signatureHeader) return false
  if (!deviceSecret) return false

  try {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(deviceSecret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    )

    // atob 遇到非法 base64 會丟例外 → catch 後一律視為驗證失敗
    const sigBytes = Uint8Array.from(atob(signatureHeader), (c) => c.charCodeAt(0))
    return await crypto.subtle.verify("HMAC", key, sigBytes, rawBody)
  } catch {
    return false
  }
}
