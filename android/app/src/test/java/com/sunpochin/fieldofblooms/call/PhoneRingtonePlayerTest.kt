// 檔案用途：驗證傳統雙音電話鈴聲波形長度、靜音間隔與不爆音振幅範圍。
// 所在層：android/app 單元測試；確保合成鈴聲有清楚的「鈴鈴— 停」節奏。
// 主要關聯：PhoneRingtonePlayer.kt。

package com.sunpochin.fieldofblooms.call

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs

class PhoneRingtonePlayerTest {

    @Test
    fun generatesThreeSecondCycleWithSilentGapAndBoundedAmplitude() {
        val samples = PhoneRingtonePlayer.generateDualToneCycleSamples(
            sampleRateHz = 22_050,
            durationMs = 3_000
        )
        assertEquals(66_150, samples.size)

        val peak = samples.maxOf { abs(it.toInt()) }
        assertTrue("鈴聲應有明顯音量", peak > 5_000)
        assertTrue("鈴聲不應破音削頂", peak <= Short.MAX_VALUE)

        // 2.5 秒處必須位於靜音休息段，讓長輩聽得出電話節奏。
        val silentIdx = (22_050 * 2.5).toInt()
        assertEquals(0, samples[silentIdx].toInt())
    }
}
