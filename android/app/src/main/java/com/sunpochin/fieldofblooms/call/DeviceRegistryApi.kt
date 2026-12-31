// 檔案用途：封裝向小花田 Worker 註冊／註銷推播裝置（/call/devices）與拒接同步（/call/decline）的 HTTPS API 呼叫。
// 所在層：android/app；統一使用 Authorization: Bearer 傳遞密碼，避免出現在網址列與代理日誌。
// 主要關聯：src/routes/voiceCall.ts、MainActivity.kt、BloomFirebaseMessagingService.kt、IncomingCallService.kt。

package com.sunpochin.fieldofblooms.call

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class DeviceRegistryApi(
    private val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()
) {
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    fun registerDevice(settings: DeviceSettings, fcmToken: String): Result<Unit> = runCatching {
        require(settings.isConfigured) { "尚未填寫伺服器網址或通話密碼" }
        val url = "${settings.serverBaseUrl.trimEnd('/')}/call/devices"
        val body = JSONObject()
            .put("householdId", settings.householdId)
            .put("platform", "android_fcm")
            .put("deviceToken", fcmToken)
            .put("environment", "production")
            .put("deviceLabel", settings.deviceLabel)
            .toString()
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer ${settings.voiceCallToken}")
            .post(body.toRequestBody(jsonMediaType))
            .build()
        client.newCall(request).execute().use { response ->
            if (!response.isSuccessful) {
                error("註冊失敗（HTTP ${response.code}）")
            }
        }
    }

    fun declineCall(settings: DeviceSettings, callId: String): Result<Unit> = runCatching {
        if (!settings.isConfigured || callId.isBlank()) return@runCatching
        val url = "${settings.serverBaseUrl.trimEnd('/')}/call/decline"
        val body = JSONObject()
            .put("householdId", settings.householdId)
            .put("callId", callId)
            .toString()
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer ${settings.voiceCallToken}")
            .post(body.toRequestBody(jsonMediaType))
            .build()
        client.newCall(request).execute().use { response ->
            if (!response.isSuccessful) {
                error("拒接回報失敗（HTTP ${response.code}）")
            }
        }
    }
}
