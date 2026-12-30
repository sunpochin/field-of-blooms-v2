// 檔案用途：管理全螢幕來電通知、90 秒鈴聲逾時、雙向語音通話（:core LiveVoiceCallSession）與掛斷釋放的前景服務。
// 所在層：android/app；確保鎖螢幕喚醒、通話期間不被系統回收，並作為 IncomingCallActivity 的單一狀態來源。
// 主要關聯：PhoneRingtonePlayer.kt、LiveVoiceCallSession.kt、IncomingCallActivity.kt、DeviceRegistryApi.kt。

package com.sunpochin.fieldofblooms.call

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.sunpochin.fieldofblooms.core.LiveVoiceCallSession
import com.sunpochin.fieldofblooms.core.StandbyServerEvent
import com.sunpochin.fieldofblooms.core.VoiceCallProtocol
import com.sunpochin.fieldofblooms.core.VoiceCallState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.TimeUnit

enum class CallPhase {
    IDLE,
    RINGING,
    IN_CALL,
    ENDED
}

data class ActiveCallUiState(
    val phase: CallPhase = CallPhase.IDLE,
    val callId: String = "",
    val callerName: String = IncomingCallPayload.DEFAULT_CALLER_NAME,
    val reason: String = "",
    val isTestRing: Boolean = false,
    val statusText: String = "",
    val isMuted: Boolean = false
)

class IncomingCallService : Service() {

    private val ringtonePlayer = PhoneRingtonePlayer()
    private val callAudioRouter by lazy { CallAudioRouter(applicationContext) }
    private val mainHandler = Handler(Looper.getMainLooper())
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var voiceSession: LiveVoiceCallSession? = null
    private var sessionCollectorJobs: List<Job> = emptyList()
    private var wakeLock: PowerManager.WakeLock? = null
    private var ringTimeoutRunnable: Runnable? = null
    // 響鈴期間開啟暫時 standby WebSocket 監聽 call_answered/call_declined，避免平板已處理後手機仍持續響鈴。
    private val ringWatcherClient = OkHttpClient.Builder()
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()
    private var ringWatcherSocket: WebSocket? = null
    private var ringResolutionCheckRunnable: Runnable? = null
    private var ringConfirmedPending = false

    override fun onCreate() {
        super.onCreate()
        ensureNotificationChannel()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_INCOMING_CALL -> handleIncomingCall(intent)
            ACTION_START_OUTGOING -> handleStartOutgoing()
            ACTION_ANSWER -> handleAnswerCall()
            ACTION_DECLINE -> handleDeclineCall()
            ACTION_HANGUP -> handleHangupCall()
            ACTION_TOGGLE_MUTE -> handleToggleMute()
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        cancelRingTimeout()
        stopRingWatcher()
        ringtonePlayer.stop()
        teardownVoiceSession()
        releaseWakeLock()
        ringWatcherClient.dispatcher.executorService.shutdown()
        ringWatcherClient.connectionPool.evictAll()
        serviceScope.cancel()
        super.onDestroy()
    }

    private fun teardownVoiceSession() {
        // 先取消舊 session 的 collectors 再結束舊 session，防止舊 Ended/Failed 事件誤殺新來電或通話。
        sessionCollectorJobs.forEach { it.cancel() }
        sessionCollectorJobs = emptyList()
        val previous = voiceSession
        voiceSession = null
        previous?.endCall()
        // 必須等 AudioTrack 停止後才解除擴音與通話模式，避免掛斷瞬間音訊跳回聽筒或爆音。
        callAudioRouter.release()
    }

