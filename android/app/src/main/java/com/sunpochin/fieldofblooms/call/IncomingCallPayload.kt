// 檔案用途：解析並驗證 FCM data-only 來電推播欄位（與後端 src/voice/fcmPush.ts 固定合約對齊）。
// 所在層：android/app；純 Kotlin 資料模型，可直接於 JVM 單元測試驗證。
// 主要關聯：src/voice/fcmPush.ts、BloomFirebaseMessagingService.kt、IncomingCallPayloadTest.kt。

package com.sunpochin.fieldofblooms.call

data class IncomingCallPayload(
    val callId: String,
    val householdId: Int,
    val callerName: String,
    val reason: String,
    val ringTimeoutMs: Long
) {
    companion object {
        const val EXPECTED_TYPE = "incoming_call"
        const val DEFAULT_CALLER_NAME = "小花田"
        const val DEFAULT_REASON = "小花田打電話來陪您聊天"
        const val DEFAULT_RING_TIMEOUT_MS = 90_000L
        const val MIN_RING_TIMEOUT_MS = 10_000L
        const val MAX_RING_TIMEOUT_MS = 180_000L

        fun fromFcmData(data: Map<String, String>): IncomingCallPayload? {
            if (data["type"] != EXPECTED_TYPE) return null
            val callId = data["callId"]?.trim().orEmpty()
            if (callId.isEmpty()) return null
            val householdId = data["householdId"]?.toIntOrNull()?.takeIf { it >= 1 } ?: 1
            val callerName = data["callerName"]?.trim().takeUnless { it.isNullOrEmpty() }
                ?: DEFAULT_CALLER_NAME
            val reason = data["reason"]?.trim().takeUnless { it.isNullOrEmpty() }
                ?: DEFAULT_REASON
            val rawTimeout = data["ringTimeoutMs"]?.toLongOrNull() ?: DEFAULT_RING_TIMEOUT_MS
            val ringTimeoutMs = rawTimeout.coerceIn(MIN_RING_TIMEOUT_MS, MAX_RING_TIMEOUT_MS)
            return IncomingCallPayload(
                callId = callId,
                householdId = householdId,
                callerName = callerName,
                reason = reason,
                ringTimeoutMs = ringTimeoutMs
            )
        }
    }
}
