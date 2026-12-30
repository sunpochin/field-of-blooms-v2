// 檔案用途：以單一執行緒序列協調裝置推播註冊（MainActivity 儲存與 FCM onNewToken），避免亂序覆寫家庭綁定並持久化失敗重試。
// 所在層：android/app；確保 pendingFcmToken 直到伺服器確認接受後才清除。
// 主要關聯：DeviceSettingsStore.kt、DeviceRegistryApi.kt、BloomFirebaseMessagingService.kt、MainActivity.kt。

package com.sunpochin.fieldofblooms.call

import android.content.Context
import java.time.Instant
import java.util.concurrent.Executors

object DeviceRegistrationCoordinator {
    private val executor = Executors.newSingleThreadExecutor()
    private val api = DeviceRegistryApi()

    fun enqueueRegistration(
        context: Context,
        fcmToken: String,
        onComplete: ((Result<Unit>) -> Unit)? = null
    ) {
        val appContext = context.applicationContext
        val store = DeviceSettingsStore(appContext)
        // 先寫入 pendingFcmToken，確保行程若在 HTTP 途中被回收，下次啟動仍會自動補註冊。
        store.savePendingFcmToken(fcmToken)

        executor.execute {
            val latestSettings = store.load()
            if (!latestSettings.isConfigured) {
                onComplete?.invoke(Result.failure(IllegalStateException("尚未設定伺服器網址或通話密碼")))
                return@execute
            }
            val result = api.registerDevice(latestSettings, fcmToken)
            result.onSuccess {
                store.saveRegistrationResult(fcmToken, Instant.now().toString())
            }
            onComplete?.invoke(result)
        }
    }

    fun retryPendingIfNeeded(
        context: Context,
        onComplete: ((Result<Unit>) -> Unit)? = null
    ) {
        val store = DeviceSettingsStore(context.applicationContext)
        val settings = store.load()
        if (!settings.isConfigured || settings.pendingFcmToken.isBlank()) return
        enqueueRegistration(context, settings.pendingFcmToken, onComplete)
    }
}