    private fun handleIncomingCall(intent: Intent) {
        val callId = intent.getStringExtra(EXTRA_CALL_ID).orEmpty().ifBlank { "local-test" }
        val isTestRing = intent.getBooleanExtra(EXTRA_IS_TEST_RING, false)
        val current = _uiState.value

        // 忽略同一通來電的延遲重複推播，避免重新響鈴或中斷正在進行的通話。
        if (!isTestRing && (current.phase == CallPhase.RINGING || current.phase == CallPhase.IN_CALL) && current.callId == callId) {
            return
        }
        // 忙碌政策：長輩正在通話中收到另一通新來電時，不強制掛斷進行中的對話，改回報忙線拒接。
        if (current.phase == CallPhase.IN_CALL && !isTestRing && current.callId != callId) {
            val settings = DeviceSettingsStore(applicationContext).load()
            Thread { DeviceRegistryApi().declineCall(settings, callId) }.start()
            return
        }

        // 確認要接手新來電並降級前景服務前，先釋放舊通話音訊與 collectors。
        teardownVoiceSession()
        val callerName = intent.getStringExtra(EXTRA_CALLER_NAME)
            ?.ifBlank { IncomingCallPayload.DEFAULT_CALLER_NAME }
            ?: IncomingCallPayload.DEFAULT_CALLER_NAME
        val reason = intent.getStringExtra(EXTRA_REASON)
            ?.ifBlank { IncomingCallPayload.DEFAULT_REASON }
            ?: IncomingCallPayload.DEFAULT_REASON
        val ringTimeoutMs = intent.getLongExtra(
            EXTRA_RING_TIMEOUT_MS,
            IncomingCallPayload.DEFAULT_RING_TIMEOUT_MS
        )

        acquireScreenWakeLock()
        _uiState.value = ActiveCallUiState(
            phase = CallPhase.RINGING,
            callId = callId,
            callerName = callerName,
            reason = reason,
            isTestRing = isTestRing,
            statusText = if (isTestRing) "本地測試響鈴中（不會連網扣費）" else "正在響鈴，等待接聽…"
        )

        val notification = buildFullScreenNotification(callerName, reason)
        // 背景或鎖螢幕由 FCM 喚起時，不可提前啟用 microphone 類型（Android 14+ 會因 WIU 限制拋 SecurityException）；
        // 先以 phoneCall 類型響鈴，等使用者於可見畫面點擊「接聽」後再升級為 phoneCall|microphone。
        if (!startCallForeground(notification, includeMicrophone = false)) {
            finishCallWithStatus("無法啟動來電前景服務，請檢查權限設定")
            return
        }
        ringtonePlayer.start()
        scheduleRingTimeout(ringTimeoutMs)
        if (!isTestRing) {
            startRingWatcher(DeviceSettingsStore(applicationContext).load(), callId)
        }

        // 直接啟動鎖螢幕全螢幕 Activity（搭配通知 fullScreenIntent 雙保險）。
        runCatching { startActivity(createIncomingActivityIntent()) }
    }

    private fun handleStartOutgoing() {
        cancelRingTimeout()
        stopRingWatcher()
        ringtonePlayer.stop()
        val settings = DeviceSettingsStore(applicationContext).load()
        val notification = buildOngoingNotification("正在撥打給小花田…")
        if (!hasMicrophonePermission()) {
            // 缺權限結束前仍先以 phoneCall 型別滿足 startForegroundService 合約，避免系統拋超時例外。
            startCallForeground(notification, includeMicrophone = false)
            finishCallWithStatus("尚未允許麥克風權限，請先到設定開啟")
            return
        }
        if (!startCallForeground(notification, includeMicrophone = true)) {
            finishCallWithStatus("無法啟動通話麥克風服務，請確認權限設定")
            return
        }
        acquireScreenWakeLock()
        _uiState.value = ActiveCallUiState(
            phase = CallPhase.IN_CALL,
            callId = "",
            callerName = IncomingCallPayload.DEFAULT_CALLER_NAME,
            reason = "主動撥打語音陪伴",
            isTestRing = false,
            statusText = "正在連線小花田…"
        )
        runCatching { startActivity(createIncomingActivityIntent()) }
        beginVoiceSession(settings, callId = null)
    }

