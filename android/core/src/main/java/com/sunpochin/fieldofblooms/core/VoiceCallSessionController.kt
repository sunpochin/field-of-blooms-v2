// 檔案用途：定義 Android 即時語音通話狀態模型與對外控制器介面，解耦 :core 與 :app 介面層。
// 所在層：android/core；由 LiveVoiceCallSession 實作並供 IncomingCallService / Activity 訂閱。
// 主要關聯：LiveVoiceCallSession.kt、IncomingCallService.kt。

package com.sunpochin.fieldofblooms.core

import kotlinx.coroutines.flow.StateFlow

sealed class VoiceCallState {
    data object Idle : VoiceCallState()
    data object Connecting : VoiceCallState()
    data class Connected(val maxDurationSec: Int) : VoiceCallState()
    data class Ended(val reason: String) : VoiceCallState()
    data class Failed(val reason: String) : VoiceCallState()
}

interface VoiceCallSessionController {
    val state: StateFlow<VoiceCallState>
    val isMuted: StateFlow<Boolean>

    fun startCall(baseUrl: String, householdId: Int, token: String, callId: String? = null)
    fun setMuted(muted: Boolean)
    fun endCall()
}
