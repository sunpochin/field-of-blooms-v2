// 檔案用途：整合 VoiceCallSocketClient 與 VoiceAudioEngine，提供給 :app 使用的完整通話工作階段控制器。
// 所在層：android/core；協調連線狀態、雙向串流啟停與插話 Barge-in 清音。
// 主要關聯：VoiceCallSessionController.kt、VoiceCallSocketClient.kt、VoiceAudioEngine.kt。

package com.sunpochin.fieldofblooms.core

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.util.concurrent.atomic.AtomicBoolean

class LiveVoiceCallSession(
    private val socketClient: VoiceCallSocketClient = VoiceCallSocketClient()
) : VoiceCallSessionController {

    private val _state = MutableStateFlow<VoiceCallState>(VoiceCallState.Idle)
    override val state: StateFlow<VoiceCallState> = _state.asStateFlow()

    private val _isMuted = MutableStateFlow(false)
    override val isMuted: StateFlow<Boolean> = _isMuted.asStateFlow()

    private val ending = AtomicBoolean(false)
    private var audioEngine: VoiceAudioEngine? = null

    override fun startCall(baseUrl: String, householdId: Int, token: String, callId: String?) {
        if (baseUrl.isBlank() || token.isBlank()) {
            _state.value = VoiceCallState.Failed("尚未設定伺服器網址或通話密碼")
            return
        }
        ending.set(false)
        _state.value = VoiceCallState.Connecting

        val engine = VoiceAudioEngine { chunk ->
            socketClient.sendAudioChunk(chunk)
        }
        engine.setMuted(_isMuted.value)
        audioEngine = engine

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
                            _state.value = VoiceCallState.Connected(event.maxDurationSec)
                            runCatching { engine.start() }
                                .onFailure {
                                    finishWithState(VoiceCallState.Failed("無法啟動麥克風或喇叭"))
                                }
                        }
                        is VoiceCallServerEvent.Audio -> engine.enqueuePlayback(event.pcm24kBytes)
                        VoiceCallServerEvent.Interrupted -> engine.flushPlayback()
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
                    if (!ending.get()) {
                        finishWithState(VoiceCallState.Ended(reason))
                    }
                }

                override fun onFailure(message: String) {
                    if (!ending.get()) {
                        finishWithState(VoiceCallState.Failed(message))
                    }
                }
            }
        )
    }

    override fun setMuted(muted: Boolean) {
        _isMuted.value = muted
        audioEngine?.setMuted(muted)
    }

    override fun endCall() {
        finishWithState(VoiceCallState.Ended("client_hangup"))
    }

    private fun finishWithState(nextState: VoiceCallState) {
        if (!ending.compareAndSet(false, true)) return
        audioEngine?.stop()
        audioEngine = null
        socketClient.disconnectWithHangup()
        _state.value = nextState
    }
}