    private fun handleAnswerCall() {
        val current = _uiState.value
        // 僅在響鈴中接受接聽動作，防止重複或過期點擊重啟連線與麥克風。
        if (current.phase != CallPhase.RINGING) return

        cancelRingTimeout()
        stopRingWatcher()
        ringtonePlayer.stop()
        val settings = DeviceSettingsStore(applicationContext).load()

        // 測試響鈴一律維持純本地、不連網，符合響鈴畫面「不會連網扣費」的說明。
        if (current.isTestRing) {
            _uiState.value = current.copy(
                phase = CallPhase.IN_CALL,
                statusText = "測試響鈴接聽成功！（本測試不會連網）"
            )
            updateNotification("測試通話中")
            return
        }

        if (!hasMicrophonePermission()) {
            finishCallWithStatus("尚未允許麥克風權限，請先到設定開啟")
            return
        }
        val ongoingNotification = buildOngoingNotification("與小花田通話中")
        // 使用者已從可見的 IncomingCallActivity 點擊接聽，此時才安全升級包含 microphone 的前景服務類型。
        if (!startCallForeground(ongoingNotification, includeMicrophone = true)) {
            finishCallWithStatus("無法啟動通話麥克風服務，請確認權限設定")
            return
        }

        _uiState.value = current.copy(
            phase = CallPhase.IN_CALL,
            statusText = "正在連線小花田…"
        )
        beginVoiceSession(settings, callId = current.callId)
    }

    private fun hasMicrophonePermission(): Boolean =
        ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED

