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
            if (
                latestSettings.pendingFcmToken.isBlank() &&
                latestSettings.lastFcmToken == fcmToken &&
                latestSettings.lastRegisteredConfigRevision == latestSettings.configRevision
            ) {
                onComplete?.invoke(Result.success(Unit))
                return@execute
            }
            // 送出 HTTP 前讀取最新 pendingFcmToken 與 configRevision，避免舊任務覆蓋或誤清新設定的重試狀態。
            val targetToken = latestSettings.pendingFcmToken.ifBlank { fcmToken }
            val result = api.registerDevice(latestSettings, targetToken)
            result.onSuccess {
                store.saveRegistrationResult(
                    targetToken,
                    latestSettings.configRevision,
                    Instant.now().toString()
                )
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
        // 重試不重寫 pendingFcmToken，避免啟動時讀到舊 token A 卻覆蓋同時抵達的新 token B。
        executor.execute {
            val latestSettings = store.load()
            val tokenToRegister = latestSettings.pendingFcmToken
            if (!latestSettings.isConfigured || tokenToRegister.isBlank()) return@execute
            val result = api.registerDevice(latestSettings, tokenToRegister)
            result.onSuccess {
                store.saveRegistrationResult(
                    tokenToRegister,
                    latestSettings.configRevision,
                    Instant.now().toString()
                )
            }
            onComplete?.invoke(result)
        }
    }
}
