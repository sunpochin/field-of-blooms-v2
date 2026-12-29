// 檔案用途：使用 OkHttp WebSocket 維護與 Cloudflare Durable Object 的即時語音連線與 20 秒心跳。
// 所在層：android/core；負責網路層生命週期，絕不記錄通話 token 或音訊／轉錄內容。
// 主要關聯：VoiceCallProtocol.kt、LiveVoiceCallSession.kt。

package com.sunpochin.fieldofblooms.core

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class VoiceCallSocketClient(
    private val client: OkHttpClient = OkHttpClient.Builder()
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build(),
    private val heartbeatIntervalSec: Long = 20L
) {
    interface Listener {
        fun onOpen()
        fun onEvent(event: VoiceCallServerEvent)
        fun onClosed(reason: String)
        fun onFailure(message: String)
    }

    private var webSocket: WebSocket? = null
    private var heartbeatExecutor: ScheduledExecutorService? = null
    private val closed = AtomicBoolean(false)

    fun connect(url: String, listener: Listener) {
        closed.set(false)
        val request = Request.Builder().url(url).build()
        webSocket = client.newWebSocket(
            request,
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    startHeartbeat(webSocket)
                    listener.onOpen()
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    listener.onEvent(VoiceCallProtocol.parseServerMessage(text))
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    if (closed.compareAndSet(false, true)) {
                        stopHeartbeat()
                        listener.onClosed(reason.ifBlank { "closed_$code" })
                    }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    if (closed.compareAndSet(false, true)) {
                        stopHeartbeat()
                        val code = response?.code
                        val label = if (code != null) "http_$code" else (t.javaClass.simpleName)
                        listener.onFailure(label)
                    }
                }
            }
        )
    }

    fun sendAudioChunk(pcm16kBytes: ByteArray): Boolean {
        val ws = webSocket ?: return false
        if (closed.get()) return false
        return ws.send(VoiceCallProtocol.encodeAudioCommand(pcm16kBytes))
    }

    fun disconnectWithHangup() {
        val ws = webSocket
        webSocket = null
        if (closed.compareAndSet(false, true)) {
            stopHeartbeat()
            // 先送 hangup 讓伺服器立即觸發 endCall 與 D1 統計／記憶寫入，再正常關閉連線。
            ws?.send(VoiceCallProtocol.encodeHangupCommand())
            ws?.close(1000, "client_hangup")
        }
    }

    private fun startHeartbeat(ws: WebSocket) {
        stopHeartbeat()
        val executor = Executors.newSingleThreadScheduledExecutor()
        heartbeatExecutor = executor
        executor.scheduleAtFixedRate(
            {
                if (!closed.get()) {
                    ws.send(VoiceCallProtocol.encodePingCommand())
                }
            },
            heartbeatIntervalSec,
            heartbeatIntervalSec,
            TimeUnit.SECONDS
        )
    }

    private fun stopHeartbeat() {
        heartbeatExecutor?.shutdownNow()
        heartbeatExecutor = null
    }
}
