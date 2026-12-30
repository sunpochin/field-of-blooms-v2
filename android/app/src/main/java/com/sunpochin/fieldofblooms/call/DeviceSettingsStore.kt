// 檔案用途：使用 Android Keystore（EncryptedSharedPreferences）安全儲存伺服器網址、家庭編號、通話密碼與待重試 FCM Token。
// 所在層：android/app；憑證保存邊界，加密失敗時 fail-closed 拒存明文，嚴禁寫入 log 或允許系統雲端備份。
// 主要關聯：MainActivity.kt、BloomFirebaseMessagingService.kt、DeviceRegistrationCoordinator.kt、IncomingCallService.kt。

package com.sunpochin.fieldofblooms.call

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

data class DeviceSettings(
    val serverBaseUrl: String = "",
    val householdId: Int = 1,
    val voiceCallToken: String = "",
    val deviceLabel: String = "Galaxy A55",
    val lastRegisteredAt: String = "",
    val lastFcmToken: String = "",
    val pendingFcmToken: String = "",
    val configRevision: Long = 0L,
    val lastRegisteredConfigRevision: Long = -1L,
    val pendingConfigRevision: Long = -1L
) {
    val isConfigured: Boolean
        get() = serverBaseUrl.isNotBlank() && voiceCallToken.isNotBlank()
}

class DeviceSettingsStore(context: Context) {
    private val prefs: SharedPreferences? = createEncryptedPrefs(context.applicationContext)

    val isEncryptionAvailable: Boolean
        get() = prefs != null

    fun load(): DeviceSettings {
        val store = prefs ?: return DeviceSettings()
        return synchronized(pendingTokenLock) {
            DeviceSettings(
                serverBaseUrl = store.getString(KEY_SERVER_URL, "").orEmpty(),
                householdId = store.getInt(KEY_HOUSEHOLD_ID, 1).coerceAtLeast(1),
                voiceCallToken = store.getString(KEY_VOICE_TOKEN, "").orEmpty(),
                deviceLabel = store.getString(KEY_DEVICE_LABEL, "Galaxy A55").orEmpty().ifBlank { "Galaxy A55" },
                lastRegisteredAt = store.getString(KEY_LAST_REGISTERED_AT, "").orEmpty(),
                lastFcmToken = store.getString(KEY_LAST_FCM_TOKEN, "").orEmpty(),
                pendingFcmToken = store.getString(KEY_PENDING_FCM_TOKEN, "").orEmpty(),
                configRevision = store.getLong(KEY_CONFIG_REVISION, 0L),
                lastRegisteredConfigRevision = store.getLong(KEY_LAST_REGISTERED_CONFIG_REVISION, -1L),
                pendingConfigRevision = store.getLong(KEY_PENDING_CONFIG_REVISION, -1L)
            )
        }
    }

    fun saveConfig(
        serverBaseUrl: String,
        householdId: Int,
        voiceCallToken: String,
        deviceLabel: String
    ): Result<Unit> = runCatching {
        val store = prefs ?: error("裝置加密儲存區無法初始化，已拒絕以明文保存通話密碼")
        val ok = synchronized(pendingTokenLock) {
            // 每次儲存設定都遞增版本號，並把既有待重試 token 綁到新版本，防止舊設定的註冊結果誤清掉新設定的重試紀錄。
            val nextRevision = store.getLong(KEY_CONFIG_REVISION, 0L) + 1L
            val editor = store.edit()
                .putString(KEY_SERVER_URL, serverBaseUrl.trim().trimEnd('/'))
                .putInt(KEY_HOUSEHOLD_ID, householdId.coerceAtLeast(1))
                .putString(KEY_VOICE_TOKEN, voiceCallToken.trim())
                .putString(KEY_DEVICE_LABEL, deviceLabel.trim().ifBlank { "Galaxy A55" })
                .putLong(KEY_CONFIG_REVISION, nextRevision)
            if (store.getString(KEY_PENDING_FCM_TOKEN, "").orEmpty().isNotBlank()) {
                editor.putLong(KEY_PENDING_CONFIG_REVISION, nextRevision)
            }
            editor.commit()
        }
        if (!ok) error("寫入加密設定失敗，請重試")
    }

    fun savePendingFcmToken(fcmToken: String) {
        val trimmed = fcmToken.trim()
        if (trimmed.isEmpty()) return
        synchronized(pendingTokenLock) {
            val store = prefs ?: return
            val currentRevision = store.getLong(KEY_CONFIG_REVISION, 0L)
            store.edit()
                .putString(KEY_PENDING_FCM_TOKEN, trimmed)
                .putLong(KEY_PENDING_CONFIG_REVISION, currentRevision)
                .commit()
        }
    }

    fun saveRegistrationResult(fcmToken: String, configRevision: Long, registeredAtIso: String) {
        val store = prefs ?: return
        synchronized(pendingTokenLock) {
            val currentConfigRevision = store.getLong(KEY_CONFIG_REVISION, 0L)
            val editor = store.edit()
            // 僅在伺服器與家庭設定版本未變動時更新註冊紀錄，避免較慢的舊請求覆蓋新設定狀態。
            if (currentConfigRevision == configRevision) {
                editor
                    .putString(KEY_LAST_FCM_TOKEN, fcmToken)
                    .putString(KEY_LAST_REGISTERED_AT, registeredAtIso)
                    .putLong(KEY_LAST_REGISTERED_CONFIG_REVISION, configRevision)
            }
            // 以同一把鎖同時比對 token 與 configRevision 並使用 commit()，防止相同 token 跨設定切換時誤刪新設定的待重試紀錄。
            if (
                store.getString(KEY_PENDING_FCM_TOKEN, "").orEmpty() == fcmToken &&
                store.getLong(KEY_PENDING_CONFIG_REVISION, -1L) == configRevision
            ) {
                editor
                    .remove(KEY_PENDING_FCM_TOKEN)
                    .remove(KEY_PENDING_CONFIG_REVISION)
            }
            editor.commit()
        }
    }

    private fun createEncryptedPrefs(appContext: Context): SharedPreferences? =
        runCatching {
            val masterKey = MasterKey.Builder(appContext)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            EncryptedSharedPreferences.create(
                appContext,
                PREFS_NAME,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            )
        }.getOrNull()

    companion object {
        private val pendingTokenLock = Any()
        private const val PREFS_NAME = "bloom_voice_secure_prefs"
        private const val KEY_SERVER_URL = "server_base_url"
        private const val KEY_HOUSEHOLD_ID = "household_id"
        private const val KEY_VOICE_TOKEN = "voice_call_token"
        private const val KEY_DEVICE_LABEL = "device_label"
        private const val KEY_LAST_REGISTERED_AT = "last_registered_at"
        private const val KEY_LAST_FCM_TOKEN = "last_fcm_token"
        private const val KEY_PENDING_FCM_TOKEN = "pending_fcm_token"
        private const val KEY_CONFIG_REVISION = "config_revision"
        private const val KEY_LAST_REGISTERED_CONFIG_REVISION = "last_registered_config_revision"
        private const val KEY_PENDING_CONFIG_REVISION = "pending_config_revision"
    }
}
