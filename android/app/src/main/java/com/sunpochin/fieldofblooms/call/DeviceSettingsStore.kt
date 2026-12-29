// 檔案用途：使用 Android Keystore（EncryptedSharedPreferences）安全儲存伺服器網址、家庭編號與通話密碼。
// 所在層：android/app；憑證保存邊界，嚴禁寫入明文 log 或允許系統雲端備份。
// 主要關聯：MainActivity.kt、BloomFirebaseMessagingService.kt、IncomingCallService.kt。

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
    val lastFcmToken: String = ""
) {
    val isConfigured: Boolean
        get() = serverBaseUrl.isNotBlank() && voiceCallToken.isNotBlank()
}

class DeviceSettingsStore(context: Context) {
    private val prefs: SharedPreferences = createEncryptedPrefs(context.applicationContext)

    fun load(): DeviceSettings = DeviceSettings(
        serverBaseUrl = prefs.getString(KEY_SERVER_URL, "").orEmpty(),
        householdId = prefs.getInt(KEY_HOUSEHOLD_ID, 1).coerceAtLeast(1),
        voiceCallToken = prefs.getString(KEY_VOICE_TOKEN, "").orEmpty(),
        deviceLabel = prefs.getString(KEY_DEVICE_LABEL, "Galaxy A55").orEmpty().ifBlank { "Galaxy A55" },
        lastRegisteredAt = prefs.getString(KEY_LAST_REGISTERED_AT, "").orEmpty(),
        lastFcmToken = prefs.getString(KEY_LAST_FCM_TOKEN, "").orEmpty()
    )

    fun saveConfig(serverBaseUrl: String, householdId: Int, voiceCallToken: String, deviceLabel: String) {
        prefs.edit()
            .putString(KEY_SERVER_URL, serverBaseUrl.trim().trimEnd('/'))
            .putInt(KEY_HOUSEHOLD_ID, householdId.coerceAtLeast(1))
            .putString(KEY_VOICE_TOKEN, voiceCallToken.trim())
            .putString(KEY_DEVICE_LABEL, deviceLabel.trim().ifBlank { "Galaxy A55" })
            .apply()
    }

    fun saveRegistrationResult(fcmToken: String, registeredAtIso: String) {
        prefs.edit()
            .putString(KEY_LAST_FCM_TOKEN, fcmToken)
            .putString(KEY_LAST_REGISTERED_AT, registeredAtIso)
            .apply()
    }

    private fun createEncryptedPrefs(appContext: Context): SharedPreferences =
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
        }.getOrElse {
            // 極少數 OEM Keystore 初始化異常時退回私有模式，避免整支電話 App 啟動崩潰。
            appContext.getSharedPreferences("${PREFS_NAME}_fallback", Context.MODE_PRIVATE)
        }

    companion object {
        private const val PREFS_NAME = "bloom_voice_secure_prefs"
        private const val KEY_SERVER_URL = "server_base_url"
        private const val KEY_HOUSEHOLD_ID = "household_id"
        private const val KEY_VOICE_TOKEN = "voice_call_token"
        private const val KEY_DEVICE_LABEL = "device_label"
        private const val KEY_LAST_REGISTERED_AT = "last_registered_at"
        private const val KEY_LAST_FCM_TOKEN = "last_fcm_token"
    }
}
