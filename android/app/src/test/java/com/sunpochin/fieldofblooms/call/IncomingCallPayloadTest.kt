// 檔案用途：驗證 FCM data-only 來電 payload 解析、預設值補齊與響鈴逾時邊界夾限。
// 所在層：android/app 單元測試；對齊後端 src/voice/fcmPush.ts 固定介面合約。
// 主要關聯：IncomingCallPayload.kt。

package com.sunpochin.fieldofblooms.call

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class IncomingCallPayloadTest {

    @Test
    fun parsesValidIncomingCallDataAndClampsTimeout() {
        val payload = IncomingCallPayload.fromFcmData(
            mapOf(
                "type" to "incoming_call",
                "callId" to "call-42",
                "householdId" to "2",
                "callerName" to "小花田",
                "reason" to "每日大廳散步關心",
                "ringTimeoutMs" to "90000"
            )
        )
        assertNotNull(payload)
        assertEquals("call-42", payload!!.callId)
        assertEquals(2, payload.householdId)
        assertEquals("小花田", payload.callerName)
        assertEquals("每日大廳散步關心", payload.reason)
        assertEquals(90_000L, payload.ringTimeoutMs)

        val clamped = IncomingCallPayload.fromFcmData(
            mapOf(
                "type" to "incoming_call",
                "callId" to "call-99",
                "ringTimeoutMs" to "500"
            )
        )
        assertEquals(IncomingCallPayload.MIN_RING_TIMEOUT_MS, clamped!!.ringTimeoutMs)
        assertEquals(1, clamped.householdId)
        assertEquals(IncomingCallPayload.DEFAULT_CALLER_NAME, clamped.callerName)
    }

    @Test
    fun ignoresWrongTypeOrMissingCallId() {
        assertNull(IncomingCallPayload.fromFcmData(mapOf("type" to "other", "callId" to "c-1")))
        assertNull(IncomingCallPayload.fromFcmData(mapOf("type" to "incoming_call", "callId" to "  ")))
        assertNull(IncomingCallPayload.fromFcmData(emptyMap()))
    }
}
