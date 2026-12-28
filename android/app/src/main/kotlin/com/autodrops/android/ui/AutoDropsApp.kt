package com.autodrops.android.ui

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.widget.Toast
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.FormatListBulleted
import androidx.compose.material.icons.filled.CardGiftcard
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Dashboard
import androidx.compose.material.icons.filled.OpenInBrowser
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.WaterDrop
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.ContextCompat
import com.autodrops.android.engine.DropsEngine
import com.autodrops.android.model.DeviceAuthState
import com.autodrops.android.model.DropCampaign
import com.autodrops.android.service.DropsForegroundService
import com.autodrops.android.ui.screens.CampaignsScreen
import com.autodrops.android.ui.screens.DashboardScreen
import com.autodrops.android.ui.screens.InventoryScreen
import com.autodrops.android.ui.screens.SettingsScreen
import com.autodrops.android.ui.theme.AmberBorder
import com.autodrops.android.ui.theme.AmberBright
import com.autodrops.android.ui.theme.AmberSoft
import com.autodrops.android.ui.theme.BgCanvas
import com.autodrops.android.ui.theme.BgCard
import com.autodrops.android.ui.theme.BgSidebar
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
import com.autodrops.android.ui.theme.TextMuted
import com.autodrops.android.ui.theme.TextPrimary
import com.autodrops.android.ui.theme.TextSecondary
import com.autodrops.android.ui.theme.TwitchBorder
import com.autodrops.android.ui.theme.TwitchBright
import com.autodrops.android.ui.theme.TwitchPurple
import com.autodrops.android.ui.theme.TwitchSoft
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AutoDropsApp(engine: DropsEngine) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val snap by engine.snapshot.collectAsState()

    var currentTab by rememberSaveable { mutableIntStateOf(0) }
    var loginDialogOpen by rememberSaveable { mutableStateOf(false) }
    var selectedCampaignId by rememberSaveable { mutableStateOf<String?>(null) }

    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner, engine) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                engine.nudgeDeviceAuthPoll()
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    val notifPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) {
        DropsForegroundService.start(context)
    }

    val startServiceSafely = {
        if (!snap.isLoggedIn) {
            loginDialogOpen = true
            engine.startDeviceAuth()
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            DropsForegroundService.start(context)
        }
    }

    val openUrl: (String) -> Unit = { url ->
        openInExternalBrowser(context, url, preferBrowserOnly = false)
    }
    val openActivateUrl: (String) -> Unit = { url ->
        openInExternalBrowser(context, url, preferBrowserOnly = true)
    }

    val selectedCampaign = selectedCampaignId?.let { id -> snap.campaigns.firstOrNull { it.id == id } }

    Scaffold(
        containerColor = BgCanvas,
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(containerColor = BgSidebar),
                title = {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Box(
                            modifier = Modifier
                                .size(32.dp)
                                .clip(RoundedCornerShape(9.dp))
                                .background(Brush.linearGradient(listOf(Emerald, TwitchPurple))),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(Icons.Default.WaterDrop, contentDescription = null, tint = Color.White, modifier = Modifier.size(18.dp))
                        }
                        Column {
                            Text("AutoDrops", fontSize = 16.sp, fontWeight = FontWeight.ExtraBold, color = TextPrimary)
                            Text(
                                text = if (snap.isLoggedIn) "@${snap.user?.login ?: "connected"} · 무영상 0B" else "타르코프 · 트위치 무영상 드롭스",
                                fontSize = 11.sp,
                                color = TextSecondary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                },
                actions = {
                    if (snap.isLoggedIn) {
                        IconButton(
                            enabled = !snap.isSyncing,
                            onClick = { engine.triggerSyncAsync() },
                        ) {
                            Icon(Icons.Default.Refresh, contentDescription = "동기화", tint = TextPrimary)
                        }
                    } else {
                        TextButton(onClick = {
                            loginDialogOpen = true
                            engine.startDeviceAuth()
                        }) {
                            Text("로그인", color = TwitchBright, fontWeight = FontWeight.Bold)
                        }
                    }
                },
            )
        },
        bottomBar = {
            NavigationBar(containerColor = BgSidebar, tonalElevation = 0.dp) {
                val items = listOf(
                    Triple("대시보드", Icons.Default.Dashboard, 0),
                    Triple("캠페인", Icons.AutoMirrored.Filled.FormatListBulleted, 1),
                    Triple("인벤토리", Icons.Default.CardGiftcard, 2),
                    Triple("설정/로그", Icons.Default.Settings, 3),
                )
                items.forEach { (label, icon, idx) ->
                    NavigationBarItem(
                        selected = currentTab == idx,
                        onClick = { currentTab = idx },
                        icon = { Icon(icon, contentDescription = label) },
                        label = { Text(label, fontSize = 11.sp, fontWeight = FontWeight.SemiBold) },
                        colors = NavigationBarItemDefaults.colors(
                            selectedIconColor = EmeraldBright,
                            selectedTextColor = EmeraldBright,
                            indicatorColor = EmeraldSoft,
                            unselectedIconColor = TextSecondary,
                            unselectedTextColor = TextSecondary,
                        ),
                    )
                }
            }
        },
    ) { padding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding),
        ) {
            when (currentTab) {
                0 -> DashboardScreen(
                    snap = snap,
                    onStart = startServiceSafely,
                    onStop = { DropsForegroundService.stop(context) },
                    onLogin = {
                        loginDialogOpen = true
                        engine.startDeviceAuth()
                    },
                    onSync = { engine.triggerSyncAsync() },
                    onPrioritizeTarkov = { engine.prioritizeTarkovOnly() },
                    onSelectCampaign = { selectedCampaignId = it.id },
                    onOpenUrl = openUrl,
                )
                1 -> CampaignsScreen(
                    snap = snap,
                    onToggleCampaign = { id, en -> engine.toggleCampaign(id, en) },
                    onMovePriority = { id, dir -> engine.moveCampaignPriority(id, dir) },
                    onSelectCampaign = { selectedCampaignId = it.id },
                )
                2 -> InventoryScreen(
                    snap = snap,
                    onClaimDrop = { iid -> engine.claimDropManualAsync(iid) },
                )
                3 -> SettingsScreen(
                    snap = snap,
                    onUpdateSettings = { engine.updateSettings(it) },
                    onLogout = {
                        DropsForegroundService.stop(context)
                        engine.logout()
                    },
                    onLogin = {
                        loginDialogOpen = true
                        engine.startDeviceAuth()
                    },
                    onClearLogs = { engine.clearLogs() },
                )
            }
        }
    }

    if (loginDialogOpen) {
        DeviceAuthDialog(
            state = snap.deviceAuth,
            onDismiss = { loginDialogOpen = false },
            onCancel = {
                loginDialogOpen = false
                engine.cancelDeviceAuth()
            },
            onRetry = { engine.startDeviceAuth(forceNew = true) },
            onCopyAndOpen = { code, uri ->
                copyToClipboard(context, "Twitch 코드", code)
                Toast.makeText(context, "코드가 복사되었습니다. 브라우저에 붙여넣어 승인하세요.", Toast.LENGTH_SHORT).show()
                openActivateUrl(uri)
            },
            onCopy = { code ->
                copyToClipboard(context, "Twitch 코드", code)
                Toast.makeText(context, "코드 복사됨: $code", Toast.LENGTH_SHORT).show()
            },
            onSubmitToken = { token, onError ->
                scope.launch {
                    val (ok, err) = engine.loginWithToken(token)
                    if (!ok) onError(err ?: "토큰 로그인 실패")
                }
            },
        )
    }

    if (selectedCampaign != null) {
        CampaignDetailDialog(
            campaign = selectedCampaign,
            hideSubOnly = snap.settings.hideSubOnlyDrops,
            onDismiss = { selectedCampaignId = null },
            onClaimDrop = { iid -> engine.claimDropManualAsync(iid) },
            onOpenUrl = openUrl,
        )
    }
}

