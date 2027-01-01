package com.autodrops.android.ui.screens

import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.autodrops.android.model.AppSettings
import com.autodrops.android.model.AppSnapshot
import com.autodrops.android.ui.copyToClipboard
import com.autodrops.android.ui.theme.AmberBright
import com.autodrops.android.ui.theme.BgSurface
import com.autodrops.android.ui.theme.BorderSubtle
import com.autodrops.android.ui.theme.DangerBorder
import com.autodrops.android.ui.theme.DangerBright
import com.autodrops.android.ui.theme.DangerSoft
import com.autodrops.android.ui.theme.Emerald
import com.autodrops.android.ui.theme.EmeraldBright
import com.autodrops.android.ui.theme.TextPrimary
import com.autodrops.android.ui.theme.TextSecondary
import com.autodrops.android.ui.theme.TwitchPurple
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private val LOCAL_TIME_FMT: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm:ss")

private fun formatLocalLogTime(iso: String): String =
    runCatching {
        Instant.parse(iso).atZone(ZoneId.systemDefault()).format(LOCAL_TIME_FMT)
    }.getOrElse {
        iso.drop(11).take(8)
    }

@Composable
fun SettingsScreen(
    snap: AppSnapshot,
    onUpdateSettings: ((AppSettings) -> AppSettings) -> Unit,
    onLogout: () -> Unit,
    onLogin: () -> Unit,
    onClearLogs: () -> Unit,
) {
    val context = LocalContext.current
    val st = snap.settings
    var prefText by remember(st.preferredChannels) { mutableStateOf(st.preferredChannels.joinToString(", ")) }
    var blkText by remember(st.blockedChannels) { mutableStateOf(st.blockedChannels.joinToString(", ")) }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            Surface(shape = RoundedCornerShape(16.dp), color = BgSurface, border = BorderStroke(1.dp, BorderSubtle)) {
                Column(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("엔진 설정", fontWeight = FontWeight.ExtraBold, fontSize = 15.sp, color = TextPrimary)
                    ToggleRow("자동 수령 (Auto-Claim)", "달성 즉시 자동으로 보상을 받습니다.", st.autoClaim) { v ->
                        onUpdateSettings { it.copy(autoClaim = v) }
                    }
                    ToggleRow("타르코프 자동 우선 활성화", "새 타르코프 캠페인이 열리면 자동 파밍합니다.", st.tarkovWatchlistAutoStart) { v ->
                        onUpdateSettings { it.copy(tarkovWatchlistAutoStart = v) }
                    }
                    ToggleRow("부팅 시 자동 시작", "Android 재부팅 후 백그라운드 적립을 재개합니다.", st.autoStartOnBoot) { v ->
                        onUpdateSettings { it.copy(autoStartOnBoot = v) }
                    }
                    ToggleRow("구독 전용 보상 숨기기", "유료 구독 전용 보상을 목록에서 숨깁니다.", st.hideSubOnlyDrops) { v ->
                        onUpdateSettings { it.copy(hideSubOnlyDrops = v) }
                    }
                    Text("동기화 주기", fontWeight = FontWeight.SemiBold, fontSize = 13.sp, color = TextPrimary)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        listOf(30, 60, 120).forEach { sec ->
                            FilterChip(
                                selected = st.syncIntervalSec == sec,
                                onClick = { onUpdateSettings { it.copy(syncIntervalSec = sec) } },
                                label = { Text("${sec}초", fontSize = 12.sp) },
                            )
                        }
                    }
                    OutlinedButton(onClick = {
                        runCatching {
                            val intent = Intent(
                                Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                                Uri.parse("package:${context.packageName}"),
                            )
                            context.startActivity(intent)
                        }
                    }) {
                        Text("배터리 최적화 제외 설정 열기", fontSize = 12.sp, color = AmberBright)
                    }
                }
            }
        }

        item {
            Surface(shape = RoundedCornerShape(16.dp), color = BgSurface, border = BorderStroke(1.dp, BorderSubtle)) {
                Column(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("스트리머 필터", fontWeight = FontWeight.ExtraBold, fontSize = 15.sp, color = TextPrimary)
                    OutlinedTextField(
                        modifier = Modifier.fillMaxWidth(),
                        value = prefText,
                        onValueChange = { prefText = it },
                        label = { Text("선호 스트리머 (쉼표 구분)") },
                        singleLine = true,
                    )
                    OutlinedTextField(
                        modifier = Modifier.fillMaxWidth(),
                        value = blkText,
                        onValueChange = { blkText = it },
                        label = { Text("차단 스트리머 (쉼표 구분)") },
                        singleLine = true,
                    )
                    Button(
                        colors = ButtonDefaults.buttonColors(containerColor = Emerald, contentColor = Color(0xFF032218)),
                        onClick = {
                            val prefs = prefText.split(",").map { it.trim().lowercase() }.filter { it.isNotEmpty() }.distinct()
                            val blks = blkText.split(",").map { it.trim().lowercase() }.filter { it.isNotEmpty() }.distinct()
                            onUpdateSettings { it.copy(preferredChannels = prefs, blockedChannels = blks) }
                            Toast.makeText(context, "필터가 저장되었습니다.", Toast.LENGTH_SHORT).show()
                        },
                    ) {
                        Text("필터 저장", fontWeight = FontWeight.ExtraBold)
                    }
                }
            }
        }

        item {
            Surface(shape = RoundedCornerShape(16.dp), color = BgSurface, border = BorderStroke(1.dp, BorderSubtle)) {
                Column(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Twitch 계정", fontWeight = FontWeight.ExtraBold, fontSize = 15.sp, color = TextPrimary)
                    if (snap.isLoggedIn) {
                        Text("연결된 계정: @${snap.user?.login ?: "connected"}", fontSize = 13.sp, color = EmeraldBright)
                        Button(
                            colors = ButtonDefaults.buttonColors(containerColor = DangerSoft, contentColor = DangerBright),
                            border = BorderStroke(1.dp, DangerBorder),
                            onClick = onLogout,
                        ) {
                            Text("로그아웃")
                        }
                    } else {
                        Button(
                            colors = ButtonDefaults.buttonColors(containerColor = TwitchPurple, contentColor = Color.White),
                            onClick = onLogin,
                        ) {
                            Text("Twitch 기기 로그인", fontWeight = FontWeight.Bold)
                        }
                    }
                }
            }
        }

        item {
            Surface(shape = RoundedCornerShape(16.dp), color = BgSurface, border = BorderStroke(1.dp, BorderSubtle)) {
                Column(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                        Text("실시간 활동 로그 (${snap.logs.size})", fontWeight = FontWeight.ExtraBold, fontSize = 14.sp, color = TextPrimary)
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            OutlinedButton(onClick = {
                                val text = snap.logs.joinToString("\n") { "[${it.timestamp.take(19)}] [${it.level.uppercase()}] ${it.message}" }
                                copyToClipboard(context, "AutoDrops 로그", text)
                                Toast.makeText(context, "로그가 복사되었습니다.", Toast.LENGTH_SHORT).show()
                            }) {
                                Text("복사", fontSize = 11.sp)
                            }
                            OutlinedButton(onClick = onClearLogs) {
                                Text("비우기", fontSize = 11.sp)
                            }
                        }
                    }
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(Color(0xFF080B10), RoundedCornerShape(10.dp))
                            .padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        if (snap.logs.isEmpty()) {
                            Text("로그가 없습니다.", fontSize = 11.sp, color = TextSecondary)
                        } else {
                            snap.logs.take(60).forEach { log ->
                                val col = when (log.level) {
                                    "success" -> EmeraldBright
                                    "warn" -> AmberBright
                                    "error" -> DangerBright
                                    else -> Color(0xFFCBD5E1)
                                }
                                Text(
                                    text = "${formatLocalLogTime(log.timestamp)}  ${log.message}",
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 11.sp,
                                    color = col,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ToggleRow(title: String, desc: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(modifier = Modifier.weight(1f).padding(end = 8.dp)) {
            Text(title, fontWeight = FontWeight.SemiBold, fontSize = 13.sp, color = TextPrimary)
            Text(desc, fontSize = 11.sp, color = TextSecondary)
        }
        Switch(checked = checked, onCheckedChange = onChange)
    }
}