    private fun startCallForeground(notification: Notification, includeMicrophone: Boolean): Boolean {
        val serviceType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            if (includeMicrophone && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL or
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            } else {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL
            }
        } else {
            0
        }
        return runCatching {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, serviceType)
        }.onFailure { err ->
            Log.e(TAG, "startForeground failed (mic=$includeMicrophone): ${err.javaClass.simpleName}")
        }.isSuccess
    }

    private fun beginVoiceSession(settings: DeviceSettings, callId: String?) {
        // 必須在任何提早 return 前清掉既有 session，避免未設定時舊通話仍留在背景。
        teardownVoiceSession()
        if (!settings.isConfigured) {
            finishCallWithStatus("尚未在設定中填寫伺服器網址或通話密碼")
            return
        }
        val session = LiveVoiceCallSession()
        voiceSession = session
        // 開啟 AudioRecord/AudioTrack 前即鎖定免持擴音與最大音量，避免 Android 預設將 USAGE_VOICE_COMMUNICATION 導向聽筒。
        callAudioRouter.activateSpeakerMaxVolume()

        val muteJob = serviceScope.launch {
            session.isMuted.collect { muted ->
                if (voiceSession === session) {
                    _uiState.value = _uiState.value.copy(isMuted = muted)
                }
            }
        }
        val stateJob = serviceScope.launch {
            session.state.collect { state ->
                if (voiceSession !== session) return@collect
                when (state) {
                    VoiceCallState.Idle -> Unit
                    VoiceCallState.Connecting -> {
                        _uiState.value = _uiState.value.copy(statusText = "正在連線小花田…")
                    }
                    is VoiceCallState.Connected -> {
                        // AudioTrack 開始播放後再次確認擴音與最大音量未被系統音訊策略重置。
                        val speakerOn = callAudioRouter.ensureSpeakerMaxVolume()
                        val speakerLabel = if (speakerOn) "・擴音最大聲" else ""
                        _uiState.value = _uiState.value.copy(
                            statusText = "已接通$speakerLabel，請直接說話（最長 ${state.maxDurationSec / 60} 分鐘）"
                        )
                    }
                    is VoiceCallState.Ended -> {
                        finishCallWithStatus("通話已結束")
                    }
                    is VoiceCallState.Failed -> {
                        finishCallWithStatus("連線失敗：${state.reason}")
                    }
                }
            }
        }
        sessionCollectorJobs = listOf(muteJob, stateJob)
        session.startCall(settings.serverBaseUrl, settings.householdId, settings.voiceCallToken, callId)
    }

    private fun handleDeclineCall() {
        cancelRingTimeout()
        stopRingWatcher()
        ringtonePlayer.stop()
        val current = _uiState.value
        if (!current.isTestRing && current.callId.isNotBlank()) {
            val settings = DeviceSettingsStore(applicationContext).load()
            Thread {
                DeviceRegistryApi().declineCall(settings, current.callId)
            }.start()
        }
        finishCallWithStatus("已拒接來電")
    }

    private fun handleHangupCall() {
        cancelRingTimeout()
        stopRingWatcher()
        ringtonePlayer.stop()
        teardownVoiceSession()
        finishCallWithStatus("已掛斷電話")
    }

    private fun handleToggleMute() {
        val session = voiceSession ?: return
        session.setMuted(!session.isMuted.value)
    }

    private fun finishCallWithStatus(statusText: String) {
        cancelRingTimeout()
        stopRingWatcher()
        ringtonePlayer.stop()
        teardownVoiceSession()
        _uiState.value = _uiState.value.copy(
            phase = CallPhase.ENDED,
            statusText = statusText
        )
        releaseWakeLock()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun startRingWatcher(settings: DeviceSettings, callId: String) {
        stopRingWatcher()
        if (!settings.isConfigured || callId.isBlank()) return
        val request = runCatching {
            val url = VoiceCallProtocol.buildStandbyWebSocketUrl(
                settings.serverBaseUrl,
                settings.householdId
            )
            Request.Builder()
                .url(url)
                .header("Authorization", "Bearer ${settings.voiceCallToken}")
                .build()
        }.getOrNull() ?: return

        val listener = object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                val event = VoiceCallProtocol.parseStandbyEvent(text)
                mainHandler.post {
                    if (ringWatcherSocket !== webSocket) return@post
                    val current = _uiState.value
                    if (current.phase != CallPhase.RINGING || current.callId != callId) return@post
                    when (event) {
                        is StandbyServerEvent.IncomingCall -> {
                            if (event.callId == callId) {
                                ringConfirmedPending = true
                                ringResolutionCheckRunnable?.let { mainHandler.removeCallbacks(it) }
                                ringResolutionCheckRunnable = null
                            }
                        }
                        StandbyServerEvent.Ready -> {
                            // 若手機連上 standby 時伺服器已不再補送同一通 incoming_call，表示其他裝置已先行接聽或拒接。
                            if (!ringConfirmedPending) {
                                ringResolutionCheckRunnable?.let { mainHandler.removeCallbacks(it) }
                                val checkRunnable = Runnable {
                                    if (
                                        ringWatcherSocket === webSocket &&
                                        !ringConfirmedPending &&
                                        _uiState.value.phase == CallPhase.RINGING &&
                                        _uiState.value.callId == callId
                                    ) {
                                        finishCallWithStatus("來電已在其他裝置處理")
                                    }
                                }
                                ringResolutionCheckRunnable = checkRunnable
                                mainHandler.postDelayed(checkRunnable, 3_000L)
                            }
                        }
                        is StandbyServerEvent.CallAnswered -> {
                            if (event.callId.isBlank() || event.callId == callId) {
                                finishCallWithStatus("已在其他裝置接聽")
                            }
                        }
                        is StandbyServerEvent.CallDeclined -> {
                            if (event.callId.isBlank() || event.callId == callId) {
                                finishCallWithStatus("已在其他裝置拒接")
                            }
                        }
                        StandbyServerEvent.Unknown -> Unit
                    }
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                // 監聽通道失敗不中斷本地響鈴，交由逾時機制保底。
                Log.w(TAG, "ringWatcher failed: ${t.javaClass.simpleName}")
            }
        }
        ringWatcherSocket = ringWatcherClient.newWebSocket(request, listener)
    }

    private fun stopRingWatcher() {
        ringResolutionCheckRunnable?.let { mainHandler.removeCallbacks(it) }
        ringResolutionCheckRunnable = null
        ringConfirmedPending = false
        val previous = ringWatcherSocket
        ringWatcherSocket = null
        previous?.close(1000, "ring_ended")
    }

    private fun scheduleRingTimeout(timeoutMs: Long) {
        cancelRingTimeout()
        val timeoutSec = maxOf(1L, timeoutMs / 1_000L)
        val runnable = Runnable {
            if (_uiState.value.phase == CallPhase.RINGING) {
                ringtonePlayer.stop()
                finishCallWithStatus("未接來電（已超過 $timeoutSec 秒）")
            }
        }
        ringTimeoutRunnable = runnable
        mainHandler.postDelayed(runnable, timeoutMs)
    }

    private fun cancelRingTimeout() {
        ringTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
        ringTimeoutRunnable = null
    }

    private fun acquireScreenWakeLock() {
        releaseWakeLock()
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
        @Suppress("DEPRECATION")
        wakeLock = pm.newWakeLock(
            PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP,
            "FieldOfBloomsCall:IncomingCall"
        ).apply {
            acquire(180_000L)
        }
    }

    private fun releaseWakeLock() {
        runCatching {
            if (wakeLock?.isHeld == true) {
                wakeLock?.release()
            }
        }
        wakeLock = null
    }

    private fun ensureNotificationChannel() {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val channel = NotificationChannel(
            CHANNEL_ID,
            "小花田來電提醒",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "顯示鎖螢幕全螢幕來電畫面"
            setSound(null, null)
            enableVibration(true)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        manager.createNotificationChannel(channel)
    }

    private fun buildFullScreenNotification(callerName: String, reason: String): Notification {
        val fullScreenPendingIntent = PendingIntent.getActivity(
            this,
            100,
            createIncomingActivityIntent(),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.sym_action_call)
            .setContentTitle("$callerName 來電")
            .setContentText(reason)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setOngoing(true)
            .setFullScreenIntent(fullScreenPendingIntent, true)
            .setContentIntent(fullScreenPendingIntent)
            .build()
    }

    private fun buildOngoingNotification(text: String): Notification {
        val openPendingIntent = PendingIntent.getActivity(
            this,
            101,
            createIncomingActivityIntent(),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.sym_action_call)
            .setContentTitle("小花田電話")
            .setContentText(text)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setOngoing(true)
            .setContentIntent(openPendingIntent)
            .build()
    }

    private fun updateNotification(text: String) {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.notify(NOTIFICATION_ID, buildOngoingNotification(text))
    }

    private fun createIncomingActivityIntent(): Intent =
        Intent(this, IncomingCallActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }

    companion object {
        private const val TAG = "IncomingCallService"
        const val CHANNEL_ID = "bloom_incoming_calls"
        const val NOTIFICATION_ID = 7001

        const val ACTION_INCOMING_CALL = "com.sunpochin.fieldofblooms.call.ACTION_INCOMING_CALL"
        const val ACTION_START_OUTGOING = "com.sunpochin.fieldofblooms.call.ACTION_START_OUTGOING"
        const val ACTION_ANSWER = "com.sunpochin.fieldofblooms.call.ACTION_ANSWER"
        const val ACTION_DECLINE = "com.sunpochin.fieldofblooms.call.ACTION_DECLINE"
        const val ACTION_HANGUP = "com.sunpochin.fieldofblooms.call.ACTION_HANGUP"
        const val ACTION_TOGGLE_MUTE = "com.sunpochin.fieldofblooms.call.ACTION_TOGGLE_MUTE"

        const val EXTRA_CALL_ID = "call_id"
        const val EXTRA_HOUSEHOLD_ID = "household_id"
        const val EXTRA_CALLER_NAME = "caller_name"
        const val EXTRA_REASON = "reason"
        const val EXTRA_RING_TIMEOUT_MS = "ring_timeout_ms"
        const val EXTRA_IS_TEST_RING = "is_test_ring"

        private val _uiState = MutableStateFlow(ActiveCallUiState())
        val uiState: StateFlow<ActiveCallUiState> = _uiState.asStateFlow()

        fun startTestRing(context: Context) {
            val intent = Intent(context, IncomingCallService::class.java).apply {
                action = ACTION_INCOMING_CALL
                putExtra(EXTRA_CALL_ID, "local-test-ring")
                putExtra(EXTRA_CALLER_NAME, "小花田（測試）")
                putExtra(EXTRA_REASON, "測試全螢幕響鈴與鎖螢幕喚醒效果")
                putExtra(EXTRA_RING_TIMEOUT_MS, 30_000L)
                putExtra(EXTRA_IS_TEST_RING, true)
            }
            ContextCompat.startForegroundService(context, intent)
        }

        fun startOutgoingCall(context: Context) {
            val intent = Intent(context, IncomingCallService::class.java).apply {
                action = ACTION_START_OUTGOING
            }
            ContextCompat.startForegroundService(context, intent)
        }

        fun sendAction(context: Context, action: String) {
            val intent = Intent(context, IncomingCallService::class.java).apply {
                this.action = action
            }
            context.startService(intent)
        }
    }
}
