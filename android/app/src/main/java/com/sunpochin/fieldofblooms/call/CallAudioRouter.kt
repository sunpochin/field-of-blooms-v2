// 檔案用途：管理通話期間的 Android 擴音喇叭路由、音訊焦點與通話音量最大化，並在掛斷後安全還原原設定。
// 所在層：android/app；封裝 AudioManager 與 API 31+ setCommunicationDevice 細節，避免通話聲音誤走聽筒。
// 主要關聯：IncomingCallService.kt、AndroidManifest.xml、CallAudioRouterTest.kt。

package com.sunpochin.fieldofblooms.call

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.util.Log

interface AudioRoutingBackend {
    fun requestVoiceCallFocus(): Boolean
    fun abandonVoiceCallFocus()
    fun getMode(): Int
    fun setMode(mode: Int)
    fun routeToBuiltinSpeaker(): Boolean
    fun clearSpeakerRoute(previousSpeakerphoneOn: Boolean)
    fun isLegacySpeakerphoneOn(): Boolean
    fun getVoiceCallVolume(): Int
    fun getVoiceCallMaxVolume(): Int
    fun setVoiceCallVolume(volume: Int)
}

class CallAudioRouter(
    private val backend: AudioRoutingBackend
) {
    constructor(context: Context) : this(AndroidAudioRoutingBackend(context.applicationContext))

    private val lock = Any()
    private var activated = false
    private var previousMode = AudioManager.MODE_NORMAL
    private var previousSpeakerphoneOn = false
    private var previousSpeakerVolume = -1

    // 接通前即切換到免持擴音並拉滿通話音量：Android 會依輸出裝置分開記住 STREAM_VOICE_CALL 音量，因此必須在確認已切到喇叭後才備份並拉滿音量。
    fun activateSpeakerMaxVolume(): Boolean = synchronized(lock) {
        if (!activated) {
            previousMode = backend.getMode()
            previousSpeakerphoneOn = backend.isLegacySpeakerphoneOn()
            activated = true
            runCatching { backend.requestVoiceCallFocus() }
        }
        runCatching { backend.setMode(AudioManager.MODE_IN_COMMUNICATION) }
        return routeAndMaximizeSpeaker()
    }

    // AudioTrack 開始播放後部分 Samsung One UI 機型會重設音訊路由，需於 Connected 狀態再次鎖定擴音與最大音量而不覆寫原備份值。
    fun ensureSpeakerMaxVolume(): Boolean = synchronized(lock) {
        if (!activated) {
            return activateSpeakerMaxVolume()
        }
        runCatching { backend.setMode(AudioManager.MODE_IN_COMMUNICATION) }
        return routeAndMaximizeSpeaker()
    }

    private fun routeAndMaximizeSpeaker(): Boolean {
        val speakerRouted = runCatching { backend.routeToBuiltinSpeaker() }.getOrDefault(false)
        // 僅在確認已成功切入擴音喇叭後才備份與放大音量，避免切換失敗時誤把聽筒音量寫成擴音備份並拉滿聽筒。
        if (speakerRouted) {
            if (previousSpeakerVolume < 0) {
                previousSpeakerVolume = runCatching { backend.getVoiceCallVolume() }.getOrDefault(-1)
            }
            applyMaxVoiceCallVolume()
        }
        return speakerRouted
    }

    // 掛斷後依「先還原該裝置音量 → 解除擴音 → 還原 mode → 歸還音訊焦點」順序收尾，避免影響一般來電與媒體聲音。
    fun release() {
        synchronized(lock) {
            if (!activated) return
            val savedMode = previousMode
            val savedSpeakerphoneOn = previousSpeakerphoneOn
            val savedSpeakerVolume = previousSpeakerVolume
            activated = false
            previousSpeakerVolume = -1

            if (savedSpeakerVolume >= 0) {
                runCatching { backend.setVoiceCallVolume(savedSpeakerVolume) }
            }
            runCatching { backend.clearSpeakerRoute(savedSpeakerphoneOn) }
            runCatching { backend.setMode(savedMode) }
            runCatching { backend.abandonVoiceCallFocus() }
        }
    }

    private fun applyMaxVoiceCallVolume() {
        runCatching {
            val maxVol = backend.getVoiceCallMaxVolume()
            if (maxVol > 0) {
                backend.setVoiceCallVolume(maxVol)
            }
        }
    }

    private class AndroidAudioRoutingBackend(
        context: Context
    ) : AudioRoutingBackend {
        private val audioManager =
            context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        private var focusRequest: AudioFocusRequest? = null

        override fun requestVoiceCallFocus(): Boolean {
            val attrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build()
            val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(attrs)
                .setAcceptsDelayedFocusGain(false)
                .setOnAudioFocusChangeListener { }
                .build()
            focusRequest = req
            return audioManager.requestAudioFocus(req) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        }

        override fun abandonVoiceCallFocus() {
            val req = focusRequest ?: return
            focusRequest = null
            audioManager.abandonAudioFocusRequest(req)
        }

        override fun getMode(): Int = audioManager.mode

        override fun setMode(mode: Int) {
            audioManager.mode = mode
        }

        override fun routeToBuiltinSpeaker(): Boolean {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val speaker = audioManager.availableCommunicationDevices
                    .firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
                if (speaker != null) {
                    val ok = audioManager.setCommunicationDevice(speaker)
                    if (ok) return true
                    Log.w(TAG, "setCommunicationDevice(speaker) returned false, falling back")
                }
            }
            @Suppress("DEPRECATION")
            audioManager.isSpeakerphoneOn = true
            @Suppress("DEPRECATION")
            return audioManager.isSpeakerphoneOn
        }

        override fun clearSpeakerRoute(previousSpeakerphoneOn: Boolean) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                audioManager.clearCommunicationDevice()
            } else {
                @Suppress("DEPRECATION")
                audioManager.isSpeakerphoneOn = previousSpeakerphoneOn
            }
        }

        @Suppress("DEPRECATION")
        override fun isLegacySpeakerphoneOn(): Boolean = audioManager.isSpeakerphoneOn

        override fun getVoiceCallVolume(): Int =
            audioManager.getStreamVolume(AudioManager.STREAM_VOICE_CALL)

        override fun getVoiceCallMaxVolume(): Int =
            audioManager.getStreamMaxVolume(AudioManager.STREAM_VOICE_CALL)

        override fun setVoiceCallVolume(volume: Int) {
            audioManager.setStreamVolume(AudioManager.STREAM_VOICE_CALL, volume, 0)
        }
    }

    companion object {
        private const val TAG = "CallAudioRouter"
    }
}
