// 檔案用途：呈現鎖螢幕全螢幕來電與通話畫面，提供高對比超大接聽／掛斷與靜音按鈕。
// 所在層：android/app；長輩直接看到與操作的電話畫面。
// 主要關聯：IncomingCallService.kt、AndroidManifest.xml。

package com.sunpochin.fieldofblooms.call

import android.app.KeyguardManager
import android.content.Context
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

class IncomingCallActivity : ComponentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        configureLockScreenDisplay()

        setContent {
            val uiState by IncomingCallService.uiState.collectAsState()
            LaunchedEffect(uiState.phase) {
                if (uiState.phase == CallPhase.ENDED) {
                    delay(1_200L)
                    finish()
                }
            }

            IncomingCallScreen(
                state = uiState,
                onAnswer = {
                    IncomingCallService.sendAction(this, IncomingCallService.ACTION_ANSWER)
                },
                onDecline = {
                    IncomingCallService.sendAction(this, IncomingCallService.ACTION_DECLINE)
                },
                onHangup = {
                    IncomingCallService.sendAction(this, IncomingCallService.ACTION_HANGUP)
                },
                onToggleMute = {
                    IncomingCallService.sendAction(this, IncomingCallService.ACTION_TOGGLE_MUTE)
                }
            )
        }
    }

    private fun configureLockScreenDisplay() {
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
            val keyguard = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
            keyguard?.requestDismissKeyguard(this, null)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                    WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON or
                    WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD
            )
        }
    }
}

@Composable
private fun IncomingCallScreen(
    state: ActiveCallUiState,
    onAnswer: () -> Unit,
    onDecline: () -> Unit,
    onHangup: () -> Unit,
    onToggleMute: () -> Unit
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Color(0xFF102A1E))
            .padding(horizontal = 28.dp, vertical = 48.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.SpaceBetween
    ) {
        Surface(
            color = Color(0xFF1E5631),
            shape = RoundedCornerShape(999.dp)
        ) {
            Text(
                text = "家人專屬安裝・安心電話（不是詐騙）",
                color = Color(0xFFE9FBE5),
                fontSize = 18.sp,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.padding(horizontal = 20.dp, vertical = 10.dp)
            )
        }

        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Text(text = "🌼", fontSize = 84.sp)
            Spacer(modifier = Modifier.height(16.dp))
            Text(
                text = state.callerName,
                color = Color.White,
                fontSize = 44.sp,
                fontWeight = FontWeight.ExtraBold,
                textAlign = TextAlign.Center
            )
            Spacer(modifier = Modifier.height(14.dp))
            Text(
                text = state.reason.ifBlank { "陪您聊聊天" },
                color = Color(0xFFD5F0DA),
                fontSize = 24.sp,
                textAlign = TextAlign.Center
            )
            Spacer(modifier = Modifier.height(16.dp))
            Text(
                text = state.statusText,
                color = Color(0xFFFFE599),
                fontSize = 20.sp,
                fontWeight = FontWeight.Medium,
                textAlign = TextAlign.Center
            )
        }

        when (state.phase) {
            CallPhase.RINGING -> {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(20.dp)
                ) {
                    Button(
                        onClick = onDecline,
                        colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFC62828)),
                        shape = RoundedCornerShape(24.dp),
                        modifier = Modifier
                            .weight(1f)
                            .height(92.dp)
                    ) {
                        Text("掛斷", fontSize = 28.sp, fontWeight = FontWeight.Bold)
                    }
                    Button(
                        onClick = onAnswer,
                        colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF2E7D32)),
                        shape = RoundedCornerShape(24.dp),
                        modifier = Modifier
                            .weight(1f)
                            .height(92.dp)
                    ) {
                        Text("接聽", fontSize = 28.sp, fontWeight = FontWeight.Bold)
                    }
                }
            }
            CallPhase.IN_CALL -> {
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(16.dp)
                ) {
                    Button(
                        onClick = onToggleMute,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = if (state.isMuted) Color(0xFFEF6C00) else Color(0xFF335C46)
                        ),
                        shape = RoundedCornerShape(22.dp),
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(68.dp)
                    ) {
                        Text(
                            text = if (state.isMuted) "目前靜音（點一下恢復說話）" else "暫時靜音",
                            fontSize = 22.sp,
                            fontWeight = FontWeight.Bold
                        )
                    }
                    Button(
                        onClick = onHangup,
                        colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFC62828)),
                        shape = RoundedCornerShape(24.dp),
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(84.dp)
                    ) {
                        Text("結束通話", fontSize = 28.sp, fontWeight = FontWeight.Bold)
                    }
                }
            }
            CallPhase.IDLE, CallPhase.ENDED -> {
                Spacer(modifier = Modifier.height(84.dp))
            }
        }
    }
}
