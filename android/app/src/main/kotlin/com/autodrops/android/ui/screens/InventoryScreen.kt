package com.autodrops.android.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.TabRow
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.autodrops.android.model.AppSnapshot
import com.autodrops.android.ui.PillBadge
import com.autodrops.android.ui.theme.BgCard
import com.autodrops.android.ui.theme.BgSurface
import com.autodrops.android.ui.theme.BorderSubtle
import com.autodrops.android.ui.theme.Emerald
import com.autodrops.android.ui.theme.EmeraldBorder
import com.autodrops.android.ui.theme.EmeraldBright
import com.autodrops.android.ui.theme.EmeraldSoft
import com.autodrops.android.ui.theme.TextPrimary
import com.autodrops.android.ui.theme.TextSecondary
import com.autodrops.android.ui.theme.TwitchBorder
import com.autodrops.android.ui.theme.TwitchBright
import com.autodrops.android.ui.theme.TwitchSoft

@Composable
fun InventoryScreen(
    snap: AppSnapshot,
    onClaimDrop: (String) -> Unit,
) {
    var tab by remember { mutableIntStateOf(0) }
    val pending = remember(snap.campaigns, snap.settings.hideSubOnlyDrops) {
        snap.campaigns.flatMap { camp ->
            camp.drops.filter { d ->
                !d.isClaimed &&
                    !(snap.settings.hideSubOnlyDrops && d.isSubOnly) &&
                    (d.isClaimable || (camp.status == "ACTIVE" && (d.isWatchable || d.currentMinutesWatched > 0)))
            }.map { camp to it }
        }
    }
    val claimable = pending.filter { it.second.isClaimable }
    val watching = pending.filterNot { it.second.isClaimable }

    Column(modifier = Modifier.fillMaxSize()) {
        TabRow(selectedTabIndex = tab, containerColor = BgSurface, contentColor = EmeraldBright) {
            Tab(selected = tab == 0, onClick = { tab = 0 }, text = { Text("진행/수령 (${pending.size})") })
            Tab(selected = tab == 1, onClick = { tab = 1 }, text = { Text("수령 기록 (${snap.claimHistory.size})") })
        }

        if (tab == 0) {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (claimable.isNotEmpty()) {
                    item {
                        Text("지금 수령 가능 (${claimable.size}개)", fontWeight = FontWeight.ExtraBold, color = EmeraldBright, fontSize = 14.sp)
                    }
                    items(claimable, key = { "${it.first.id}:${it.second.id}" }) { (camp, drop) ->
                        Surface(shape = RoundedCornerShape(12.dp), color = EmeraldSoft, border = BorderStroke(1.dp, EmeraldBorder)) {
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(camp.game.displayName, fontSize = 11.sp, color = EmeraldBright, fontWeight = FontWeight.Bold)
                                    Text(drop.name, fontSize = 14.sp, color = TextPrimary, fontWeight = FontWeight.Bold)
                                }
                                if (drop.dropInstanceID != null) {
                                    Button(
                                        colors = ButtonDefaults.buttonColors(containerColor = Emerald, contentColor = Color(0xFF032218)),
                                        onClick = { onClaimDrop(drop.dropInstanceID) },
                                    ) {
                                        Text("받기", fontWeight = FontWeight.ExtraBold)
                                    }
                                }
                            }
                        }
                    }
                }

                item {
                    Text("시청 대기 / 진행 중 (${watching.size}개)", fontWeight = FontWeight.Bold, color = TextPrimary, fontSize = 14.sp)
                }
                if (watching.isEmpty()) {
                    item {
                        Surface(shape = RoundedCornerShape(12.dp), color = BgSurface, border = BorderStroke(1.dp, BorderSubtle), modifier = Modifier.fillMaxWidth()) {
                            Text("현재 진행 중인 무료 시청 드롭스가 없습니다.", modifier = Modifier.padding(20.dp), color = TextSecondary, fontSize = 13.sp)
                        }
                    }
                } else {
                    items(watching, key = { "${it.first.id}:${it.second.id}" }) { (camp, drop) ->
                        val pct = if (drop.requiredMinutesWatched > 0) {
                            (drop.currentMinutesWatched.toFloat() / drop.requiredMinutesWatched).coerceIn(0f, 1f)
                        } else {
                            0f
                        }
                        Surface(shape = RoundedCornerShape(12.dp), color = BgCard, border = BorderStroke(1.dp, if (drop.isSubOnly) TwitchBorder else BorderSubtle)) {
                            Column(modifier = Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                    Text("${camp.game.displayName} — ${drop.name}", fontSize = 13.sp, fontWeight = FontWeight.Bold, color = TextPrimary, modifier = Modifier.weight(1f))
                                    if (drop.isSubOnly) {
                                        PillBadge("구독 전용", TwitchSoft, TwitchBorder, TwitchBright)
                                    } else {
                                        Text("${(pct * 100).toInt()}%", fontSize = 12.sp, fontWeight = FontWeight.Bold, color = EmeraldBright)
                                    }
                                }
                                if (drop.isWatchable) {
                                    LinearProgressIndicator(
                                        progress = { pct },
                                        modifier = Modifier.fillMaxWidth().height(7.dp).clip(RoundedCornerShape(999.dp)),
                                        color = EmeraldBright,
                                        trackColor = Color(0x2994A3B8),
                                    )
                                    Text("${drop.currentMinutesWatched}/${drop.requiredMinutesWatched}분", fontSize = 11.sp, color = TextSecondary)
                                }
                            }
                        }
                    }
                }
            }
        } else {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(14.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (snap.claimHistory.isEmpty()) {
                    item {
                        Surface(shape = RoundedCornerShape(12.dp), color = BgSurface, border = BorderStroke(1.dp, BorderSubtle), modifier = Modifier.fillMaxWidth()) {
                            Text("아직 AutoDrops 수령 기록이 없습니다.", modifier = Modifier.padding(20.dp), color = TextSecondary, fontSize = 13.sp)
                        }
                    }
                } else {
                    items(snap.claimHistory, key = { it.id }) { item ->
                        Surface(shape = RoundedCornerShape(12.dp), color = BgCard, border = BorderStroke(1.dp, BorderSubtle)) {
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(item.gameName, fontSize = 11.sp, color = EmeraldBright, fontWeight = FontWeight.Bold)
                                    Text(item.dropName, fontSize = 13.sp, color = TextPrimary, fontWeight = FontWeight.Bold)
                                    Text(item.claimedAt.take(19).replace('T', ' '), fontSize = 11.sp, color = TextSecondary)
                                }
                                PillBadge(if (item.source == "auto") "자동" else "수동", EmeraldSoft, EmeraldBorder, EmeraldBright)
                            }
                        }
                    }
                }
            }
        }
    }
}
