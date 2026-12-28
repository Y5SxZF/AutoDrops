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
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowDownward
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.autodrops.android.domain.DropLogic
import com.autodrops.android.model.AppSnapshot
import com.autodrops.android.model.DropCampaign
import com.autodrops.android.ui.PillBadge
import com.autodrops.android.ui.theme.AmberBorder
import com.autodrops.android.ui.theme.AmberBright
import com.autodrops.android.ui.theme.BgSurface
import com.autodrops.android.ui.theme.BorderSubtle
import com.autodrops.android.ui.theme.DangerBorder
import com.autodrops.android.ui.theme.DangerBright
import com.autodrops.android.ui.theme.DangerSoft
import com.autodrops.android.ui.theme.EmeraldBorder
import com.autodrops.android.ui.theme.EmeraldBright
import com.autodrops.android.ui.theme.EmeraldSoft
import com.autodrops.android.ui.theme.InfoBlue
import com.autodrops.android.ui.theme.InfoSoft
import com.autodrops.android.ui.theme.TextPrimary
import com.autodrops.android.ui.theme.TextSecondary

@Composable
fun CampaignsScreen(
    snap: AppSnapshot,
    onToggleCampaign: (String, Boolean) -> Unit,
    onMovePriority: (String, Int) -> Unit,
    onSelectCampaign: (DropCampaign) -> Unit,
) {
    var query by remember { mutableStateOf("") }
    var filter by remember { mutableStateOf("all") }

    val isFiltered = filter != "all" || query.isNotBlank()
    val filtered = remember(snap.campaigns, query, filter) {
        val q = query.trim().lowercase()
        snap.campaigns.filter { c ->
            when (filter) {
                "tarkov" -> if (!DropLogic.isTarkovGame(c.game.name)) return@filter false
                "free" -> if (c.drops.none { it.isWatchable }) return@filter false
                "active" -> if (c.status != "ACTIVE") return@filter false
            }
            if (q.isNotEmpty()) {
                val hay = "${c.game.name} ${c.game.displayName} ${c.name}".lowercase()
                if (q !in hay) return@filter false
            }
            true
        }
    }

    Column(modifier = Modifier.fillMaxSize().padding(horizontal = 14.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(
            modifier = Modifier.fillMaxWidth(),
            value = query,
            onValueChange = { query = it },
            placeholder = { Text("게임명 또는 캠페인 검색 (Tarkov, Rust 등)") },
            singleLine = true,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            listOf("all" to "전체", "tarkov" to "타르코프", "free" to "무료 시청", "active" to "진행 중").forEach { (id, label) ->
                FilterChip(
                    selected = filter == id,
                    onClick = { filter = id },
                    label = { Text(label, fontSize = 12.sp) },
                )
            }
        }

        if (filtered.isEmpty()) {
            Surface(shape = RoundedCornerShape(12.dp), color = BgSurface, border = BorderStroke(1.dp, BorderSubtle), modifier = Modifier.fillMaxWidth()) {
                Text("조건에 일치하는 캠페인이 없습니다.", modifier = Modifier.padding(24.dp), color = TextSecondary)
            }
        } else {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(bottom = 16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                itemsIndexed(filtered, key = { _, c -> c.id }) { idx, camp ->
                    val isTarkov = DropLogic.isTarkovGame(camp.game.name)
                    val enabled = DropLogic.isCampaignEnabled(camp, snap.settings)
                    val free = camp.drops.filter { it.isWatchable }
                    val done = free.count { it.isClaimed }
                    val totalMin = free.sumOf { it.requiredMinutesWatched }
                    val curMin = free.sumOf { minOf(it.currentMinutesWatched, it.requiredMinutesWatched) }
                    val pct = if (totalMin > 0) (curMin.toFloat() / totalMin).coerceIn(0f, 1f) else 0f

                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = BgSurface,
                        border = BorderStroke(1.dp, if (isTarkov) AmberBorder else BorderSubtle),
                    ) {
                        Column(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        "${camp.game.displayName}${if (isTarkov) " ★" else ""}",
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.Bold,
                                        color = if (isTarkov) AmberBright else EmeraldBright,
                                    )
                                    Text(camp.name, fontSize = 15.sp, fontWeight = FontWeight.Bold, color = TextPrimary, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                    PillBadge(
                                        if (camp.status == "ACTIVE") "진행 중" else camp.status,
                                        if (camp.status == "ACTIVE") EmeraldSoft else InfoSoft,
                                        if (camp.status == "ACTIVE") EmeraldBorder else Color(0x5C38BDF8),
                                        if (camp.status == "ACTIVE") EmeraldBright else InfoBlue,
                                    )
                                    if (snap.isLoggedIn && (camp.isAccountConnected || !camp.isPublicPreview)) {
                                        PillBadge(
                                            if (camp.isAccountConnected) "연동" else "미연동",
                                            if (camp.isAccountConnected) EmeraldSoft else DangerSoft,
                                            if (camp.isAccountConnected) EmeraldBorder else DangerBorder,
                                            if (camp.isAccountConnected) EmeraldBright else DangerBright,
                                        )
                                    }
                                }
                            }

                            Text("무료 시청 보상 $done/${free.size} 완료${if (totalMin > 0) " · ${(pct * 100).toInt()}%" else ""}", fontSize = 11.sp, color = TextSecondary)
                            LinearProgressIndicator(
                                progress = { pct },
                                modifier = Modifier.fillMaxWidth().height(7.dp).clip(RoundedCornerShape(999.dp)),
                                color = if (isTarkov) AmberBright else EmeraldBright,
                                trackColor = Color(0x2994A3B8),
                            )

                            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    Switch(checked = enabled, onCheckedChange = { onToggleCampaign(camp.id, it) })
                                    Text("자동 파밍", fontSize = 12.sp, color = TextPrimary)
                                }
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    IconButton(enabled = !isFiltered && idx > 0, onClick = { onMovePriority(camp.id, -1) }) {
                                        Icon(Icons.Default.ArrowUpward, contentDescription = "위로", tint = TextPrimary)
                                    }
                                    IconButton(enabled = !isFiltered && idx < filtered.lastIndex, onClick = { onMovePriority(camp.id, 1) }) {
                                        Icon(Icons.Default.ArrowDownward, contentDescription = "아래로", tint = TextPrimary)
                                    }
                                    OutlinedButton(onClick = { onSelectCampaign(camp) }) {
                                        Text("상세", fontSize = 12.sp, color = TextPrimary)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
