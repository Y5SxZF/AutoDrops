package com.autodrops.android.ui.screens

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.BatteryChargingFull
import androidx.compose.material.icons.filled.OpenInBrowser
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.TrackChanges
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.autodrops.android.domain.DropLogic
import com.autodrops.android.model.AppSnapshot
import com.autodrops.android.model.DropCampaign
import com.autodrops.android.model.MinerPhase
import com.autodrops.android.ui.PillBadge
import com.autodrops.android.ui.theme.AmberBorder
import com.autodrops.android.ui.theme.AmberBright
import com.autodrops.android.ui.theme.AmberSoft
import com.autodrops.android.ui.theme.BgCard
import com.autodrops.android.ui.theme.BgSurface
import com.autodrops.android.ui.theme.BorderSubtle
import com.autodrops.android.ui.theme.DangerBorder
import com.autodrops.android.ui.theme.DangerBright
import com.autodrops.android.ui.theme.DangerSoft
import com.autodrops.android.ui.theme.Emerald
import com.autodrops.android.ui.theme.EmeraldBorder
import com.autodrops.android.ui.theme.EmeraldBright
import com.autodrops.android.ui.theme.EmeraldSoft
import com.autodrops.android.ui.theme.InfoBlue
import com.autodrops.android.ui.theme.InfoSoft
import com.autodrops.android.ui.theme.TextPrimary
import com.autodrops.android.ui.theme.TextSecondary
import com.autodrops.android.ui.theme.TwitchBorder
import com.autodrops.android.ui.theme.TwitchBright
import com.autodrops.android.ui.theme.TwitchPurple
import com.autodrops.android.ui.theme.TwitchSoft

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun DashboardScreen(
    snap: AppSnapshot,
    onStart: () -> Unit,
    onStop: () -> Unit,
    onLogin: () -> Unit,
    onSync: () -> Unit,
    onPrioritizeTarkov: () -> Unit,
    onSelectCampaign: (DropCampaign) -> Unit,
    onOpenUrl: (String) -> Unit,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val pm = remember(context) { context.getSystemService(Context.POWER_SERVICE) as? PowerManager }
    var ignoringBattery by remember(context, pm) {
        mutableStateOf(pm?.isIgnoringBatteryOptimizations(context.packageName) ?: true)
    }
    DisposableEffect(lifecycleOwner, context, pm) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                ignoringBattery = pm?.isIgnoringBatteryOptimizations(context.packageName) ?: true
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    val miner = snap.miner
    val activeCamp = snap.campaigns.firstOrNull { it.id == miner.currentCampaignId }
    val activeDrop = activeCamp?.drops?.firstOrNull { it.id == miner.currentDropId }
    val tarkovAll = snap.campaigns.filter { DropLogic.isTarkovGame(it.game.name) }
    val tarkovActive = tarkovAll.filter { it.status == "ACTIVE" }
    val tarkovLinked = tarkovAll.any { it.isAccountConnected }
    val tarkovFreeCount = tarkovActive.sumOf { c -> c.drops.count { it.isWatchable } }
    val tarkovSubCount = tarkovActive.sumOf { c -> c.drops.count { it.isSubOnly } }
    val enabledQueue = snap.campaigns.filter { it.status == "ACTIVE" && DropLogic.isCampaignEnabled(it, snap.settings) }
    val claimableCount = snap.campaigns.sumOf { c -> c.drops.count { it.isClaimable } }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // Hero Card
        item {
            Surface(
                shape = RoundedCornerShape(18.dp),
                border = BorderStroke(1.dp, EmeraldBorder),
                color = Color.Transparent,
                modifier = Modifier
                    .fillMaxWidth()
                    .background(
                        Brush.linearGradient(listOf(Color(0xFF0E2921), BgCard, Color(0xFF211638))),
                        RoundedCornerShape(18.dp),
                    ),
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        PillBadge(
                            when {
                                miner.phase == MinerPhase.PROBING -> "자동 탐색 중"
                                miner.running -> "가동 중"
                                else -> "대기 상태"
                            },
                            when {
                                miner.phase == MinerPhase.PROBING -> AmberSoft
                                miner.running -> EmeraldSoft
                                else -> InfoSoft
                            },
                            when {
                                miner.phase == MinerPhase.PROBING -> AmberBorder
                                miner.running -> EmeraldBorder
                                else -> Color(0x5C38BDF8)
                            },
                            when {
                                miner.phase == MinerPhase.PROBING -> AmberBright
                                miner.running -> EmeraldBright
                                else -> InfoBlue
                            },
                        )
                        PillBadge("무영상 · 0B", InfoSoft, Color(0x5C38BDF8), InfoBlue)
                        if (miner.activeChannel != null) {
                            PillBadge("HLS ${miner.hlsStatus ?: "대기"}", TwitchSoft, TwitchBorder, TwitchBright)
                            PillBadge("Beacon ${miner.beaconStatus ?: "대기"}", EmeraldSoft, EmeraldBorder, EmeraldBright)
                        }
                        if (snap.settings.autoClaim) {
                            PillBadge("자동 수령 ON", EmeraldSoft, EmeraldBorder, EmeraldBright)
                        }
                    }

                    Text(
                        text = if (miner.phase == MinerPhase.WATCHING && miner.activeChannel != null) {
                            "${miner.activeChannel.displayName} 적립 중 · ${miner.activeChannel.gameName}"
                        } else if (miner.running) {
                            miner.statusText
                        } else {
                            "영상 재생 없이 가볍게 드롭스를 자동 적립하세요"
                        },
                        fontSize = 17.sp,
                        fontWeight = FontWeight.ExtraBold,
                        color = TextPrimary,
                    )

                    Text(
                        text = if (miner.activeChannel != null) {
                            "${miner.activeChannel.title} · 시청자 ${"%,d".format(miner.activeChannel.viewersCount)}명"
                        } else {
                            "160p30 멀티청크 HLS HEAD + GQL sendSpadeEvents/Beacon · 오버레이 권한 불필요"
                        },
                        fontSize = 12.sp,
                        color = TextSecondary,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )

                    if (activeDrop != null && activeDrop.requiredMinutesWatched > 0) {
                        val pct = (activeDrop.currentMinutesWatched.toFloat() / activeDrop.requiredMinutesWatched).coerceIn(0f, 1f)
                        val eta = (activeDrop.requiredMinutesWatched - activeDrop.currentMinutesWatched).coerceAtLeast(0)
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = Color(0xA60B0E14),
                            border = BorderStroke(1.dp, BorderSubtle),
                        ) {
                            Column(modifier = Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                    Text(
                                        "${activeCamp.game.displayName} — ${activeDrop.name}",
                                        fontWeight = FontWeight.Bold,
                                        fontSize = 13.sp,
                                        color = TextPrimary,
                                        modifier = Modifier.weight(1f),
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text("${(pct * 100).toInt()}%", fontWeight = FontWeight.ExtraBold, color = EmeraldBright, fontSize = 13.sp)
                                }
                                LinearProgressIndicator(
                                    progress = { pct },
                                    modifier = Modifier.fillMaxWidth().height(8.dp).clip(RoundedCornerShape(999.dp)),
                                    color = EmeraldBright,
                                    trackColor = Color(0x2994A3B8),
                                )
                                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                    Text("${activeDrop.currentMinutesWatched}/${activeDrop.requiredMinutesWatched}분", fontSize = 11.sp, color = TextSecondary)
                                    Text(if (eta > 0) "약 ${eta}분 남음" else "수령 대기 중", fontSize = 11.sp, color = TextSecondary)
                                }
                            }
                        }
                    }

                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        when {
                            !snap.isLoggedIn -> Button(
                                modifier = Modifier.weight(1f),
                                colors = ButtonDefaults.buttonColors(containerColor = TwitchPurple, contentColor = Color.White),
                                onClick = onLogin,
                            ) {
                                Text("Twitch 기기 로그인", fontWeight = FontWeight.Bold)
                            }
                            miner.running -> Button(
                                modifier = Modifier.weight(1f),
                                colors = ButtonDefaults.buttonColors(containerColor = DangerSoft, contentColor = DangerBright),
                                border = BorderStroke(1.dp, DangerBorder),
                                onClick = onStop,
                            ) {
                                Icon(Icons.Default.Stop, contentDescription = null, modifier = Modifier.size(18.dp))
                                Spacer(Modifier.width(4.dp))
                                Text("자동 드롭스 중지", fontWeight = FontWeight.Bold)
                            }
                            else -> Button(
                                modifier = Modifier.weight(1f),
                                colors = ButtonDefaults.buttonColors(containerColor = Emerald, contentColor = Color(0xFF032218)),
                                onClick = onStart,
                            ) {
                                Icon(Icons.Default.PlayArrow, contentDescription = null, modifier = Modifier.size(18.dp))
                                Spacer(Modifier.width(4.dp))
                                Text("자동 드롭스 시작", fontWeight = FontWeight.ExtraBold)
                            }
                        }
                        if (miner.activeChannel != null) {
                            OutlinedButton(onClick = { onOpenUrl("https://www.twitch.tv/${miner.activeChannel.login}") }) {
                                Icon(Icons.Default.OpenInBrowser, contentDescription = "브라우저 열기", modifier = Modifier.size(18.dp))
                            }
                        }
                    }
                }
            }
        }

        // Battery optimization helper banner
        if (!ignoringBattery) {
            item {
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = AmberSoft,
                    border = BorderStroke(1.dp, AmberBorder),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(12.dp),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(Icons.Default.BatteryChargingFull, contentDescription = null, tint = AmberBright)
                        Column(modifier = Modifier.weight(1f)) {
                            Text("백그라운드 절전 제외 권장", fontWeight = FontWeight.Bold, fontSize = 13.sp, color = AmberBright)
                            Text("화면 꺼짐 중 끊김 없이 적립하려면 배터리 최적화를 제외하세요.", fontSize = 11.sp, color = TextSecondary)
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
                            Text("설정", fontSize = 12.sp, color = AmberBright)
                        }
                    }
                }
            }
        }

        // Escape from Tarkov Banner
        item {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = BgSurface,
                border = BorderStroke(1.dp, AmberBorder),
            ) {
                Column(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Icon(Icons.Default.TrackChanges, contentDescription = null, tint = AmberBright, modifier = Modifier.size(18.dp))
                        Text("Escape from Tarkov 상태", fontWeight = FontWeight.ExtraBold, fontSize = 15.sp, color = AmberBright)
                        PillBadge("진행 ${tarkovActive.size}", AmberSoft, AmberBorder, AmberBright)
                    }
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        if (snap.isLoggedIn) {
                            if (tarkovLinked) {
                                PillBadge("BSG 계정 연동됨", EmeraldSoft, EmeraldBorder, EmeraldBright)
                            } else {
                                PillBadge("BSG 연동 확인 필요", DangerSoft, DangerBorder, DangerBright)
                            }
                        } else {
                            PillBadge("실시간 공개 미리보기", InfoSoft, Color(0x5C38BDF8), InfoBlue)
                        }
                        PillBadge("무료 시청 ${tarkovFreeCount}개", EmeraldSoft, EmeraldBorder, EmeraldBright)
                        if (tarkovSubCount > 0) {
                            PillBadge("구독 전용 ${tarkovSubCount}개 제외", TwitchSoft, TwitchBorder, TwitchBright)
                        }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = { onOpenUrl("https://www.escapefromtarkov.com/profile") }) {
                            Text("BSG 프로필 연동", fontSize = 12.sp, color = TextPrimary)
                        }
                        Button(
                            colors = ButtonDefaults.buttonColors(containerColor = AmberSoft, contentColor = AmberBright),
                            border = BorderStroke(1.dp, AmberBorder),
                            onClick = onPrioritizeTarkov,
                        ) {
                            Text("타르코프만 우선", fontSize = 12.sp, fontWeight = FontWeight.Bold)
                        }
                    }
                }
            }
        }

        // Stats grid
        item {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                StatCard("활성 큐", "${enabledQueue.size}개", Modifier.weight(1f))
                StatCard("수령 대기", "${claimableCount}개", Modifier.weight(1f), if (claimableCount > 0) EmeraldBright else TextPrimary)
                StatCard("획득 기록", "${snap.claimHistory.size}개", Modifier.weight(1f))
                StatCard("타르코프 방송", "${snap.tarkovLiveChannels.size}개", Modifier.weight(1f), AmberBright)
            }
        }

        // Priority Queue
        item {
            Surface(shape = RoundedCornerShape(16.dp), color = BgSurface, border = BorderStroke(1.dp, BorderSubtle)) {
                Column(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("우선순위 파밍 큐 (${enabledQueue.size}개)", fontWeight = FontWeight.Bold, fontSize = 14.sp, color = TextPrimary)
                    if (enabledQueue.isEmpty()) {
                        Text("활성화된 캠페인이 없습니다. 캠페인 탭에서 선택하세요.", fontSize = 12.sp, color = TextSecondary)
                    } else {
                        enabledQueue.take(5).forEachIndexed { idx, camp ->
                            val free = camp.drops.filter { it.isWatchable }
                            val done = free.count { it.isClaimed }
                            Surface(
                                shape = RoundedCornerShape(10.dp),
                                color = BgCard,
                                border = BorderStroke(1.dp, BorderSubtle),
                                onClick = { onSelectCampaign(camp) },
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth().padding(10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    PillBadge("#${idx + 1}", Color(0x14FFFFFF), BorderSubtle, TextSecondary)
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text("${camp.game.displayName} — ${camp.name}", fontSize = 12.sp, fontWeight = FontWeight.Bold, color = TextPrimary, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        Text("무료 보상 $done/${free.size} 완료", fontSize = 11.sp, color = TextSecondary)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // Live Tarkov streams
        item {
            Surface(shape = RoundedCornerShape(16.dp), color = BgSurface, border = BorderStroke(1.dp, BorderSubtle)) {
                Column(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("실시간 타르코프 Drops 방송", fontWeight = FontWeight.Bold, fontSize = 14.sp, color = TextPrimary)
                    if (snap.tarkovLiveChannels.isEmpty()) {
                        Text("불러오는 중입니다...", fontSize = 12.sp, color = TextSecondary)
                    } else {
                        snap.tarkovLiveChannels.take(5).forEach { ch ->
                            Surface(
                                shape = RoundedCornerShape(10.dp),
                                color = BgCard,
                                border = BorderStroke(1.dp, BorderSubtle),
                                onClick = { onOpenUrl("https://www.twitch.tv/${ch.login}") },
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth().padding(10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(ch.displayName, fontWeight = FontWeight.Bold, fontSize = 13.sp, color = TextPrimary)
                                        Text(ch.title, fontSize = 11.sp, color = TextSecondary, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    }
                                    Spacer(Modifier.width(8.dp))
                                    Text("${"%,d".format(ch.viewersCount)}명", fontSize = 12.sp, fontWeight = FontWeight.Bold, color = AmberBright)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun StatCard(label: String, value: String, modifier: Modifier = Modifier, valueColor: Color = TextPrimary) {
    Surface(modifier = modifier, shape = RoundedCornerShape(12.dp), color = BgSurface, border = BorderStroke(1.dp, BorderSubtle)) {
        Column(modifier = Modifier.padding(10.dp)) {
            Text(label, fontSize = 11.sp, color = TextSecondary, maxLines = 1)
            Text(value, fontSize = 16.sp, fontWeight = FontWeight.ExtraBold, color = valueColor, maxLines = 1)
        }
    }
}
