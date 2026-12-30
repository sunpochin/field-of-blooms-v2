// 檔案用途：封裝 Android 雙向即時音訊引擎（AudioRecord 16kHz 含硬體回音消除 + AudioTrack 24kHz 與 Barge-in 清音）。
// 所在層：android/core；負責硬體音訊執行緒管理與資源釋放。
// 主要關聯：VoiceCallProtocol.kt、LiveVoiceCallSession.kt。

package com.sunpochin.fieldofblooms.core

import android.annotation.SuppressLint
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

class VoiceAudioEngine(
    private val onCapturedChunk: (ByteArray) -> Unit,
    private val onError: (String) -> Unit = {}
) : CallAudioEngine {
    private data class PlaybackChunk(val generation: Long, val bytes: ByteArray)

    private val running = AtomicBoolean(false)
    private val muted = AtomicBoolean(false)
    private val playbackQueue = LinkedBlockingQueue<PlaybackChunk>()
    // 透過世代號與播放鎖協調 barge-in 清音與背景播放執行緒，防止已出隊的舊音訊在 flush 後被寫回硬體緩衝。
    private val playbackGeneration = AtomicLong(0L)
    private val playbackLock = Any()

    @Volatile
    private var audioRecord: AudioRecord? = null

    @Volatile
    private var audioTrack: AudioTrack? = null

    @Volatile
    private var echoCanceler: AcousticEchoCanceler? = null

    @Volatile
    private var noiseSuppressor: NoiseSuppressor? = null

    private var recordThread: Thread? = null
    private var playThread: Thread? = null

    override fun setMuted(isMuted: Boolean) {
        muted.set(isMuted)
    }

    @SuppressLint("MissingPermission")
    override fun start() {
        if (!running.compareAndSet(false, true)) return

        val recordBufferSize = maxOf(
            AudioRecord.getMinBufferSize(
                VoiceCallProtocol.INPUT_SAMPLE_RATE_HZ,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            ),
            VoiceCallProtocol.DEFAULT_CHUNK_BYTES * 2
        )

        val recorder = AudioRecord(
            // 使用 VOICE_COMMUNICATION 才會啟用手機系統層的免持通話回音消除管線。
            MediaRecorder.AudioSource.VOICE_COMMUNICATION,
            VoiceCallProtocol.INPUT_SAMPLE_RATE_HZ,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            recordBufferSize
        )
        audioRecord = recorder

        val sessionId = recorder.audioSessionId
        if (AcousticEchoCanceler.isAvailable()) {
            echoCanceler = AcousticEchoCanceler.create(sessionId)?.apply { enabled = true }
        }
        if (NoiseSuppressor.isAvailable()) {
            noiseSuppressor = NoiseSuppressor.create(sessionId)?.apply { enabled = true }
        }

        val trackBufferSize = maxOf(
            AudioTrack.getMinBufferSize(
                VoiceCallProtocol.OUTPUT_SAMPLE_RATE_HZ,
                AudioFormat.CHANNEL_OUT_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            ),
            9_600
        )
        val track = AudioTrack.Builder()
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build()
            )
            .setAudioFormat(
                AudioFormat.Builder()
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setSampleRate(VoiceCallProtocol.OUTPUT_SAMPLE_RATE_HZ)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                    .build()
            )
            .setBufferSizeInBytes(trackBufferSize)
            .setTransferMode(AudioTrack.MODE_STREAM)
            .build()
        audioTrack = track

        recorder.startRecording()
        // 某些裝置或權限異常下 startRecording() 不會拋例外但會停在 STOPPED；立即檢查並釋放避免假接通。
        if (recorder.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
            stop()
            throw IllegalStateException("AudioRecord failed to enter RECORDSTATE_RECORDING")
        }
        track.play()

        playbackGeneration.set(0L)
        recordThread = Thread({ captureLoop(recorder) }, "bloom-audio-capture").apply { start() }
        playThread = Thread({ playbackLoop(track) }, "bloom-audio-playback").apply { start() }
    }

    override fun enqueuePlayback(pcm24kBytes: ByteArray) {
        if (!running.get() || pcm24kBytes.isEmpty()) return
        playbackQueue.offer(PlaybackChunk(playbackGeneration.get(), pcm24kBytes))
    }

    // 長輩插話（Barge-in）時必須立刻遞增世代號並清空佇列與硬體緩衝，讓小花田馬上安靜聽長輩講話。
    override fun flushPlayback() {
        synchronized(playbackLock) {
            playbackGeneration.incrementAndGet()
            playbackQueue.clear()
            val track = audioTrack ?: return
            runCatching {
                track.pause()
                track.flush()
                if (running.get()) {
                    track.play()
                }
            }
        }
    }

    override fun stop() {
        if (!running.compareAndSet(true, false)) return
        playbackGeneration.incrementAndGet()
        playbackQueue.clear()

        val oldRecordThread = recordThread
        val oldPlayThread = playThread
        oldRecordThread?.interrupt()
        oldPlayThread?.interrupt()
        recordThread = null
        playThread = null
        // 先等播放執行緒退出再釋放 AudioTrack，避免 track.write() 與 release() 競態。
        runCatching { oldPlayThread?.join(200) }

        runCatching { echoCanceler?.release() }
        echoCanceler = null
        runCatching { noiseSuppressor?.release() }
        noiseSuppressor = null

        runCatching {
            audioRecord?.stop()
            audioRecord?.release()
        }
        audioRecord = null

        runCatching {
            audioTrack?.pause()
            audioTrack?.flush()
            audioTrack?.stop()
            audioTrack?.release()
        }
        audioTrack = null
    }

    private fun captureLoop(recorder: AudioRecord) {
        val buffer = ByteArray(VoiceCallProtocol.DEFAULT_CHUNK_BYTES)
        while (running.get() && !Thread.currentThread().isInterrupted) {
            val read = recorder.read(buffer, 0, buffer.size)
            if (read < 0) {
                // 正常 stop() 期間 running 已為 false，忽略收尾錯誤碼；仍在通話中才上報錄音失敗。
                if (running.get()) {
                    onError("audio_record_failed_$read")
                }
                break
            }
            if (read > 0 && !muted.get()) {
                onCapturedChunk(buffer.copyOf(read))
            }
        }
    }

    private fun playbackLoop(track: AudioTrack) {
        while (running.get() && !Thread.currentThread().isInterrupted) {
            val chunk = try {
                playbackQueue.poll(100, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                break
            }
            if (chunk != null && running.get()) {
                synchronized(playbackLock) {
                    // 寫入前在鎖內再次比對世代號，避免 flushPlayback() 前已出隊的舊句片段在清音後重新播放。
                    if (running.get() && chunk.generation == playbackGeneration.get()) {
                        track.write(chunk.bytes, 0, chunk.bytes.size)
                    }
                }
            }
        }
    }
}
