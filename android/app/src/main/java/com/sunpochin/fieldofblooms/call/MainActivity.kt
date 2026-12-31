// 檔案用途：小花田電話主畫面，提供長輩友善大按鈕、Galaxy A55 權限檢查與家人一次性設定表單。
// 所在層：android/app；App 啟動入口。
// 主要關聯：DeviceSettingsStore.kt、DeviceRegistryApi.kt、IncomingCallService.kt。

package com.sunpochin.fieldofblooms.call

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import android.os.Handler
import android.os.Looper

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            MaterialTheme {
                HomeScreen()
            }
        }
    }
}

// 貼上密碼時去除前後空白與換行，避免從終端機或備忘錄複製多出不可見空白造成 401，且僅於非空白時覆寫欄位。
internal fun normalizePastedToken(raw: String?): String = raw?.trim().orEmpty()

@SuppressLint("BatteryLife")
@Composable
private fun HomeScreen() {
    val context = LocalContext.current
    val clipboardManager = LocalClipboardManager.current
    val store = remember { DeviceSettingsStore(context) }
    var settings by remember { mutableStateOf(store.load()) }
    var serverUrl by remember { mutableStateOf(settings.serverBaseUrl) }
    var householdText by remember { mutableStateOf(settings.householdId.toString()) }
    var tokenText by remember { mutableStateOf(settings.voiceCallToken) }
    var deviceLabel by remember { mutableStateOf(settings.deviceLabel) }
    var showSetup by remember { mutableStateOf(!settings.isConfigured) }
    var showToken by remember { mutableStateOf(false) }
    var isRegistering by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf("") }

    var micGranted by remember {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED
        )
    }
    var notifGranted by remember {
        mutableStateOf(
            Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
                ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
                PackageManager.PERMISSION_GRANTED
        )
    }

    val permLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { result ->
        micGranted = result[Manifest.permission.RECORD_AUDIO] ?: micGranted
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            notifGranted = result[Manifest.permission.POST_NOTIFICATIONS] ?: notifGranted
        }
    }

    LaunchedEffect(Unit) {
        val needed = buildList {
            if (!micGranted) add(Manifest.permission.RECORD_AUDIO)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !notifGranted) {
                add(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
        if (needed.isNotEmpty()) {
            permLauncher.launch(needed.toTypedArray())
        }
        // 啟動時若發現有前次失敗殘留的 pendingFcmToken，自動於序列化佇列中補註冊。
        DeviceRegistrationCoordinator.retryPendingIfNeeded(context) { res ->
            if (res.isSuccess) {
                Handler(Looper.getMainLooper()).post {
                    settings = store.load()
                }
            }
        }
    }

    val powerManager = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
    val batteryUnrestricted = powerManager?.isIgnoringBatteryOptimizations(context.packageName) == true
    val notifManager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
    val fullScreenAllowed = Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE ||
        notifManager?.canUseFullScreenIntent() == true
    val firebaseReady = remember {
        runCatching { FirebaseApp.getApps(context).isNotEmpty() }.getOrDefault(false)
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Color(0xFFF6F9F2))
            .verticalScroll(rememberScrollState())
            .padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp)
    ) {
        Surface(
            color = Color(0xFF1E5631),
            shape = RoundedCornerShape(16.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            Column(modifier = Modifier.padding(18.dp)) {
                Text(
                    text = "🌼 小花田電話",
                    color = Color.White,
                    fontSize = 30.sp,
                    fontWeight = FontWeight.ExtraBold
                )
                Spacer(modifier = Modifier.height(6.dp))
                Text(
                    text = "家人專屬安裝・鎖螢幕也能像真電話一樣響鈴",
                    color = Color(0xFFE0F4DF),
                    fontSize = 15.sp
                )
            }
        }

        Button(
            onClick = { IncomingCallService.startTestRing(context) },
            colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF2E7D32)),
            shape = RoundedCornerShape(18.dp),
            modifier = Modifier
                .fillMaxWidth()
                .height(72.dp)
        ) {
            Text("測試全螢幕響鈴畫面 🔔", fontSize = 22.sp, fontWeight = FontWeight.Bold)
        }

        Button(
            onClick = {
                if (!settings.isConfigured) {
                    showSetup = true
                    message = "請先由家人填妥下方伺服器網址與通話密碼"
                } else {
                    IncomingCallService.startOutgoingCall(context)
                }
            },
            colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF00695C)),
            shape = RoundedCornerShape(18.dp),
            modifier = Modifier
                .fillMaxWidth()
                .height(72.dp)
        ) {
            Text("立刻打給小花田 📞", fontSize = 22.sp, fontWeight = FontWeight.Bold)
        }

        Card(
            colors = CardDefaults.cardColors(containerColor = Color.White),
            shape = RoundedCornerShape(16.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Text("Galaxy A55 待機檢查表", fontSize = 18.sp, fontWeight = FontWeight.Bold)
                Text("• 麥克風權限：${if (micGranted) "✅ 已允許" else "⚠️ 尚未允許"}")
                Text("• 通知權限：${if (notifGranted) "✅ 已允許" else "⚠️ 尚未允許"}")
                Text("• 全螢幕來電顯示：${if (fullScreenAllowed) "✅ 已開啟" else "⚠️ 需開啟"}")
                Text("• 電池不受限制：${if (batteryUnrestricted) "✅ 已設定" else "⚠️ 建議開啟"}")
                Text("• Firebase 推播設定：${if (firebaseReady) "✅ 已載入" else "ℹ️ 尚未放入 google-services.json（仍可先測本地響鈴與主動通話）"}")

                if (!batteryUnrestricted) {
                    OutlinedButton(
                        onClick = {
                            val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                                data = Uri.parse("package:${context.packageName}")
                            }
                            runCatching { context.startActivity(intent) }
                        },
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Text("設為電池不受限制")
                    }
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && !fullScreenAllowed) {
                    OutlinedButton(
                        onClick = {
                            val intent = Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT).apply {
                                data = Uri.parse("package:${context.packageName}")
                            }
                            runCatching { context.startActivity(intent) }
                        },
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Text("開啟全螢幕來電顯示")
                    }
                }
            }
        }

        OutlinedButton(
            onClick = {
                showSetup = !showSetup
                // 收起設定面板時自動重新遮罩密碼，避免下次打開 App 時螢幕意外露出通話密碼。
                if (!showSetup) showToken = false
            },
            modifier = Modifier.fillMaxWidth()
        ) {
            Text(if (showSetup) "收起家人設定" else "開啟家人設定 / 註冊裝置")
        }

        if (showSetup) {
            Card(
                colors = CardDefaults.cardColors(containerColor = Color.White),
                shape = RoundedCornerShape(16.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    Text("家人一次性設定", fontSize = 18.sp, fontWeight = FontWeight.Bold)
                    OutlinedTextField(
                        value = serverUrl,
                        onValueChange = { serverUrl = it },
                        label = { Text("Worker 網址（例：https://xxx.workers.dev）") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    OutlinedTextField(
                        value = householdText,
                        onValueChange = { householdText = it.filter { ch -> ch.isDigit() } },
                        label = { Text("家庭編號（預設 1）") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    OutlinedTextField(
                        value = tokenText,
                        onValueChange = { tokenText = it },
                        label = { Text("通話密碼（VOICE_CALL_TOKEN）") },
                        // 遮罩密碼時 Android 會限制複製與選取手勢，並由鍵盤自動更正干擾；提供顯示切換並關閉自動更正以方便家人貼上與校對。
                        visualTransformation = if (showToken) {
                            VisualTransformation.None
                        } else {
                            PasswordVisualTransformation()
                        },
                        keyboardOptions = KeyboardOptions(
                            keyboardType = if (showToken) KeyboardType.Ascii else KeyboardType.Password,
                            autoCorrectEnabled = false
                        ),
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    // 將三個操作按鈕放在欄位下方，保留完整輸入寬度方便選取 32 碼密碼，也免引入龐大的 material-icons-extended 依賴。
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        TextButton(
                            onClick = { showToken = !showToken },
                            modifier = Modifier.weight(1f)
                        ) {
                            Text(if (showToken) "隱藏密碼" else "顯示密碼")
                        }
                        TextButton(
                            onClick = {
                                val pasted = normalizePastedToken(clipboardManager.getText()?.text)
                                if (pasted.isEmpty()) {
                                    message = "剪貼簿目前沒有文字可貼上"
                                } else {
                                    tokenText = pasted
                                    message = "已貼上通話密碼，請按「儲存並註冊裝置」"
                                }
                            },
                            modifier = Modifier.weight(1f)
                        ) {
                            Text("貼上")
                        }
                        TextButton(
                            enabled = tokenText.isNotEmpty(),
                            onClick = {
                                tokenText = ""
                                message = "已清空通話密碼欄位"
                            },
                            modifier = Modifier.weight(1f)
                        ) {
                            Text("清空")
                        }
                    }
                    OutlinedTextField(
                        value = deviceLabel,
                        onValueChange = { deviceLabel = it },
                        label = { Text("裝置名稱") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    Button(
                        enabled = !isRegistering,
                        onClick = {
                            val hh = householdText.toIntOrNull()?.takeIf { it >= 1 } ?: 1
                            val saveResult = store.saveConfig(serverUrl, hh, tokenText, deviceLabel)
                            if (saveResult.isFailure) {
                                message = saveResult.exceptionOrNull()?.message
                                    ?: "無法安全保存設定，請確認裝置加密儲存狀態"
                                return@Button
                            }
                            val updated = store.load()
                            settings = updated
                            if (!firebaseReady) {
                                message = "已加密儲存設定！（待放入 google-services.json 後即可註冊推播）"
                                return@Button
                            }
                            isRegistering = true
                            message = "正在向伺服器註冊 Galaxy A55…"
                            FirebaseMessaging.getInstance().token
                                .addOnSuccessListener { fcmToken ->
                                    DeviceRegistrationCoordinator.enqueueRegistration(
                                        context = context,
                                        fcmToken = fcmToken
                                    ) { res ->
                                        Handler(Looper.getMainLooper()).post {
                                            isRegistering = false
                                            res.onSuccess {
                                                settings = store.load()
                                                showToken = false
                                                message = "✅ 已完成註冊！現在可以鎖螢幕測試來電。"
                                            }.onFailure { err ->
                                                message = "註冊失敗（已保留待重試）：${err.message ?: "請檢查網址與密碼"}"
                                            }
                                        }
                                    }
                                }
                                .addOnFailureListener {
                                    isRegistering = false
                                    message = "取得 FCM Token 失敗，請確認 google-services.json 與網路"
                                }
                        },
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Text(if (isRegistering) "註冊中…" else "儲存並註冊裝置")
                    }
                    if (settings.lastRegisteredAt.isNotBlank()) {
                        Text(
                            text = "上次註冊時間：${settings.lastRegisteredAt}",
                            fontSize = 13.sp,
                            color = Color(0xFF455A64)
                        )
                    }
                }
            }
        }

        if (message.isNotBlank()) {
            Text(
                text = message,
                fontSize = 15.sp,
                color = Color(0xFF1E5631),
                fontWeight = FontWeight.Medium
            )
        }
    }
}
