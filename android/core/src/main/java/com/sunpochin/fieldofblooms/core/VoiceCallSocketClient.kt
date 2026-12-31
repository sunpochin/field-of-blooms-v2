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
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

open class VoiceCallSocketClient(
    private val client: OkHttpClient = OkHttpClient.Builder()
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build(),
    private val heartbeatIntervalSec: Long = 20L,
    private val heartbeatTimeoutMs: Long = 60_000L,
    private val handshakeTimeoutMs: Long = 15_000L
) {
    interface Listener {
        fun onOpen()
        fun onEvent(event: VoiceCallServerEvent)
        fun onClosed(reason: String)
        fun onFailure(message: String)
    }

    private var webSocket: WebSocket? = null
    // 以 AtomicReference 確保跨執行緒（OkHttp onOpen vs 主執行緒 hangup）happens-before 可見性，避免 executor 洩漏。
    private val heartbeatExecutorRef = AtomicReference<ScheduledExecutorService?>(null)
    // 僅限制握手階段的上限，保持已建立長連線 readTimeout(0)，避免無回應時永久卡在 Connecting。
    private val handshakeExecutorRef = AtomicReference<ScheduledExecutorService?>(null)
    private val closed = AtomicBoolean(false)
    // 防止 handshake timer 在 onOpen() 已完成之後才安裝，導致健康通話被 15 秒超時誤斷。
    private val handshakeCompleted = AtomicBoolean(false)
    // 使用單調時鐘 nanoTime 計算心跳間隔，避免通話期間 NTP 或時區校正造成系統時間跳變誤斷話。
    private val lastServerActivityNs = AtomicLong(0L)

    open fun connect(url: String, listener: Listener) {
        closed.set(false)
        handshakeCompleted.set(false)
        // 避免家人填入畸形網址（例如含空白）時 Request.Builder().url() 拋出未捕捉例外造成 App 閃退。
        val request = runCatching { Request.Builder().url(url).build() }.getOrElse {
            closed.set(true)
            handshakeCompleted.set(true)
            listener.onFailure("invalid_url")
            return
        }
        lastServerActivityNs.set(System.nanoTime())
        val ws = client.newWebSocket(request, createWebSocketListener(listener))
        webSocket = ws
        if (!closed.get() && !handshakeCompleted.get()) {
            startHandshakeTimeout(ws, listener)
        }
    }

    internal fun createWebSocketListener(listener: Listener): WebSocketListener =
        object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                handshakeCompleted.set(true)
                stopHandshakeTimeout()
                if (closed.get()) return
                lastServerActivityNs.set(System.nanoTime())
                startHeartbeat(webSocket, listener)
                listener.onOpen()
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (closed.get()) return
                lastServerActivityNs.set(System.nanoTime())
                listener.onEvent(VoiceCallProtocol.parseServerMessage(text))
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                handshakeCompleted.set(true)
                stopHandshakeTimeout()
                // 伺服器主動關閉（例如 superseded_by_new_call）時必須回覆 close frame 完成握手，
                // 並透過 closed 閘門確保只通知一次上層收尾，避免前景通知與心跳卡在連線中。
                val safeCode = normalizeCloseCode(code)
                webSocket.close(safeCode, null)
                if (closed.compareAndSet(false, true)) {
                    stopHeartbeat()
                    listener.onClosed(reason.ifBlank { "closed_$code" })
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                handshakeCompleted.set(true)
                stopHandshakeTimeout()
                if (closed.compareAndSet(false, true)) {
                    stopHeartbeat()
                    listener.onClosed(reason.ifBlank { "closed_$code" })
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                handshakeCompleted.set(true)
                stopHandshakeTimeout()
                if (closed.compareAndSet(false, true)) {
                    stopHeartbeat()
                    val code = response?.code
                    val label = if (code != null) "http_$code" else (t.javaClass.simpleName)
                    listener.onFailure(label)
                }
            }
        }

    open fun sendAudioChunk(pcm16kBytes: ByteArray): Boolean {
        val ws = webSocket ?: return false
        if (closed.get()) return false
        return ws.send(VoiceCallProtocol.encodeAudioCommand(pcm16kBytes))
    }

    open fun disconnectWithHangup() {
        val ws = webSocket
        webSocket = null
        stopHandshakeTimeout()
        if (closed.compareAndSet(false, true)) {
            stopHeartbeat()
            // 先送 hangup 讓伺服器立即觸發 endCall 與 D1 統計／記憶寫入，再正常關閉連線。
            ws?.send(VoiceCallProtocol.encodeHangupCommand())
            ws?.close(1000, "client_hangup")
        }
    }

    private fun startHandshakeTimeout(ws: WebSocket, listener: Listener) {
        val executor = Executors.newSingleThreadScheduledExecutor()
        // 先排程再發佈 ref，防止另一執行緒先呼叫 stopHandshakeTimeout() 造成 RejectedExecutionException。
        executor.schedule(
            {
                if (closed.get() || handshakeCompleted.get()) {
                    executor.shutdown()
                    handshakeExecutorRef.compareAndSet(executor, null)
                    return@schedule
                }
                if (closed.compareAndSet(false, true)) {
                    try {
                        stopHeartbeat()
                        ws.cancel()
                        listener.onFailure("handshake_timeout")
                    } finally {
                        executor.shutdown()
                        handshakeExecutorRef.compareAndSet(executor, null)
                    }
                } else {
                    executor.shutdown()
                    handshakeExecutorRef.compareAndSet(executor, null)
                }
            },
            handshakeTimeoutMs,
            TimeUnit.MILLISECONDS
        )
        handshakeExecutorRef.getAndSet(executor)?.shutdownNow()
        if (closed.get() || handshakeCompleted.get()) {
            stopHandshakeTimeout()
        }
    }

    private fun stopHandshakeTimeout() {
        handshakeExecutorRef.getAndSet(null)?.shutdownNow()
    }

    companion object {
        internal fun normalizeCloseCode(code: Int): Int =
            if (code in 1000..1003 || code in 1007..1011 || code in 3000..4999) code else 1000
    }

    private fun startHeartbeat(ws: WebSocket, listener: Listener) {
        if (closed.get()) return
        val executor = Executors.newSingleThreadScheduledExecutor()
        // 先完成排程再發布至 heartbeatExecutorRef，避免掛斷同時呼叫 stopHeartbeat() 關閉 executor 而拋出 RejectedExecutionException。
        executor.scheduleAtFixedRate(
            {
                if (closed.get()) {
                    executor.shutdown()
                    heartbeatExecutorRef.compareAndSet(executor, null)
                    return@scheduleAtFixedRate
                }
                val elapsedMs = TimeUnit.NANOSECONDS.toMillis(
                    System.nanoTime() - lastServerActivityNs.get()
                )
                // 若網路靜默斷線連續超過 heartbeatTimeoutMs 未收到任何訊息或 pong，主動結束通話避免麥克風長駐。
                if (elapsedMs > heartbeatTimeoutMs) {
                    if (closed.compareAndSet(false, true)) {
                        // 先通知上層並取消連線，最後才温和關閉 executor，避免先 shutdownNow() 中斷正在執行 listener 的當前執行緒。
                        try {
                            ws.cancel()
                            listener.onFailure("heartbeat_timeout")
                        } finally {
                            executor.shutdown()
                            heartbeatExecutorRef.compareAndSet(executor, null)
                        }
                    } else {
                        executor.shutdown()
                        heartbeatExecutorRef.compareAndSet(executor, null)
                    }
                    return@scheduleAtFixedRate
                }
                ws.send(VoiceCallProtocol.encodePingCommand())
            },
            heartbeatIntervalSec,
            heartbeatIntervalSec,
            TimeUnit.SECONDS
        )
        heartbeatExecutorRef.getAndSet(executor)?.shutdownNow()
        // 雙重檢查：若在建立與安裝期間已被其他執行緒標記關閉，立刻關閉新 executor 防止永久洩漏。
        if (closed.get()) {
            stopHeartbeat()
        }
    }

    private fun stopHeartbeat() {
        heartbeatExecutorRef.getAndSet(null)?.shutdownNow()
    }
}
