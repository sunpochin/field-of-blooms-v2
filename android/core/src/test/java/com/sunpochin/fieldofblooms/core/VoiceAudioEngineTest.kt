// 檔案用途：驗證 VoiceAudioEngine.boostPlaybackPcm16 的線性增益、軟限幅防削頂、正負對稱與奇數長度防呆。
// 所在層：android/core 單元測試；確保長輩擴音放大同時不會破音削頂或溢位。
// 主要關聯：VoiceAudioEngine.kt。

package com.sunpochin.fieldofblooms.core

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs

class VoiceAudioEngineTest {

    private fun shortsToLeBytes(samples: ShortArray): ByteArray {
        val bytes = ByteArray(samples.size * 2)
        for (i in samples.indices) {
            val v = samples[i].toInt()
            bytes[i * 2] = (v and 0xFF).toByte()
            bytes[i * 2 + 1] = ((v shr 8) and 0xFF).toByte()
        }
        return bytes
    }

    private fun leBytesToShorts(bytes: ByteArray): ShortArray {
        val count = bytes.size / 2
        val samples = ShortArray(count)
        for (i in 0 until count) {
            val lo = bytes[i * 2].toInt() and 0xFF
            val hi = bytes[i * 2 + 1].toInt()
            samples[i] = ((hi shl 8) or lo).toShort()
        }
        return samples
    }

    @Test
    fun doublesQuietSpeechWithoutDistortionAndPreservesPolarity() {
        val input = shortArrayOf(0, 1000, -1000, 5000, -5000)
        val inputBytes = shortsToLeBytes(input)
        val snapshot = inputBytes.copyOf()

        val boosted = VoiceAudioEngine.boostPlaybackPcm16(inputBytes)
        val out = leBytesToShorts(boosted)

        // 輸入陣列不可被原地修改。
        assertArrayEquals(snapshot, inputBytes)
        assertEquals(0, out[0].toInt())
        assertEquals(2000, out[1].toInt())
        assertEquals(-2000, out[2].toInt())
        assertEquals(10000, out[3].toInt())
        assertEquals(-10000, out[4].toInt())
    }

    @Test
    fun softLimitsFullScalePeaksBelowClippingRange() {
        val input = shortArrayOf(20000, -20000, Short.MAX_VALUE, Short.MIN_VALUE)
        val out = leBytesToShorts(VoiceAudioEngine.boostPlaybackPcm16(shortsToLeBytes(input)))

        assertTrue("正峰值應大於原訊號且低於硬削頂", out[0] > 20000 && out[0] < Short.MAX_VALUE)
        assertTrue("負峰值應保持負極性且不溢位", out[1] < -20000 && out[1] > Short.MIN_VALUE)
        assertEquals("正負限幅須對稱", out[0].toInt(), -out[1].toInt())
        assertTrue("滿刻度正波不可溢位反轉", out[2] > 30000 && out[2] < Short.MAX_VALUE)
        assertTrue("滿刻度負波不可溢位反轉", out[3] < -30000 && out[3] > Short.MIN_VALUE)
        assertTrue("軟限幅應維持於安全餘裕", abs(out[2].toInt()) <= 32767)
    }

    @Test
    fun handlesEmptyAndOddLengthInputSafely() {
        assertEquals(0, VoiceAudioEngine.boostPlaybackPcm16(byteArrayOf()).size)

        val odd = byteArrayOf(0xE8.toByte(), 0x03.toByte(), 0x55.toByte()) // 1000 + trailing byte
        val boosted = VoiceAudioEngine.boostPlaybackPcm16(odd)
        assertEquals(3, boosted.size)
        assertEquals(2000, leBytesToShorts(boosted)[0].toInt())
        assertEquals(0x55.toByte(), boosted[2])
    }
}
