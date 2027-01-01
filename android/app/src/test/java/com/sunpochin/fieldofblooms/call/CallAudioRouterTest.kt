// 檔案用途：驗證 CallAudioRouter 的擴音切換順序、音量備份防覆寫與掛斷還原生命週期。
// 所在層：android/app 單元測試；確保通話時一定切至擴音最大聲，且掛斷後完整還原裝置原設定。
// 主要關聯：CallAudioRouter.kt。

package com.sunpochin.fieldofblooms.call

import android.media.AudioManager
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CallAudioRouterTest {

    private class FakeRoutingBackend : AudioRoutingBackend {
        val events = mutableListOf<String>()
        var currentMode = AudioManager.MODE_NORMAL
        var speakerOn = false
        var speakerRouted = false
        var earpieceVolume = 6
        var speakerVolume = 9
        var maxVolume = 15
        var focusActive = false
        var routeSucceeds = true

        override fun requestVoiceCallFocus(): Boolean {
            focusActive = true
            events.add("requestFocus")
            return true
        }

        override fun abandonVoiceCallFocus() {
            focusActive = false
            events.add("abandonFocus")
        }

        override fun getMode(): Int = currentMode

        override fun setMode(mode: Int) {
            currentMode = mode
            events.add("setMode:$mode")
        }

        override fun routeToBuiltinSpeaker(): Boolean {
            events.add("routeToSpeaker")
            if (!routeSucceeds) return false
            speakerRouted = true
            speakerOn = true
            return true
        }

        override fun clearSpeakerRoute(previousSpeakerphoneOn: Boolean) {
            events.add("clearSpeaker:$previousSpeakerphoneOn")
            speakerRouted = false
            speakerOn = previousSpeakerphoneOn
        }

        override fun isLegacySpeakerphoneOn(): Boolean = speakerOn

        override fun getVoiceCallVolume(): Int = if (speakerRouted) speakerVolume else earpieceVolume

        override fun getVoiceCallMaxVolume(): Int = maxVolume

        override fun setVoiceCallVolume(volume: Int) {
            events.add("setVolume:$volume@speaker=$speakerRouted")
            if (speakerRouted) speakerVolume = volume else earpieceVolume = volume
        }
    }

    @Test
    fun activatesSpeakerBeforeReadingAndMaxingVolumeAndRestoresOnRelease() {
        val backend = FakeRoutingBackend()
        val router = CallAudioRouter(backend)

        assertTrue(router.activateSpeakerMaxVolume())
        assertEquals(AudioManager.MODE_IN_COMMUNICATION, backend.currentMode)
        assertTrue(backend.speakerRouted)
        assertTrue(backend.focusActive)
        // 必須在切換到擴音後才將喇叭音量設至最大值，耳機／聽筒音量不受影響。
        assertEquals(15, backend.speakerVolume)
        assertEquals(6, backend.earpieceVolume)

        // Connected 再次確認不可將先前備份的 speakerVolume(9) 覆寫成 15。
        backend.speakerVolume = 10
        assertTrue(router.ensureSpeakerMaxVolume())
        assertEquals(15, backend.speakerVolume)

        router.release()
        assertEquals(AudioManager.MODE_NORMAL, backend.currentMode)
        assertFalse(backend.speakerRouted)
        assertFalse(backend.speakerOn)
        assertFalse(backend.focusActive)
        assertEquals("掛斷後應還原最初的擴音音量而非 15 或 10", 9, backend.speakerVolume)

        val restoreVolumeIdx = backend.events.indexOf("setVolume:9@speaker=true")
        val clearSpeakerIdx = backend.events.indexOf("clearSpeaker:false")
        assertTrue("須先還原喇叭音量再解除擴音路由", restoreVolumeIdx in 0 until clearSpeakerIdx)
    }

    @Test
    fun releaseWithoutActivateIsNoOpAndDoubleReleaseIsSafe() {
        val backend = FakeRoutingBackend()
        val router = CallAudioRouter(backend)

        router.release()
        assertTrue(backend.events.isEmpty())

        router.activateSpeakerMaxVolume()
        router.release()
        val countAfterFirstRelease = backend.events.size
        router.release()
        assertEquals(countAfterFirstRelease, backend.events.size)
    }

    @Test
    fun failedInitialSpeakerRouteDoesNotTouchEarpieceVolumeAndRetrySavesSpeakerVolume() {
        val backend = FakeRoutingBackend()
        backend.routeSucceeds = false
        val router = CallAudioRouter(backend)

        assertFalse(router.activateSpeakerMaxVolume())
        assertEquals("初次切擴音失敗時不可改動聽筒音量", 6, backend.earpieceVolume)
        assertEquals("初次切擴音失敗時不可改動喇叭音量", 9, backend.speakerVolume)

        // Connected 重試成功後才備份真實喇叭音量(9)並拉滿至 15。
        backend.routeSucceeds = true
        assertTrue(router.ensureSpeakerMaxVolume())
        assertEquals(15, backend.speakerVolume)
        assertEquals(6, backend.earpieceVolume)

        router.release()
        assertEquals("掛斷後應還原喇叭原本音量(9)而非聽筒音量(6)", 9, backend.speakerVolume)
        assertEquals("聽筒音量自始至終不可被改動", 6, backend.earpieceVolume)
    }
}
