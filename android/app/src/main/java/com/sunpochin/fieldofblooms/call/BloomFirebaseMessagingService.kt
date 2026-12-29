// 檔案用途：接收 Firebase Cloud Messaging 高優先 data-only 來電訊息與 Token 更新，喚醒 IncomingCallService。
// 所在層：android/app；系統級推播入口，即使 App 關閉或螢幕鎖定也會由 Play Services 喚起。
// 主要關聯：IncomingCallPayload.kt、IncomingCallService.kt、DeviceRegistryApi.kt。

package com.sunpochin.fieldofblooms.call

import android.content.Intent
import androidx.core.content.ContextCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.time.Instant

class BloomFirebaseMessagingService : FirebaseMessagingService() {

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        val store = DeviceSettingsStore(applicationContext)
        val settings = store.load()
        if (!settings.isConfigured) return
        Thread {
            DeviceRegistryApi().registerDevice(settings, token).onSuccess {
                store.saveRegistrationResult(token, Instant.now().toString())
            }
        }.start()
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)
        val payload = IncomingCallPayload.fromFcmData(message.data) ?: return
        val intent = Intent(applicationContext, IncomingCallService::class.java).apply {
            action = IncomingCallService.ACTION_INCOMING_CALL
            putExtra(IncomingCallService.EXTRA_CALL_ID, payload.callId)
            putExtra(IncomingCallService.EXTRA_HOUSEHOLD_ID, payload.householdId)
            putExtra(IncomingCallService.EXTRA_CALLER_NAME, payload.callerName)
            putExtra(IncomingCallService.EXTRA_REASON, payload.reason)
            putExtra(IncomingCallService.EXTRA_RING_TIMEOUT_MS, payload.ringTimeoutMs)
            putExtra(IncomingCallService.EXTRA_IS_TEST_RING, false)
        }
        ContextCompat.startForegroundService(applicationContext, intent)
    }
}
