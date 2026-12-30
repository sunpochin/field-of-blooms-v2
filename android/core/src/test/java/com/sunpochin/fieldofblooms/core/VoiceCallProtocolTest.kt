// 檔案用途：驗證 VoiceCallProtocol 的雙向 JSON 編解碼、未知訊息安全忽略、WebSocket URL 組裝與 PCM16 切塊。
// 所在層：android/core 單元測試；在 JVM 環境直接執行，無需模擬器或實機。
// 主要關聯：VoiceCallProtocol.kt。

package com.sunpochin.fieldofblooms.core

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

class VoiceCallProtocolTest {

    @Test
    fun parsesAllSupportedServerEventsAndIgnoresUnknown() {
        val connected = VoiceCallProtocol.parseServerMessage(
            """{"type":"call_connected","callId":"c-1","maxDurationSec":180}"""
        )
        assertEquals(VoiceCallServerEvent.CallConnected("c-1", 180), connected)

        val pcmSample = byteArrayOf(1, 2, 3, 4)
        val b64 = Base64.getEncoder().encodeToString(pcmSample)
        val audio = VoiceCallProtocol.parseServerMessage("""{"type":"audio","data":"$b64"}""")
        assertTrue(audio is VoiceCallServerEvent.Audio)
        assertArrayEquals(pcmSample, (audio as VoiceCallServerEvent.Audio).pcm24kBytes)

        assertEquals(
            VoiceCallServerEvent.Interrupted,
            VoiceCallProtocol.parseServerMessage("""{"type":"interrupted"}""")
        )
        assertEquals(
            VoiceCallServerEvent.TurnComplete,
            VoiceCallProtocol.parseServerMessage("""{"type":"turn_complete"}""")
        )
        assertEquals(
            VoiceCallServerEvent.Telemetry(842L),
            VoiceCallProtocol.parseServerMessage("""{"type":"telemetry","ttfaMs":842}""")
        )
        assertEquals(
            VoiceCallServerEvent.CallEnded("max_duration_reached"),
            VoiceCallProtocol.parseServerMessage("""{"type":"call_ended","reason":"max_duration_reached"}""")
        )
        assertEquals(
            VoiceCallServerEvent.Pong,
            VoiceCallProtocol.parseServerMessage("""{"type":"pong"}""")
        )
        assertEquals(
            VoiceCallServerEvent.Unknown,
            VoiceCallProtocol.parseServerMessage("""{"type":"future_event"}""")
        )
        assertEquals(
            VoiceCallServerEvent.Unknown,
            VoiceCallProtocol.parseServerMessage("not-json")
        )
    }

    @Test
    fun encodesClientCommandsMatchingWorkerProtocol() {
        assertEquals("""{"type":"ping"}""", VoiceCallProtocol.encodePingCommand())
        assertEquals("""{"type":"hangup"}""", VoiceCallProtocol.encodeHangupCommand())

        val bytes = byteArrayOf(10, 20, 30, 40)
        val obj = JSONObject(VoiceCallProtocol.encodeAudioCommand(bytes))
        assertEquals("audio", obj.getString("type"))
        assertArrayEquals(bytes, Base64.getDecoder().decode(obj.getString("data")))
    }

    @Test
    fun buildsProperWssUrlWithEncodedParameters() {
        val url = VoiceCallProtocol.buildCallWebSocketUrl(
            baseUrl = "https://bloom.example.workers.dev/",
            householdId = 2,
            token = "abc+def=123",
            callId = "call 99"
        )
        assertEquals(
            "wss://bloom.example.workers.dev/call/ws?mode=call&household=2&token=abc%2Bdef%3D123&callId=call%2099",
            url
        )

        val wsPlain = VoiceCallProtocol.buildCallWebSocketUrl(
            baseUrl = "http://localhost:8787",
            householdId = 1,
            token = "secret",
            callId = null
        )
        assertEquals("ws://localhost:8787/call/ws?mode=call&household=1&token=secret", wsPlain)
    }

    @Test
    fun buildsStandbyUrlWithoutTokenInQueryAndParsesStandbyEvents() {
        assertEquals(
            "wss://bloom.example.workers.dev/call/ws?mode=standby&household=3",
            VoiceCallProtocol.buildStandbyWebSocketUrl("https://bloom.example.workers.dev/", 3)
        )
        assertEquals(
            "ws://localhost:8787/call/ws?mode=standby&household=1",
            VoiceCallProtocol.buildStandbyWebSocketUrl("http://localhost:8787", 1)
        )

        assertEquals(
            StandbyServerEvent.Ready,
            VoiceCallProtocol.parseStandbyEvent("""{"type":"ready","mode":"standby"}""")
        )
        assertEquals(
            StandbyServerEvent.IncomingCall("call-42"),
            VoiceCallProtocol.parseStandbyEvent("""{"type":"incoming_call","callId":"call-42"}""")
        )
        assertEquals(
            StandbyServerEvent.CallAnswered("call-42"),
            VoiceCallProtocol.parseStandbyEvent("""{"type":"call_answered","callId":"call-42"}""")
        )
        assertEquals(
            StandbyServerEvent.CallDeclined("call-42"),
            VoiceCallProtocol.parseStandbyEvent("""{"type":"call_declined","callId":"call-42"}""")
        )
        assertEquals(
            StandbyServerEvent.Unknown,
            VoiceCallProtocol.parseStandbyEvent("""{"type":"other"}""")
        )
        assertEquals(
            StandbyServerEvent.Unknown,
            VoiceCallProtocol.parseStandbyEvent("not-json")
        )
    }

    @Test
    fun chunksPcm16IntoAlignedFrames() {
        val input = ByteArray(7_000) { it.toByte() }
        val chunks = VoiceCallProtocol.chunkPcm16(input, chunkBytes = 3_200)
        assertEquals(3, chunks.size)
        assertEquals(3_200, chunks[0].size)
        assertEquals(3_200, chunks[1].size)
        assertEquals(600, chunks[2].size)
    }
}
