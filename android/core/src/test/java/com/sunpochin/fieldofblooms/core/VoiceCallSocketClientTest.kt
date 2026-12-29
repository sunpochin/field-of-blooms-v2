// 檔案用途：驗證 VoiceCallSocketClient 在收到伺服器 close frame（onClosing）時會完成握手並僅回報一次關閉事件。
// 所在層：android/core 單元測試；防止 superseded_by_new_call 等情境造成前景服務卡住。
// 主要關聯：VoiceCallSocketClient.kt。

package com.sunpochin.fieldofblooms.core

import okhttp3.Request
import okhttp3.WebSocket
import okio.ByteString
import org.junit.Assert.assertEquals
import org.junit.Test

class VoiceCallSocketClientTest {

    private class FakeWebSocket : WebSocket {
        var closedCode: Int? = null
        var closeCalls: Int = 0
        override fun request(): Request = Request.Builder().url("https://example.com").build()
        override fun queueSize(): Long = 0L
        override fun send(text: String): Boolean = true
        override fun send(bytes: ByteString): Boolean = true
        override fun close(code: Int, reason: String?): Boolean {
            closeCalls += 1
            closedCode = code
            return true
        }
        override fun cancel() = Unit
    }

    @Test
    fun onClosingAcknowledgesFrameAndNotifiesOnce() {
        val client = VoiceCallSocketClient()
        val closedReasons = mutableListOf<String>()
        val wsListener = client.createWebSocketListener(
            object : VoiceCallSocketClient.Listener {
                override fun onOpen() = Unit
                override fun onEvent(event: VoiceCallServerEvent) = Unit
                override fun onClosed(reason: String) {
                    closedReasons.add(reason)
                }
                override fun onFailure(message: String) = Unit
            }
        )
        val fakeWs = FakeWebSocket()
        wsListener.onClosing(fakeWs, 1000, "superseded_by_new_call")
        wsListener.onClosed(fakeWs, 1000, "superseded_by_new_call")

        assertEquals(1, fakeWs.closeCalls)
        assertEquals(1000, fakeWs.closedCode)
        assertEquals(listOf("superseded_by_new_call"), closedReasons)
    }

    @Test
    fun normalizeCloseCodeReplacesReservedCodes() {
        assertEquals(1000, VoiceCallSocketClient.normalizeCloseCode(1005))
        assertEquals(1000, VoiceCallSocketClient.normalizeCloseCode(1006))
        assertEquals(1001, VoiceCallSocketClient.normalizeCloseCode(1001))
        assertEquals(4000, VoiceCallSocketClient.normalizeCloseCode(4000))
    }
}
