// 檔案用途：封裝小花田 /call/ws 即時語音通話的 JSON 協議編解碼、WebSocket URL 組裝與 PCM16 音訊切塊純函式。
// 所在層：android/core；不依賴 Android Audio 硬體，可直接在 JVM 單元測試驗證。
// 主要關聯：src/voice/voiceCallRoom.ts、VoiceCallSocketClient.kt 與 VoiceCallProtocolTest.kt。

package com.sunpochin.fieldofblooms.core

import org.json.JSONObject
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.Base64

sealed class VoiceCallServerEvent {
    data class CallConnected(val callId: String, val maxDurationSec: Int) : VoiceCallServerEvent()
    data class Audio(val pcm24kBytes: ByteArray) : VoiceCallServerEvent()
    data object Interrupted : VoiceCallServerEvent()
    data object TurnComplete : VoiceCallServerEvent()
    data class Telemetry(val ttfaMs: Long) : VoiceCallServerEvent()
    data class CallEnded(val reason: String) : VoiceCallServerEvent()
    data object Pong : VoiceCallServerEvent()
    data object Unknown : VoiceCallServerEvent()
}

// 待機通道只監聽跨裝置響鈴狀態同步（例如平板先接聽或拒接），讓手機立即停鈴。
sealed class StandbyServerEvent {
    data object Ready : StandbyServerEvent()
    data class IncomingCall(val callId: String) : StandbyServerEvent()
    data class CallAnswered(val callId: String) : StandbyServerEvent()
    data class CallDeclined(val callId: String) : StandbyServerEvent()
    data object Unknown : StandbyServerEvent()
}

object VoiceCallProtocol {
    const val INPUT_SAMPLE_RATE_HZ = 16_000
    const val OUTPUT_SAMPLE_RATE_HZ = 24_000
    // 16kHz mono PCM16 每 100ms = 1600 samples * 2 bytes = 3200 bytes，兼顧低延遲與封包開銷。
    const val DEFAULT_CHUNK_BYTES = 3_200

    fun encodePingCommand(): String = """{"type":"ping"}"""

    fun encodeHangupCommand(): String = """{"type":"hangup"}"""

    fun encodeAudioCommand(pcm16kBytes: ByteArray): String {
        val b64 = Base64.getEncoder().encodeToString(pcm16kBytes)
        return JSONObject()
            .put("type", "audio")
            .put("data", b64)
            .toString()
    }

    fun parseServerMessage(rawJson: String): VoiceCallServerEvent {
        val obj = runCatching { JSONObject(rawJson) }.getOrNull() ?: return VoiceCallServerEvent.Unknown
        return when (obj.optString("type")) {
            "call_connected" -> VoiceCallServerEvent.CallConnected(
                callId = obj.optString("callId", ""),
                maxDurationSec = obj.optInt("maxDurationSec", 180)
            )
            "audio" -> {
                val data = obj.optString("data", "")
                if (data.isEmpty()) {
                    VoiceCallServerEvent.Unknown
                } else {
                    val decoded = runCatching { Base64.getDecoder().decode(data) }.getOrNull()
                        ?: return VoiceCallServerEvent.Unknown
                    VoiceCallServerEvent.Audio(decoded)
                }
            }
            "interrupted" -> VoiceCallServerEvent.Interrupted
            "turn_complete" -> VoiceCallServerEvent.TurnComplete
            "telemetry" -> VoiceCallServerEvent.Telemetry(obj.optLong("ttfaMs", 0L))
            "call_ended" -> VoiceCallServerEvent.CallEnded(obj.optString("reason", "ended"))
            "pong" -> VoiceCallServerEvent.Pong
            else -> VoiceCallServerEvent.Unknown
        }
    }

    fun parseStandbyEvent(rawJson: String): StandbyServerEvent {
        val obj = runCatching { JSONObject(rawJson) }.getOrNull() ?: return StandbyServerEvent.Unknown
        return when (obj.optString("type")) {
            "ready" -> StandbyServerEvent.Ready
            "incoming_call" -> StandbyServerEvent.IncomingCall(obj.optString("callId", ""))
            "call_answered" -> StandbyServerEvent.CallAnswered(obj.optString("callId", ""))
            "call_declined" -> StandbyServerEvent.CallDeclined(obj.optString("callId", ""))
            else -> StandbyServerEvent.Unknown
        }
    }

    private fun toWsBaseUrl(baseUrl: String): String {
        val trimmed = baseUrl.trim().trimEnd('/')
        return when {
            trimmed.startsWith("https://", ignoreCase = true) -> "wss://" + trimmed.substring(8)
            trimmed.startsWith("http://", ignoreCase = true) -> "ws://" + trimmed.substring(7)
            trimmed.startsWith("wss://", ignoreCase = true) || trimmed.startsWith("ws://", ignoreCase = true) -> trimmed
            else -> "wss://$trimmed"
        }
    }

    // 待機連線不把 token 放在 URL query string，改由 caller 透過 Authorization: Bearer 標頭傳遞。
    fun buildStandbyWebSocketUrl(baseUrl: String, householdId: Int): String =
        "${toWsBaseUrl(baseUrl)}/call/ws?mode=standby&household=$householdId"

    fun buildCallWebSocketUrl(
        baseUrl: String,
        householdId: Int,
        token: String,
        callId: String? = null
    ): String {
        val wsBase = toWsBaseUrl(baseUrl)
        val params = buildList {
            add("mode=call")
            add("household=$householdId")
            add("token=${encodeQueryParam(token)}")
            if (!callId.isNullOrBlank()) {
                add("callId=${encodeQueryParam(callId.trim())}")
            }
        }
        return "$wsBase/call/ws?${params.joinToString("&")}"
    }

    fun chunkPcm16(pcmBytes: ByteArray, chunkBytes: Int = DEFAULT_CHUNK_BYTES): List<ByteArray> {
        require(chunkBytes > 0 && chunkBytes % 2 == 0) { "chunkBytes 必須為正偶數以維持 PCM16 樣本對齊" }
        if (pcmBytes.isEmpty()) return emptyList()
        val result = ArrayList<ByteArray>((pcmBytes.size + chunkBytes - 1) / chunkBytes)
        var offset = 0
        while (offset < pcmBytes.size) {
            val end = minOf(offset + chunkBytes, pcmBytes.size)
            result.add(pcmBytes.copyOfRange(offset, end))
            offset = end
        }
        return result
    }

    private fun encodeQueryParam(value: String): String =
        URLEncoder.encode(value, StandardCharsets.UTF_8.name()).replace("+", "%20")
}
