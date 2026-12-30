// 檔案用途：使用純 AudioTrack 合成傳統雙音連續電話鈴聲（440+480Hz 疊加 880+960Hz 泛音與 18Hz 振鈴調變）。
// 所在層：android/app；對齊網頁 PWA 鈴聲聽感，讓長輩一聽就知道是小花田來電且不依賴外部音檔資源。
// 主要關聯：IncomingCallService.kt、PhoneRingtonePlayerTest.kt。

package com.sunpochin.fieldofblooms.call

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.PI
import kotlin.math.sin

class PhoneRingtonePlayer {
    private val playing = AtomicBoolean(false)
    private var ringThread: Thread? = null

    @Volatile
    private var audioTrack: AudioTrack? = null

    fun start() {
        if (!playing.compareAndSet(false, true)) return
        val cycleSamples = generateDualToneCycleSamples()
        val bufferBytes = maxOf(
            AudioTrack.getMinBufferSize(
                SAMPLE_RATE_HZ,
                AudioFormat.CHANNEL_OUT_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            ),
            cycleSamples.size * 2
        )

        val track = AudioTrack.Builder()
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
            )
            .setAudioFormat(
                AudioFormat.Builder()
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setSampleRate(SAMPLE_RATE_HZ)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                    .build()
            )
            .setBufferSizeInBytes(bufferBytes)
            .setTransferMode(AudioTrack.MODE_STREAM)
            .build()
        audioTrack = track
        track.play()

        ringThread = Thread({
            while (playing.get() && !Thread.currentThread().isInterrupted) {
                track.write(cycleSamples, 0, cycleSamples.size)
            }
        }, "bloom-ringtone").apply { start() }
    }

    fun stop() {
        if (!playing.compareAndSet(true, false)) return
        ringThread?.interrupt()
        ringThread = null
        runCatching {
            audioTrack?.pause()
            audioTrack?.flush()
            audioTrack?.stop()
            audioTrack?.release()
        }
        audioTrack = null
    }

    companion object {
        const val SAMPLE_RATE_HZ = 22_050
        // 3 秒一個完整循環：響 0.9s → 停 0.25s → 響 0.9s → 停 0.95s（傳統「鈴鈴— 鈴鈴—」節奏）。
        const val CYCLE_DURATION_MS = 3_000

        fun generateDualToneCycleSamples(
            sampleRateHz: Int = SAMPLE_RATE_HZ,
            durationMs: Int = CYCLE_DURATION_MS
        ): ShortArray {
            val totalSamples = (sampleRateHz.toLong() * durationMs / 1_000L).toInt()
            val samples = ShortArray(totalSamples)
            for (i in 0 until totalSamples) {
                val tSec = i.toDouble() / sampleRateHz
                val tMs = tSec * 1_000.0
                val isBurst = (tMs in 0.0..900.0) || (tMs in 1_150.0..2_050.0)
                if (!isBurst) {
                    samples[i] = 0
                    continue
                }
                val base = 0.35 * sin(2.0 * PI * 440.0 * tSec) +
                    0.35 * sin(2.0 * PI * 480.0 * tSec)
                val harmonic = 0.15 * sin(2.0 * PI * 880.0 * tSec) +
                    0.15 * sin(2.0 * PI * 960.0 * tSec)
                // 18Hz 振幅調變模擬傳統機械電話鈴聲抖動感。
                val flutter = 0.7 + 0.3 * sin(2.0 * PI * 18.0 * tSec)
                val value = ((base + harmonic) * flutter * 0.7).coerceIn(-1.0, 1.0)
                samples[i] = (value * Short.MAX_VALUE).toInt().toShort()
            }
            return samples
        }
    }
}
