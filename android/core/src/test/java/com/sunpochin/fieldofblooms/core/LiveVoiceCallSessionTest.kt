// 檔案用途：驗證 LiveVoiceCallSession 掛斷與 call_connected 回呼序列化，確保已結束的通話不會啟動音訊引擎。
// 所在層：android/core 單元測試；防止麥克風與播放執行緒於掛斷後仍繼續佔用硬體資源。
// 主要關聯：LiveVoiceCallSession.kt、VoiceCallSocketClient.kt。

package com.sunpochin.fieldofblooms.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger

class LiveVoiceCallSessionTest {

    private class FakeSocketClient : VoiceCallSocketClient() {
        var listener: Listener? = null
        var disconnectCalls: Int = 0
        override fun connect(url: String, listener: Listener) {
            this.listener = listener
        }
        override fun disconnectWithHangup() {
            disconnectCalls += 1
        }
    }

    private class FakeAudioEngine : CallAudioEngine {
        val starts = AtomicInteger(0)
        val stops = AtomicInteger(0)
        override fun setMuted(isMuted: Boolean) = Unit
        override fun start() {
            starts.incrementAndGet()
        }
        override fun enqueuePlayback(pcm24kBytes: ByteArray) = Unit
        override fun flushPlayback() = Unit
        override fun stop() {
            stops.incrementAndGet()
        }
    }

    @Test
    fun callConnectedAfterEndCallDoesNotStartAudioEngine() {
        val socket = FakeSocketClient()
        val engine = FakeAudioEngine()
        val session = LiveVoiceCallSession(socketClient = socket, audioEngineFactory = { _, _ -> engine })

        session.startCall("https://bloom.example.workers.dev", 1, "token", "call-1")
        session.endCall()
        socket.listener?.onEvent(VoiceCallServerEvent.CallConnected("call-1", 180))

        assertEquals(0, engine.starts.get())
        assertEquals(1, engine.stops.get())
        assertEquals(1, socket.disconnectCalls)
        assertTrue(session.state.value is VoiceCallState.Ended)
    }

    @Test
    fun onClosedTransitionsSessionToEndedAndStopsEngine() {
        val socket = FakeSocketClient()
        val engine = FakeAudioEngine()
        val session = LiveVoiceCallSession(socketClient = socket, audioEngineFactory = { _, _ -> engine })

        session.startCall("https://bloom.example.workers.dev", 1, "token", "call-2")
        socket.listener?.onEvent(VoiceCallServerEvent.CallConnected("call-2", 180))
        socket.listener?.onClosed("superseded_by_new_call")

        assertEquals(1, engine.starts.get())
        assertEquals(1, engine.stops.get())
        assertEquals(VoiceCallState.Ended("superseded_by_new_call"), session.state.value)
    }

    @Test
    fun onAudioEngineErrorTransitionsSessionToFailedAndStopsEngine() {
        val socket = FakeSocketClient()
        val engine = FakeAudioEngine()
        var reportError: ((String) -> Unit)? = null
        val session = LiveVoiceCallSession(
            socketClient = socket,
            audioEngineFactory = { _, onError ->
                reportError = onError
                engine
            }
        )

        session.startCall("https://bloom.example.workers.dev", 1, "token", "call-3")
        socket.listener?.onEvent(VoiceCallServerEvent.CallConnected("call-3", 180))
        reportError?.invoke("audio_record_failed_-3")

        assertEquals(1, engine.stops.get())
        assertEquals(1, socket.disconnectCalls)
        assertEquals(VoiceCallState.Failed("audio_record_failed_-3"), session.state.value)
    }

    @Test
    fun terminalStateIsPublishedOnlyAfterAudioEngineStopCompletes() {
        val socket = FakeSocketClient()
        val stopCompleted = AtomicInteger(0)
        var stateDuringStop: VoiceCallState? = null
        lateinit var session: LiveVoiceCallSession
        val observingEngine = object : CallAudioEngine {
            override fun setMuted(isMuted: Boolean) = Unit
            override fun start() = Unit
            override fun enqueuePlayback(pcm24kBytes: ByteArray) = Unit
            override fun flushPlayback() = Unit
            override fun stop() {
                stateDuringStop = session.state.value
                stopCompleted.incrementAndGet()
            }
        }
        session = LiveVoiceCallSession(socketClient = socket, audioEngineFactory = { _, _ -> observingEngine })
        session.startCall("https://bloom.example.workers.dev", 1, "token", "call-4")
        socket.listener?.onEvent(VoiceCallServerEvent.CallConnected("call-4", 180))
        socket.listener?.onEvent(VoiceCallServerEvent.CallEnded("max_duration_reached"))

        assertEquals(1, stopCompleted.get())
        assertTrue("stop() 執行當下尚未廣播終態", stateDuringStop is VoiceCallState.Connected)
        assertEquals(VoiceCallState.Ended("max_duration_reached"), session.state.value)
    }
}