@Composable
private fun DeviceAuthDialog(
    state: DeviceAuthState,
    onDismiss: () -> Unit,
    onCancel: () -> Unit,
    onRetry: () -> Unit,
    onCopyAndOpen: (String, String) -> Unit,
    onCopy: (String) -> Unit,
    onSubmitToken: (String, (String) -> Unit) -> Unit,
) {
    var manualToken by remember { mutableStateOf("") }
    var manualErr by remember { mutableStateOf<String?>(null) }
    var showManual by remember { mutableStateOf(false) }
    var nowSec by remember { mutableStateOf(System.currentTimeMillis() / 1000L) }

    LaunchedEffect(state.status, state.expiresAtSec) {
        if (state.status == "success") {
            delay(700)
            onDismiss()
        } else if (state.status == "pending") {
            while (true) {
                nowSec = System.currentTimeMillis() / 1000L
                delay(1000)
            }
        }
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(dismissOnClickOutside = false),
    ) {
        Surface(
            shape = RoundedCornerShape(18.dp),
            color = BgSurface,
            border = BorderStroke(1.dp, BorderSubtle),
        ) {
            Column(
                modifier = Modifier
                    .padding(20.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.Top,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text("TV Device OAuth", fontSize = 11.sp, fontWeight = FontWeight.Bold, color = TwitchBright)
                        Text("Twitch 기기 로그인", fontSize = 18.sp, fontWeight = FontWeight.ExtraBold, color = TextPrimary)
                        Text("비밀번호를 저장하지 않는 공식 기기 인증입니다.", fontSize = 12.sp, color = TextSecondary)
                    }
                    IconButton(onClick = onDismiss) {
                        Icon(Icons.Default.Close, contentDescription = "닫기", tint = TextSecondary)
                    }
                }

                when (state.status) {
                    "pending" -> {
                        val code = state.userCode ?: ""
                        val uri = state.verificationUri ?: "https://www.twitch.tv/activate"
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .background(BgCanvas)
                                .border(1.dp, TwitchBorder, RoundedCornerShape(12.dp))
                                .padding(16.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = code,
                                fontSize = 30.sp,
                                fontWeight = FontWeight.Black,
                                fontFamily = FontFamily.Monospace,
                                letterSpacing = 4.sp,
                                color = Color(0xFFE9D5FF),
                                textAlign = TextAlign.Center,
                            )
                        }
                        Button(
                            modifier = Modifier.fillMaxWidth(),
                            colors = ButtonDefaults.buttonColors(containerColor = TwitchPurple, contentColor = Color.White),
                            onClick = { onCopyAndOpen(code, uri) },
                        ) {
                            Icon(Icons.Default.OpenInBrowser, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("코드 복사 & 활성화 페이지 열기", fontWeight = FontWeight.Bold)
                        }
                        OutlinedButton(
                            modifier = Modifier.fillMaxWidth(),
                            onClick = { onCopy(code) },
                        ) {
                            Icon(Icons.Default.ContentCopy, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("코드만 복사", color = TextPrimary)
                        }
                        Text(
                            text = "$uri\nTwitch 앱이 아닌 웹 브라우저에서 열어 주세요.",
                            modifier = Modifier.fillMaxWidth(),
                            fontSize = 11.sp,
                            color = TextMuted,
                            textAlign = TextAlign.Center,
                        )
                        val rem = ((state.expiresAtSec ?: nowSec) - nowSec).coerceAtLeast(0L)
                        Text(
                            text = if (state.message.isNotBlank()) {
                                "${state.message}\n남은 시간 ${rem / 60}:${"%02d".format(rem % 60)}"
                            } else {
                                "승인 대기 중 · 남은 시간 ${rem / 60}:${"%02d".format(rem % 60)}"
                            },
                            modifier = Modifier.fillMaxWidth(),
                            fontSize = 12.sp,
                            color = TextSecondary,
                            textAlign = TextAlign.Center,
                        )
                        TextButton(
                            modifier = Modifier.align(Alignment.CenterHorizontally),
                            onClick = onCancel,
                        ) {
                            Text("인증 취소", fontSize = 12.sp, color = TextMuted)
                        }
                    }
                    "success" -> {
                        Text("로그인 완료! 잠시 후 창이 닫힙니다.", color = EmeraldBright, fontWeight = FontWeight.Bold)
                    }
                    "expired", "error" -> {
                        Text(state.message.ifBlank { "인증 코드를 발급받지 못했습니다." }, color = DangerBright, fontSize = 13.sp)
                        Button(
                            modifier = Modifier.fillMaxWidth(),
                            colors = ButtonDefaults.buttonColors(containerColor = Emerald, contentColor = Color(0xFF032218)),
                            onClick = onRetry,
                        ) {
                            Text("새 코드 발급", fontWeight = FontWeight.ExtraBold)
                        }
                    }
                    else -> {
                        Text("인증 코드를 발급받는 중...", color = TextSecondary, fontSize = 13.sp)
                    }
                }

                TextButton(onClick = { showManual = !showManual }) {
                    Text(if (showManual) "토큰 직접 입력 닫기" else "고급: OAuth 토큰 직접 입력", fontSize = 12.sp, color = TextSecondary)
                }
                if (showManual) {
                    OutlinedTextField(
                        modifier = Modifier.fillMaxWidth(),
                        value = manualToken,
                        onValueChange = {
                            manualToken = it
                            manualErr = null
                        },
                        label = { Text("OAuth access token") },
                        visualTransformation = PasswordVisualTransformation(),
                        singleLine = true,
                    )
                    if (manualErr != null) {
                        Text(manualErr!!, color = DangerBright, fontSize = 12.sp)
                    }
                    Button(
                        modifier = Modifier.fillMaxWidth(),
                        enabled = manualToken.isNotBlank(),
                        onClick = { onSubmitToken(manualToken) { err -> manualErr = err } },
                    ) {
                        Text("토큰으로 로그인")
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CampaignDetailDialog(
    campaign: DropCampaign,
    hideSubOnly: Boolean,
    onDismiss: () -> Unit,
    onClaimDrop: (String) -> Unit,
    onOpenUrl: (String) -> Unit,
) {
    val visibleDrops = campaign.drops.filter { !(hideSubOnly && it.isSubOnly) }
    Dialog(onDismissRequest = onDismiss) {
        Surface(
            shape = RoundedCornerShape(18.dp),
            color = BgSurface,
            border = BorderStroke(1.dp, BorderSubtle),
        ) {
            Column(
                modifier = Modifier
                    .padding(18.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.Top,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(campaign.game.displayName, fontSize = 12.sp, fontWeight = FontWeight.Bold, color = AmberBright)
                        Text(campaign.name, fontSize = 17.sp, fontWeight = FontWeight.ExtraBold, color = TextPrimary)
                    }
                    IconButton(onClick = onDismiss) {
                        Icon(Icons.Default.Close, contentDescription = "닫기", tint = TextSecondary)
                    }
                }

                if (visibleDrops.isEmpty()) {
                    Text("아직 로드된 보상 정보가 없습니다. 동기화 후 다시 확인하세요.", color = TextSecondary, fontSize = 13.sp)
                } else {
                    visibleDrops.forEach { drop ->
                        val pct = if (drop.requiredMinutesWatched > 0) {
                            (drop.currentMinutesWatched.toFloat() / drop.requiredMinutesWatched).coerceIn(0f, 1f)
                        } else {
                            0f
                        }
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = if (drop.isClaimable) EmeraldSoft else BgCard,
                            border = BorderStroke(
                                1.dp,
                                when {
                                    drop.isClaimable -> EmeraldBorder
                                    drop.isSubOnly -> TwitchBorder
                                    else -> BorderSubtle
                                },
                            ),
                        ) {
                            Column(modifier = Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(drop.name, fontWeight = FontWeight.Bold, fontSize = 13.sp, color = TextPrimary, modifier = Modifier.weight(1f))
                                    when {
                                        drop.isSubOnly -> PillBadge("구독 ${drop.requiredSubs}회", TwitchSoft, TwitchBorder, TwitchBright)
                                        drop.isClaimed -> PillBadge("완료", EmeraldSoft, EmeraldBorder, EmeraldBright)
                                        drop.isClaimable -> PillBadge("수령 가능", EmeraldSoft, EmeraldBorder, EmeraldBright)
                                        else -> PillBadge("${drop.requiredMinutesWatched}분", InfoSoft, Color(0x5C38BDF8), InfoBlue)
                                    }
                                }
                                if (drop.isWatchable) {
                                    LinearProgressIndicator(
                                        progress = { pct },
                                        modifier = Modifier.fillMaxWidth().height(7.dp).clip(RoundedCornerShape(999.dp)),
                                        color = EmeraldBright,
                                        trackColor = Color(0x2994A3B8),
                                    )
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(
                                            "${drop.currentMinutesWatched}/${drop.requiredMinutesWatched}분 (${(pct * 100).toInt()}%)",
                                            fontSize = 11.sp,
                                            color = TextSecondary,
                                        )
                                        if (drop.isClaimable && drop.dropInstanceID != null) {
                                            Button(
                                                colors = ButtonDefaults.buttonColors(containerColor = Emerald, contentColor = Color(0xFF032218)),
                                                onClick = { onClaimDrop(drop.dropInstanceID) },
                                            ) {
                                                Text("받기", fontWeight = FontWeight.Bold, fontSize = 12.sp)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (campaign.accountLinkURL.startsWith("https://")) {
                        OutlinedButton(onClick = { onOpenUrl(campaign.accountLinkURL) }) {
                            Text("계정 연동", fontSize = 12.sp, color = AmberBright)
                        }
                    }
                    if (campaign.detailsURL.startsWith("https://")) {
                        OutlinedButton(onClick = { onOpenUrl(campaign.detailsURL) }) {
                            Text("공식 안내", fontSize = 12.sp, color = TextPrimary)
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun PillBadge(text: String, bg: Color, border: Color, fg: Color) {
    Box(
        modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(bg)
            .border(1.dp, border, RoundedCornerShape(999.dp))
            .padding(horizontal = 8.dp, vertical = 3.dp),
    ) {
        Text(text, fontSize = 11.sp, fontWeight = FontWeight.Bold, color = fg, maxLines = 1)
    }
}

fun copyToClipboard(context: Context, label: String, text: String) {
    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
    cm.setPrimaryClip(ClipData.newPlainText(label, text))
}

private fun openInExternalBrowser(context: Context, url: String, preferBrowserOnly: Boolean) {
    val uri = runCatching { Uri.parse(url) }.getOrNull()
    if (uri == null || uri.scheme != "https") return

    if (preferBrowserOnly) {
        val preferredPkgs = listOf(
            "com.android.chrome",
            "com.sec.android.app.sbrowser",
            "com.naver.whale",
            "org.mozilla.firefox",
            "com.microsoft.emmx",
        )
        val probeIntent = Intent(Intent.ACTION_VIEW, Uri.parse("https://example.com"))
            .addCategory(Intent.CATEGORY_BROWSABLE)
        val candidates = runCatching {
            val pm = context.packageManager
            val resolved = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.queryIntentActivities(
                    probeIntent,
                    PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY.toLong()),
                )
            } else {
                @Suppress("DEPRECATION")
                pm.queryIntentActivities(probeIntent, PackageManager.MATCH_DEFAULT_ONLY)
            }
            resolved.mapNotNull { it.activityInfo?.packageName }
                .distinct()
                .filter { pkg -> pkg != context.packageName && !pkg.contains("twitch", ignoreCase = true) }
        }.getOrDefault(emptyList())

        val chosenPkg = preferredPkgs.firstOrNull { it in candidates } ?: candidates.firstOrNull()
        if (chosenPkg != null) {
            val launched = runCatching {
                val intent = Intent(Intent.ACTION_VIEW, uri)
                    .addCategory(Intent.CATEGORY_BROWSABLE)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    .setPackage(chosenPkg)
                context.startActivity(intent)
            }.isSuccess
            if (launched) return
        }
    }

    val fallbackOk = runCatching {
        context.startActivity(
            Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
    }.isSuccess
    if (!fallbackOk) {
        Toast.makeText(
            context,
            "브라우저를 열 수 없습니다. 웹 브라우저에서 직접 $url 을 열어 주세요.",
            Toast.LENGTH_LONG,
        ).show()
    }
}
