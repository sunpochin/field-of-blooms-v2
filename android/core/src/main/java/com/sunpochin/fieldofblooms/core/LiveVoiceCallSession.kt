// 檔案用途：整合 VoiceCallSocketClient 與 VoiceAudioEngine，提供給 :app 使用的完整通話工作階段控制器。
// 所在層：android/core；協調連線狀態、雙向串流啟停與插話 Barge-in 清音。
// 主要關聯：VoiceCallSessionController.kt、VoiceCallSocketClient.kt、VoiceAudioEngine.kt。

package com.sunpochin.fieldofblooms.core

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

// 定義最小音訊引擎介面，讓單元測試可於 JVM 驗證連線與掛斷競態而不依賴 Android 音訊硬體。
interface CallAudioEngine {
    fun setMuted(isMuted: Boolean)
    fun start()
    fun enqueuePlayback(pcm24kBytes: ByteArray)
    fun flushPlayback()
    fun stop()
}

class LiveVoiceCallSession(
    private val socketClient: VoiceCallSocketClient = VoiceCallSocketClient(),
    private val audioEngineFactory: (
        onCapturedChunk: (ByteArray) -> Unit,
        onError: (String) -> Unit
    ) -> CallAudioEngine = { onChunk, onError ->
        VoiceAudioEngine(onChunk, onError)
    }
) : VoiceCallSessionController {

    private val _state = MutableStateFlow<VoiceCallState>(VoiceCallState.Idle)
    override val state: StateFlow<VoiceCallState> = _state.asStateFlow()

    private val _isMuted = MutableStateFlow(false)
    override val isMuted: StateFlow<Boolean> = _isMuted.asStateFlow()

    // 以同一把鎖序列化音訊啟動（背景 WebSocket 回呼）與結束掛斷（主執行緒），避免掛斷後才啟動麥克風導致資源洩漏。
    private val lifecycleLock = Any()
    private var ending = false
    private var audioEngine: CallAudioEngine? = null

    override fun startCall(baseUrl: String, householdId: Int, token: String, callId: String?) {
        if (baseUrl.isBlank() || token.isBlank()) {
            _state.value = VoiceCallState.Failed("尚未設定伺服器網址或通話密碼")
            return
        }

        val engine = audioEngineFactory(
            { chunk -> socketClient.sendAudioChunk(chunk) },
            { reason -> finishWithState(VoiceCallState.Failed(reason)) }
        )
        synchronized(lifecycleLock) {
            ending = false
            engine.setMuted(_isMuted.value)
            audioEngine = engine
            _state.value = VoiceCallState.Connecting
        }

        val wsUrl = VoiceCallProtocol.buildCallWebSocketUrl(baseUrl, householdId, token, callId)
        socketClient.connect(
            wsUrl,
            object : VoiceCallSocketClient.Listener {
                override fun onOpen() {
                    // 等待伺服器回傳 call_connected（代表 Gemini Live setup 完成）後才開麥，避免開場漏音。
                }

                override fun onEvent(event: VoiceCallServerEvent) {
                    when (event) {
                        is VoiceCallServerEvent.CallConnected -> {
                            val startResult = synchronized(lifecycleLock) {
                                if (ending || audioEngine !== engine) return@synchronized null
                                runCatching {
                                    engine.start()
                                }.onSuccess {
                                    _state.value = VoiceCallState.Connected(event.maxDurationSec)
                                }
                            } ?: return
                            startResult.onFailure {
                                finishWithState(VoiceCallState.Failed("無法啟動麥克風或喇叭"))
                            }
                        }
                        is VoiceCallServerEvent.Audio -> {
                            val active = synchronized(lifecycleLock) {
                                if (ending) null else audioEngine
                            }
                            active?.enqueuePlayback(event.pcm24kBytes)
                        }
                        VoiceCallServerEvent.Interrupted -> {
                            val active = synchronized(lifecycleLock) {
                                if (ending) null else audioEngine
                            }
                            active?.flushPlayback()
                        }
                        is VoiceCallServerEvent.CallEnded -> {
                            finishWithState(VoiceCallState.Ended(event.reason))
                        }
                        VoiceCallServerEvent.TurnComplete,
                        is VoiceCallServerEvent.Telemetry,
                        VoiceCallServerEvent.Pong,
                        VoiceCallServerEvent.Unknown -> Unit
                    }
                }

                override fun onClosed(reason: String) {
                    finishWithState(VoiceCallState.Ended(reason))
                }

                override fun onFailure(message: String) {
                    finishWithState(VoiceCallState.Failed(message))
                }
            }
        )
    }

    override fun setMuted(muted: Boolean) {
        synchronized(lifecycleLock) {
            _isMuted.value = muted
            audioEngine?.setMuted(muted)
        }
    }

    override fun endCall() {
        finishWithState(VoiceCallState.Ended("client_hangup"))
    }

    private fun finishWithState(nextState: VoiceCallState) {
        val engineToStop = synchronized(lifecycleLock) {
            if (ending) return
            ending = true
            val current = audioEngine
            audioEngine = null
            _state.value = nextState
            current
        }
        engineToStop?.stop()
        socketClient.disconnectWithHangup()
    }
}
