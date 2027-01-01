package com.autodrops.android.engine

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.SystemClock
import com.autodrops.android.data.StateStore
import com.autodrops.android.domain.DropLogic
import com.autodrops.android.model.ActivityLogEntry
import com.autodrops.android.model.AppSettings
import com.autodrops.android.model.AppSnapshot
import com.autodrops.android.model.ClaimResult
import com.autodrops.android.model.ClaimedHistoryItem
import com.autodrops.android.model.DeviceAuthState
import com.autodrops.android.model.DropCampaign
import com.autodrops.android.model.GameEventDrop
import com.autodrops.android.model.LiveChannel
import com.autodrops.android.model.MinerPhase
import com.autodrops.android.model.MinerState
import com.autodrops.android.model.PersistedAuth
import com.autodrops.android.model.PersistedState
import com.autodrops.android.model.TwitchUser
import com.autodrops.android.network.DevicePollFatalException
import com.autodrops.android.network.DevicePollResult
import com.autodrops.android.network.TokenValidation
import com.autodrops.android.network.TwitchAuthException
import com.autodrops.android.network.TwitchHeadlessClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import java.time.Instant
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

internal class ActiveNetworkTracker<T : Any> {
    private val active = ConcurrentHashMap.newKeySet<T>()

    fun onAvailable(network: T): Boolean {
        val wasEmpty = active.isEmpty()
        active.add(network)
        return wasEmpty && active.isNotEmpty()
    }

    fun onLost(network: T): Boolean {
        active.remove(network)
        return active.isEmpty()
    }

    fun hasTracked(): Boolean = active.isNotEmpty()

    fun isOnline(liveCheck: () -> Boolean): Boolean = hasTracked() || liveCheck()
}

class DropsEngine(
    context: Context,
    private val onClaimSuccess: (gameName: String, dropName: String) -> Unit = { _, _ -> },
) {
    private val appContext = context.applicationContext
    private val store = StateStore(appContext)
    val client = TwitchHeadlessClient()

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val stateLock = Any()
    private val refreshMutex = Mutex()
    private val syncMutex = Mutex()

    private var accessToken: String? = null
    private var refreshToken: String? = null
    private var tokenExpiresAtSec: Double? = null
    private var user: TwitchUser? = null
    private var settings: AppSettings = AppSettings()
    private var claimHistory: MutableList<ClaimedHistoryItem> = mutableListOf()

    private var dashboardRaw: List<JsonObject> = emptyList()
    private var inventoryRaw: List<JsonObject> = emptyList()
    private val detailsRaw = LinkedHashMap<String, JsonObject>()
    private var publicRaw: List<JsonObject> = emptyList()
    private var gameEventDrops: List<GameEventDrop> = emptyList()
    private var tarkovLiveChannels: List<LiveChannel> = emptyList()
    private var campaigns: List<DropCampaign> = emptyList()
    private val logs = mutableListOf<ActivityLogEntry>()

    private val claimedDropIds = ConcurrentHashMap.newKeySet<String>()
    private val claimedInstanceIds = ConcurrentHashMap.newKeySet<String>()
    private val observedDropMinutes = ConcurrentHashMap<String, Int>()
    private val cooldowns = ConcurrentHashMap<String, Long>()
    private val probeCooldowns = ConcurrentHashMap<String, Long>()
    private val claimFailures = ConcurrentHashMap<String, ClaimFailure>()
    private var probeGame: String? = null
    private var probeStartedAtMs: Long = 0L

    private var miner = MinerState()
    private var deviceAuth = DeviceAuthState()
    private var isSyncing = false

    private var deviceJob: Job? = null
    private val devicePollWakeup = Channel<Unit>(Channel.CONFLATED)
    private var miningJob: Job? = null
    private val miningRunId = AtomicInteger(0)

    private val _snapshot = MutableStateFlow(AppSnapshot())
    val snapshot: StateFlow<AppSnapshot> = _snapshot.asStateFlow()

    private val networkTracker = ActiveNetworkTracker<Network>()
    private var connectivityRegistered = false
    private val connectivityManager =
        appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            val recovered = networkTracker.onAvailable(network)
            if (recovered) {
                addLog("info", "네트워크 연결이 복구되었습니다.")
            }
        }

        override fun onLost(network: Network) {
            networkTracker.onLost(network)
            if (!hasLiveInternetNetwork()) {
                addLog("warn", "네트워크 연결이 일시적으로 끊어졌습니다. 복구 대기 중...")
            }
        }
    }

    private fun hasLiveInternetNetwork(): Boolean = networkTracker.isOnline {
        val cm = connectivityManager ?: return@isOnline true
        val active = cm.activeNetwork ?: return@isOnline false
        val caps = cm.getNetworkCapabilities(active) ?: return@isOnline false
        caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }

    private fun monotonicNowMs(): Long {
        val rt = runCatching { SystemClock.elapsedRealtime() }.getOrDefault(0L)
        return if (rt > 0L) rt else System.currentTimeMillis()
    }

    private data class ClaimFailure(
        val count: Int,
        val permanent: Boolean,
        val nextRetryAtMs: Long,
    )

    init {
        val persisted = store.load()
        accessToken = persisted.auth.accessToken
        refreshToken = persisted.auth.refreshToken
        tokenExpiresAtSec = persisted.auth.tokenExpiresAtSec
        user = persisted.auth.user
        settings = DropLogic.sanitizeSettings(persisted.settings)
        claimHistory = persisted.claimHistory.toMutableList()
        claimHistory.forEach { h ->
            if (h.dropId.isNotBlank()) {
                claimedDropIds.add(if (h.campaignId.isNotBlank()) "${h.campaignId}:${h.dropId}" else h.dropId)
            }
        }
        registerNetworkCallback()
        emitSnapshot()
        addLog("info", "AutoDrops 초경량 무영상(Streamless) 엔진 준비 완료 (영상 트래픽 0B)")
        scope.launch { bootAsync() }
    }

    private fun registerNetworkCallback() {
        runCatching {
            connectivityManager?.registerDefaultNetworkCallback(networkCallback)
            connectivityRegistered = true
        }
    }

    private fun persistState() {
        val snap = synchronized(stateLock) {
            PersistedState(
                auth = PersistedAuth(
                    accessToken = accessToken,
                    refreshToken = refreshToken,
                    tokenExpiresAtSec = tokenExpiresAtSec,
                    user = user,
                ),
                settings = settings,
                claimHistory = claimHistory.take(300),
            )
        }
        store.save(snap)
    }

    private fun rebuildCampaignsLocked() {
        val merged = DropLogic.mergeCampaignSources(
            dashboard = dashboardRaw,
            inventoryInProgress = inventoryRaw,
            details = detailsRaw.values.toList(),
            publicCampaigns = publicRaw,
            priorityOrder = settings.campaignPriorityOrder,
        )
        campaigns = DropLogic.applyClaimedOverrides(merged, claimedDropIds, claimedInstanceIds).map { camp ->
            var changed = false
            val updatedDrops = camp.drops.map { d ->
                val obs = observedDropMinutes[d.id] ?: 0
                if (obs > d.currentMinutesWatched) {
                    changed = true
                    d.copy(
                        currentMinutesWatched = obs,
                        isClaimable = !d.dropInstanceID.isNullOrBlank() &&
                            !d.isClaimed &&
                            d.isWatchable &&
                            obs >= d.requiredMinutesWatched,
                    )
                } else {
                    d
                }
            }
            if (changed) camp.copy(drops = updatedDrops) else camp
        }
    }

    private fun emitSnapshot() {
        val snap = synchronized(stateLock) {
            AppSnapshot(
                user = user,
                isLoggedIn = !accessToken.isNullOrBlank(),
                isSyncing = isSyncing,
                deviceAuth = deviceAuth,
                campaigns = campaigns.toList(),
                gameEventDrops = gameEventDrops.toList(),
                claimHistory = claimHistory.toList(),
                miner = miner,
                settings = settings,
                logs = logs.toList(),
                tarkovLiveChannels = tarkovLiveChannels.toList(),
            )
        }
        _snapshot.value = snap
    }

    fun addLog(level: String, message: String) {
        synchronized(stateLock) {
            logs.add(
                0,
                ActivityLogEntry(
                    id = UUID.randomUUID().toString(),
                    timestamp = Instant.now().toString(),
                    level = level,
                    message = message,
                ),
            )
            if (logs.size > 200) {
                logs.subList(200, logs.size).clear()
            }
        }
        emitSnapshot()
    }

    fun clearLogs() {
        synchronized(stateLock) { logs.clear() }
        emitSnapshot()
    }

    fun isLoggedIn(): Boolean = synchronized(stateLock) { !accessToken.isNullOrBlank() }

    fun shouldAutoStartOnBoot(): Boolean = synchronized(stateLock) {
        !accessToken.isNullOrBlank() && settings.autoStartOnBoot
    }

    fun isMiningRunning(): Boolean = synchronized(stateLock) { miner.running }

    private suspend fun bootAsync() {
        refreshPublicTarkovPreview()
        val hasToken = isLoggedIn()
        if (!hasToken) {
            addLog("info", "Twitch 기기 로그인을 완료하면 자동 적립·수령이 시작됩니다.")
            return
        }
        val valid = runCatching { ensureValidToken() }.getOrElse { e ->
            addLog("warn", "초기 토큰 확인 오류: ${e.message}")
            false
        }
        if (valid) {
            addLog("success", "저장된 Twitch 세션 확인 완료 (${user?.displayName ?: "연결됨"})")
            syncNow(quick = false, claimAfter = true)
        } else {
            addLog("warn", "저장된 Twitch 토큰이 만료되었습니다. 다시 기기 로그인해 주세요.")
        }
    }

    private suspend fun ensureValidToken(): Boolean {
        val tok = synchronized(stateLock) { accessToken } ?: return false
        val info = client.validateToken(tok)
        if (info != null) {
            var changed = false
            synchronized(stateLock) {
                val exp = info.expiresInSec
                if (exp != null && exp > 0) {
                    tokenExpiresAtSec = (System.currentTimeMillis() / 1000.0) + exp
                    changed = true
                }
                if (user == null && !info.userId.isNullOrBlank() && !info.login.isNullOrBlank()) {
                    user = TwitchUser(
                        id = info.userId,
                        login = info.login,
                        displayName = info.login,
                    )
                    changed = true
                }
            }
            if (changed) persistState()
            val rem = info.expiresInSec ?: Long.MAX_VALUE
            if (rem <= TOKEN_REFRESH_MARGIN_SEC) {
                return refreshTokenIfNeeded(force = true, failedToken = tok)
            }
            return true
        }
        return refreshTokenIfNeeded(force = true, failedToken = tok)
    }

    suspend fun refreshTokenIfNeeded(force: Boolean = false, failedToken: String? = null): Boolean =
        refreshMutex.withLock {
            val (curTok, curRefresh, curExp) = synchronized(stateLock) {
                Triple(accessToken, refreshToken, tokenExpiresAtSec)
            }
            if (curTok.isNullOrBlank()) return@withLock false
            if (force && !failedToken.isNullOrBlank() && curTok != failedToken) {
                return@withLock true
            }
            if (!force) {
                val nowSec = System.currentTimeMillis() / 1000.0
                if (curExp == null || nowSec < (curExp - TOKEN_REFRESH_MARGIN_SEC)) {
                    return@withLock true
                }
            }
            if (curRefresh.isNullOrBlank()) return@withLock false
            val refreshed = runCatching { client.refreshOAuthToken(curRefresh) }.getOrElse { e ->
                addLog("warn", "OAuth 토큰 갱신 일시 오류: ${e.message}")
                return@withLock false
            }
            if (refreshed != null) {
                val newExp = refreshed.expiresInSec?.takeIf { it > 0 }?.let {
                    (System.currentTimeMillis() / 1000.0) + maxOf(60L, it)
                }
                synchronized(stateLock) {
                    accessToken = refreshed.accessToken
                    if (!refreshed.refreshToken.isNullOrBlank()) {
                        refreshToken = refreshed.refreshToken
                    }
                    tokenExpiresAtSec = newExp
                }
                persistState()
                addLog("info", "Twitch OAuth 토큰을 자동 갱신했습니다.")
                true
            } else {
                addLog("warn", "Twitch OAuth 토큰 갱신이 거부되었습니다. 다시 로그인해 주세요.")
                false
            }
        }

    fun refreshPublicTarkovPreview() {
        runCatching {
            val (watched, authTok) = synchronized(stateLock) {
                DropLogic.getWatchedGames(settings) to accessToken
            }
            val scanGames = watched.toMutableList()
            if (scanGames.none { DropLogic.isTarkovGame(it) }) {
                scanGames.add(0, "Escape from Tarkov")
            }
            val mergedRaw = mutableListOf<JsonObject>()
            val seenIds = mutableSetOf<String>()
            var tarkovStreams: List<LiveChannel> = emptyList()
            var totalStreams = 0
            var anyOk = false
            var lastErr: Throwable? = null

            for (g in scanGames) {
                runCatching {
                    val pair = if (DropLogic.isTarkovGame(g)) {
                        client.fetchPublicTarkovPreview(token = authTok)
                    } else {
                        client.fetchGamePreview(g, token = authTok, limit = 10)
                    }
                    anyOk = true
                    totalStreams += pair.second.size
                    if (DropLogic.isTarkovGame(g)) {
                        tarkovStreams = pair.second
                    }
                    val gNorm = DropLogic.normalizeGameName(g)
                    pair.first.forEach { c ->
                        val cid = c["id"]?.toString()?.trim('"') ?: return@forEach
                        val gObj = c["game"] as? JsonObject ?: return@forEach
                        val gName = (gObj["name"] ?: gObj["displayName"])?.toString()?.trim('"')
                        val cGnorm = DropLogic.normalizeGameName(gName)
                        if (cGnorm.isNotEmpty() && cGnorm == gNorm && seenIds.add(cid)) {
                            mergedRaw.add(c)
                        }
                    }
                }.onFailure { lastErr = it }
            }

            if (!anyOk) {
                throw lastErr ?: RuntimeException("관심 게임 공개 조회 실패")
            }

            synchronized(stateLock) {
                publicRaw = mergedRaw
                tarkovLiveChannels = tarkovStreams
                rebuildCampaignsLocked()
            }
            emitSnapshot()
            addLog("info", "관심 게임 공개 조회 (${scanGames.joinToString(", ")}): 캠페인 ${mergedRaw.size}개 / Drops 방송 ${totalStreams}개")
        }.onFailure { e ->
            addLog("warn", "관심 게임 공개 조회 실패: ${e.message}")
        }
    }

    fun nudgeDeviceAuthPoll() {
        val shouldNudge = synchronized(stateLock) {
            deviceJob?.isActive == true && deviceAuth.status == "pending"
        }
        if (shouldNudge) {
            devicePollWakeup.trySend(Unit)
        }
    }

    fun startDeviceAuth(forceNew: Boolean = false) {
        if (!forceNew) {
            val reusePending = synchronized(stateLock) {
                deviceJob?.isActive == true &&
                    deviceAuth.status == "pending" &&
                    (deviceAuth.expiresAtSec ?: 0L) > (System.currentTimeMillis() / 1000L) + 30L
            }
            if (reusePending) {
                nudgeDeviceAuthPoll()
                return
            }
        }
        deviceJob?.cancel()
        synchronized(stateLock) {
            deviceAuth = DeviceAuthState(status = "idle", message = "인증 코드 발급 중...")
        }
        emitSnapshot()
        deviceJob = scope.launch {
            try {
                val info = client.startDeviceAuth()
                val pendingMessage = "twitch.tv/activate 에서 위 코드를 입력해 승인해 주세요."
                synchronized(stateLock) {
                    deviceAuth = DeviceAuthState(
                        status = "pending",
                        userCode = info.userCode,
                        verificationUri = info.verificationUri,
                        expiresAtSec = info.expiresAtMs / 1000L,
                        message = pendingMessage,
                    )
                }
                emitSnapshot()
                addLog("info", "Twitch 기기 로그인 코드 발급: ${info.userCode}")

                var waitSec = info.intervalSec
                var transientErrors = 0
                while (isActive) {
                    if (System.currentTimeMillis() >= info.expiresAtMs) {
                        synchronized(stateLock) {
                            deviceAuth = deviceAuth.copy(
                                status = "expired",
                                message = "코드가 만료되었습니다. 다시 시도해 주세요.",
                            )
                        }
                        emitSnapshot()
                        return@launch
                    }
                    val woken = withTimeoutOrNull(waitSec * 1000L) {
                        devicePollWakeup.receive()
                        true
                    } ?: false
                    if (woken) {
                        delay(400L)
                    }
                    val res = try {
                        client.pollDeviceAuth(info.deviceCode)
                    } catch (e: kotlinx.coroutines.CancellationException) {
                        throw e
                    } catch (e: DevicePollFatalException) {
                        synchronized(stateLock) {
                            deviceAuth = DeviceAuthState(
                                status = "error",
                                message = e.message ?: "기기 로그인 실패",
                            )
                        }
                        emitSnapshot()
                        addLog("error", "기기 로그인 실패: ${e.message}")
                        return@launch
                    } catch (e: Exception) {
                        transientErrors += 1
                        waitSec = minOf(15, waitSec + 2)
                        if (transientErrors == 1 || transientErrors % 5 == 0) {
                            addLog("warn", "기기 로그인 확인 일시 네트워크 오류 — 자동 재시도 중: ${e.message}")
                        }
                        synchronized(stateLock) {
                            if (deviceAuth.status == "pending") {
                                deviceAuth = deviceAuth.copy(
                                    message = "네트워크 일시 중단 — 브라우저 승인 후 앱으로 돌아오면 자동 완료됩니다.",
                                )
                            }
                        }
                        emitSnapshot()
                        continue
                    }
                    when (res) {
                        is DevicePollResult.Pending -> {
                            waitSec = info.intervalSec
                            if (transientErrors > 0) {
                                transientErrors = 0
                                synchronized(stateLock) {
                                    if (deviceAuth.status == "pending") {
                                        deviceAuth = deviceAuth.copy(message = pendingMessage)
                                    }
                                }
                                emitSnapshot()
                            }
                            continue
                        }
                        is DevicePollResult.SlowDown -> waitSec = minOf(20, waitSec + 2)
                        is DevicePollResult.Expired -> {
                            synchronized(stateLock) {
                                deviceAuth = deviceAuth.copy(
                                    status = "expired",
                                    message = "코드가 만료되었습니다.",
                                )
                            }
                            emitSnapshot()
                            return@launch
                        }
                        is DevicePollResult.Denied -> {
                            synchronized(stateLock) {
                                deviceAuth = DeviceAuthState(
                                    status = "error",
                                    message = res.message,
                                )
                            }
                            emitSnapshot()
                            addLog("error", "기기 로그인 거부: ${res.message}")
                            return@launch
                        }
                        is DevicePollResult.Success -> {
                            completeLogin(res.accessToken, res.refreshToken, null, res.expiresInSec)
                            return@launch
                        }
                    }
                }
            } catch (e: Exception) {
                if (e is kotlinx.coroutines.CancellationException) return@launch
                synchronized(stateLock) {
                    deviceAuth = DeviceAuthState(
                        status = "error",
                        message = e.message ?: "기기 로그인 실패",
                    )
                }
                emitSnapshot()
                addLog("error", "기기 로그인 실패: ${e.message}")
            }
        }
    }

    fun cancelDeviceAuth() {
        deviceJob?.cancel()
        deviceJob = null
        synchronized(stateLock) { deviceAuth = DeviceAuthState() }
        emitSnapshot()
    }

    suspend fun loginWithToken(rawToken: String): Pair<Boolean, String?> = withContext(Dispatchers.IO) {
        var clean = rawToken.trim()
        if (clean.lowercase().startsWith("oauth ")) clean = clean.substring(6).trim()
        if (clean.isEmpty()) return@withContext false to "토큰이 비어 있습니다."
        try {
            val info = client.validateToken(clean)
                ?: return@withContext false to "유효하지 않은 Twitch OAuth 토큰입니다."
            deviceJob?.cancel()
            completeLogin(clean, null, info, info.expiresInSec)
            true to null
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            false to "토큰 검증 오류: ${e.message ?: e.javaClass.simpleName}"
        }
    }

    private suspend fun completeLogin(
        newAccessToken: String,
        newRefreshToken: String?,
        validated: TokenValidation?,
        expiresInSec: Long?,
    ) {
        val info = validated ?: runCatching { client.validateToken(newAccessToken) }.getOrNull()
        val u = if (info != null && !info.userId.isNullOrBlank() && !info.login.isNullOrBlank()) {
            TwitchUser(id = info.userId, login = info.login, displayName = info.login)
        } else {
            null
        }
        val exp = expiresInSec ?: info?.expiresInSec
        synchronized(stateLock) {
            accessToken = newAccessToken
            refreshToken = newRefreshToken
            tokenExpiresAtSec = exp?.takeIf { it > 0 }?.let { (System.currentTimeMillis() / 1000.0) + it }
            user = u
            deviceAuth = DeviceAuthState(status = "success", message = "로그인 완료!")
        }
        persistState()
        addLog("success", "Twitch 계정 로그인 완료: ${u?.login ?: "connected"}")
        emitSnapshot()
        syncNow(quick = false, claimAfter = true)
    }

    fun logout() {
        stopMining()
        cancelDeviceAuth()
        synchronized(stateLock) {
            accessToken = null
            refreshToken = null
            tokenExpiresAtSec = null
            user = null
            dashboardRaw = emptyList()
            inventoryRaw = emptyList()
            detailsRaw.clear()
            gameEventDrops = emptyList()
            observedDropMinutes.clear()
            claimFailures.clear()
            cooldowns.clear()
            probeCooldowns.clear()
            probeGame = null
            probeStartedAtMs = 0L
            rebuildCampaignsLocked()
        }
        persistState()
        addLog("info", "Twitch 계정에서 로그아웃되었습니다.")
        emitSnapshot()
    }

    fun triggerSyncAsync() {
        scope.launch { syncNow(quick = false, claimAfter = true) }
    }

    suspend fun syncNow(
        quick: Boolean = false,
        claimAfter: Boolean = false,
        waitForLock: Boolean = false,
    ): Boolean = withContext(Dispatchers.IO) {
        if (waitForLock) {
            syncMutex.lock()
        } else if (!syncMutex.tryLock()) {
            return@withContext true
        }
        synchronized(stateLock) { isSyncing = true }
        emitSnapshot()
        try {
            if (!quick) refreshPublicTarkovPreview()
            if (synchronized(stateLock) { accessToken.isNullOrBlank() }) return@withContext false
            refreshTokenIfNeeded(force = false)
            var tok = synchronized(stateLock) { accessToken } ?: return@withContext false

            for (attempt in 0..1) {
                try {
                    if (quick) {
                        val (u, inv, ged) = client.fetchInventoryOnly(tok)
                        synchronized(stateLock) {
                            if (accessToken == null) return@withContext false
                            user = u
                            inventoryRaw = inv
                            if (ged.isNotEmpty()) gameEventDrops = ged
                            rebuildCampaignsLocked()
                            miner = miner.copy(lastSyncAt = Instant.now().toString())
                        }
                    } else {
                        val full = client.fetchAccountFull(tok)
                        val activeIds = mutableSetOf<String>()
                        synchronized(stateLock) {
                            if (accessToken == null) return@withContext false
                            user = full.user
                            dashboardRaw = full.dashboard
                            inventoryRaw = full.inventoryInProgress
                            gameEventDrops = full.gameEventDrops
                            dashboardRaw.forEach { it["id"]?.let { id -> activeIds.add(id.toString().trim('"')) } }
                            inventoryRaw.forEach { it["id"]?.let { id -> activeIds.add(id.toString().trim('"')) } }
                            publicRaw.forEach { it["id"]?.let { id -> activeIds.add(id.toString().trim('"')) } }
                            detailsRaw.keys.retainAll(activeIds)
                            rebuildCampaignsLocked()
                        }

                        val needDetails = synchronized(stateLock) {
                            val st = settings
                            campaigns.filter {
                                it.status == "ACTIVE" &&
                                    (it.drops.isEmpty() || DropLogic.isTarkovGame(it.game.name) || DropLogic.isCampaignEnabled(it, st))
                            }.sortedWith(
                                compareBy<DropCampaign>(
                                    { if (DropLogic.isCampaignEnabled(it, st)) 0 else 1 },
                                    { if (it.drops.isEmpty()) 0 else 1 },
                                    { if (DropLogic.isTarkovGame(it.game.name)) 0 else 1 },
                                ),
                            ).take(18)
                        }
                        val fetchedDetails = mutableListOf<JsonObject>()
                        for (c in needDetails) {
                            try {
                                client.fetchCampaignDetail(tok, full.user.login, c.id)?.let { fetchedDetails.add(it) }
                            } catch (e: TwitchAuthException) {
                                throw e
                            } catch (_: Exception) {
                            }
                        }
                        val (total, tarkovCnt) = synchronized(stateLock) {
                            fetchedDetails.forEach { d ->
                                val id = d["id"]?.toString()?.trim('"') ?: return@forEach
                                detailsRaw[id] = d
                            }
                            rebuildCampaignsLocked()
                            miner = miner.copy(lastSyncAt = Instant.now().toString())
                            campaigns.size to campaigns.count { DropLogic.isTarkovGame(it.game.name) }
                        }
                        addLog("info", "동기화 완료: 전체 ${total}개 캠페인 (타르코프 ${tarkovCnt}개)")
                    }
                    persistState()
                    emitSnapshot()
                    if (claimAfter) claimReadyDrops(null)
                    return@withContext true
                } catch (e: TwitchAuthException) {
                    if (attempt == 0 && refreshTokenIfNeeded(force = true, failedToken = tok)) {
                        tok = synchronized(stateLock) { accessToken } ?: break
                        continue
                    }
                    throw e
                }
            }
            return@withContext false
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            addLog("error", "동기화 오류: ${e.message}")
            return@withContext false
        } finally {
            synchronized(stateLock) { isSyncing = false }
            emitSnapshot()
            syncMutex.unlock()
        }
    }

    fun startMining() {
        synchronized(stateLock) {
            if (accessToken.isNullOrBlank()) {
                addLog("warn", "먼저 Twitch 기기 로그인을 완료해 주세요.")
                return
            }
            if (miner.running && miningJob?.isActive == true) return
            val runId = miningRunId.incrementAndGet()
            miner = miner.copy(
                running = true,
                phase = MinerPhase.SYNCING,
                statusText = "초경량 무영상 파밍 엔진을 시작하는 중...",
                stalledCycles = 0,
            )
            addLog("info", "초경량 무영상(Streamless) 자동 드롭스 파밍을 시작합니다.")
            miningJob = scope.launch { runMiningLoop(runId) }
        }
        emitSnapshot()
    }

    fun stopMining() {
        miningRunId.incrementAndGet()
        miningJob?.cancel()
        miningJob = null
        synchronized(stateLock) {
            probeGame = null
            probeStartedAtMs = 0L
            miner = MinerState(
                running = false,
                phase = MinerPhase.IDLE,
                statusText = "중지됨 — 언제든 다시 시작할 수 있습니다.",
                lastSyncAt = miner.lastSyncAt,
            )
        }
        addLog("info", "자동 드롭스 파밍을 중지했습니다.")
        emitSnapshot()
    }

    private suspend fun claimWithRefresh(dropInstanceID: String): ClaimResult {
        refreshTokenIfNeeded(force = false)
        var tok = synchronized(stateLock) { accessToken }
            ?: return ClaimResult(ok = false, message = "로그인이 필요합니다.")
        for (attempt in 0..1) {
            try {
                return client.claimDrop(tok, dropInstanceID)
            } catch (e: TwitchAuthException) {
                if (attempt == 0 && refreshTokenIfNeeded(force = true, failedToken = tok)) {
                    tok = synchronized(stateLock) { accessToken } ?: break
                    continue
                }
                throw e
            }
        }
        return ClaimResult(ok = false, message = "토큰 갱신 실패")
    }

    private suspend fun claimReadyDrops(expectedRunId: Int?) {
        val toClaim = synchronized(stateLock) {
            if (!settings.autoClaim || accessToken.isNullOrBlank()) return@synchronized emptyList()
            if (expectedRunId != null && miningRunId.get() != expectedRunId) return@synchronized emptyList()
            val now = System.currentTimeMillis()
            DropLogic.getClaimableDrops(campaigns).filter { (_, d) ->
                val iid = d.dropInstanceID ?: return@filter false
                val fail = claimFailures[iid] ?: return@filter true
                !fail.permanent && fail.count < MAX_CLAIM_RETRIES && now >= fail.nextRetryAtMs
            }
        }
        if (toClaim.isEmpty()) return

        val prevPhase = synchronized(stateLock) {
            val p = miner.phase
            if (expectedRunId != null && miningRunId.get() == expectedRunId) {
                miner = miner.copy(
                    phase = MinerPhase.CLAIMING,
                    statusText = "수령 가능 보상 ${toClaim.size}개 자동 수령 중...",
                )
            }
            p
        }
        emitSnapshot()

        for ((camp, drop) in toClaim) {
            if (expectedRunId != null && miningRunId.get() != expectedRunId) return
            val iid = drop.dropInstanceID ?: continue
            addLog("info", "[자동 수령] ${camp.game.displayName} — ${drop.name}")
            val res = runCatching { claimWithRefresh(iid) }.getOrElse { e ->
                recordClaimFailure(iid, false)
                addLog("error", "자동 수령 오류 (${drop.name}): ${e.message}")
                continue
            }
            if (res.ok) {
                claimFailures.remove(iid)
                markClaimed(camp.id, drop.id, iid, "auto", camp)
                addLog("success", "수령 완료: ${camp.game.displayName} — ${drop.name}")
                onClaimSuccess(camp.game.displayName, drop.name)
            } else {
                recordClaimFailure(iid, res.permanent)
                addLog("error", "자동 수령 실패 (${drop.name}): ${res.message}")
            }
        }

        synchronized(stateLock) {
            if (expectedRunId != null && miningRunId.get() == expectedRunId && miner.running) {
                miner = miner.copy(phase = prevPhase)
            }
        }
        emitSnapshot()
    }

    private fun recordClaimFailure(instanceId: String, permanent: Boolean) {
        val prev = claimFailures[instanceId]
        val cnt = (prev?.count ?: 0) + 1
        var delayMs = 60_000L
        repeat((cnt - 1).coerceAtLeast(0)) { delayMs = minOf(3_600_000L, delayMs * 3L) }
        claimFailures[instanceId] = ClaimFailure(
            count = cnt,
            permanent = permanent || cnt >= MAX_CLAIM_RETRIES,
            nextRetryAtMs = System.currentTimeMillis() + delayMs,
        )
    }

    fun claimDropManualAsync(dropInstanceID: String) {
        scope.launch {
            val res = runCatching { claimWithRefresh(dropInstanceID) }.getOrElse { e ->
                ClaimResult(ok = false, message = e.message ?: "수령 오류")
            }
            if (res.ok) {
                claimFailures.remove(dropInstanceID)
                val target = synchronized(stateLock) {
                    campaigns.firstNotNullOfOrNull { c ->
                        c.drops.firstOrNull { it.dropInstanceID == dropInstanceID }?.let { c to it }
                    }
                }
                if (target != null) {
                    markClaimed(target.first.id, target.second.id, dropInstanceID, "manual", target.first)
                    addLog("success", "수동 수령 완료: ${target.first.game.displayName} — ${target.second.name}")
                    onClaimSuccess(target.first.game.displayName, target.second.name)
                }
            } else {
                addLog("error", "수령 실패: ${res.message}")
            }
            emitSnapshot()
        }
    }

    private fun markClaimed(
        campaignId: String,
        dropId: String,
        instanceId: String,
        source: String,
        fallbackCamp: DropCampaign,
    ) {
        var persistedChanged = false
        synchronized(stateLock) {
            claimedDropIds.add("$campaignId:$dropId")
            claimedInstanceIds.add(instanceId)
            campaigns = DropLogic.applyClaimedOverrides(campaigns, claimedDropIds, claimedInstanceIds)
            val hid = "$campaignId:$dropId"
            if (claimHistory.none { it.id == hid }) {
                val campRef = campaigns.firstOrNull { it.id == campaignId } ?: fallbackCamp
                val dropRef = campRef.drops.firstOrNull { it.id == dropId }
                if (dropRef != null) {
                    val benefit = dropRef.benefits.firstOrNull()
                    claimHistory.add(
                        0,
                        ClaimedHistoryItem(
                            id = hid,
                            dropId = dropRef.id,
                            dropName = dropRef.name,
                            campaignId = campRef.id,
                            campaignName = campRef.name,
                            gameName = campRef.game.displayName,
                            benefitName = benefit?.name ?: dropRef.name,
                            imageUrl = benefit?.imageUrl ?: campRef.game.boxArtURL,
                            claimedAt = Instant.now().toString(),
                            source = source,
                        ),
                    )
                    if (claimHistory.size > 300) {
                        claimHistory = claimHistory.take(300).toMutableList()
                    }
                    persistedChanged = true
                }
            }
        }
        if (persistedChanged) persistState()
        emitSnapshot()
    }

    private fun pickChannelForTarget(keepCurrent: Boolean, runId: Int): Boolean {
        val nowMs = System.currentTimeMillis()
        val (target, activeCh, curPhase, curCampId, pGame, pStartedAt, settingsSnap, cdSnap, authTok) = synchronized(stateLock) {
            if (miningRunId.get() != runId) return false
            val t = DropLogic.selectNextTargetCampaign(campaigns, settings, nowMs)
            PickContext(
                target = t,
                activeCh = miner.activeChannel,
                curPhase = miner.phase,
                curCampId = miner.currentCampaignId,
                probeGame = probeGame,
                probeStartedAtMs = probeStartedAtMs,
                settingsSnap = settings,
                cdSnap = cooldowns.toMap(),
                authTok = accessToken,
            )
        }

        if (target == null) {
            if (keepCurrent &&
                curPhase == MinerPhase.PROBING &&
                activeCh != null &&
                pGame != null &&
                (nowMs - pStartedAt) < PROBE_DURATION_MS
            ) {
                return false
            }

            if (pGame != null && (nowMs - pStartedAt) >= PROBE_DURATION_MS) {
                probeCooldowns[DropLogic.normalizeGameName(pGame)] = nowMs + PROBE_COOLDOWN_MS
                synchronized(stateLock) {
                    probeGame = null
                    probeStartedAtMs = 0L
                }
                addLog("info", "[$pGame] 신규 드롭스 미감지 — ${PROBE_COOLDOWN_MS / 60_000L}분 후 재탐색")
            }

            val blocked = settingsSnap.blockedChannels.map { it.lowercase() }.toSet()
            val prefIndex = settingsSnap.preferredChannels
                .map { it.trim().lowercase() }
                .filter { it.isNotEmpty() }
                .withIndex()
                .associate { (i, login) -> login to i }

            for (g in DropLogic.getWatchedGames(settingsSnap)) {
                if (miningRunId.get() != runId) return false
                val gNorm = DropLogic.normalizeGameName(g)
                if ((probeCooldowns[gNorm] ?: 0L) > nowMs) continue

                val cands = runCatching { client.fetchGameDropsStreams(g, 10) }.getOrNull().orEmpty()
                val eligible = cands.filter { ch ->
                    val login = ch.login.lowercase()
                    login.isNotEmpty() && login !in blocked && (cdSnap[login] ?: 0L) <= nowMs
                }.sortedWith(
                    compareBy<LiveChannel>(
                        { prefIndex[it.login.lowercase()] ?: Int.MAX_VALUE },
                        { -it.viewersCount },
                    ),
                )

                for (cand in eligible.take(4)) {
                    if (miningRunId.get() != runId) return false
                    val check = runCatching { client.fetchChannelLiveAndCampaigns(cand.login, authTok) }.getOrNull()
                        ?: continue
                    val live = check.channel ?: continue
                    val effective = if (cand.fromDropsDirectory) live.copy(fromDropsDirectory = true) else live
                    val liveGnorm = DropLogic.normalizeGameName(effective.gameName)
                    if (liveGnorm.isNotEmpty() && liveGnorm != gNorm) continue

                    synchronized(stateLock) {
                        if (miningRunId.get() != runId) return false
                        probeGame = g
                        probeStartedAtMs = System.currentTimeMillis()
                        miner = miner.copy(
                            phase = MinerPhase.PROBING,
                            currentCampaignId = null,
                            currentDropId = null,
                            activeChannel = effective,
                            hlsStatus = null,
                            beaconStatus = null,
                            stalledCycles = 0,
                            statusText = "[$g] 신규 드롭스 자동 탐색 중 (${effective.displayName})",
                        )
                    }
                    addLog("info", "[$g] 신규 드롭스 자동 탐색 시작: ${effective.displayName}")
                    emitSnapshot()
                    return true
                }
            }

            synchronized(stateLock) {
                if (miningRunId.get() != runId) return false
                probeGame = null
                probeStartedAtMs = 0L
                miner = miner.copy(
                    phase = MinerPhase.WAITING_FOR_CAMPAIGN,
                    currentCampaignId = null,
                    currentDropId = null,
                    activeChannel = null,
                    hlsStatus = null,
                    beaconStatus = null,
                    statusText = "진행 가능한 무료 시청 드롭스 없음 — 관심 게임 주기 탐색 중",
                )
            }
            emitSnapshot()
            return true
        }

        val (camp, drop) = target
        synchronized(stateLock) {
            probeGame = null
            probeStartedAtMs = 0L
        }
        val blocked = settingsSnap.blockedChannels.map { it.lowercase() }.toSet()
        if (keepCurrent &&
            curPhase == MinerPhase.WATCHING &&
            activeCh != null &&
            curCampId == camp.id &&
            activeCh.login.lowercase() !in blocked
        ) {
            synchronized(stateLock) {
                if (miningRunId.get() != runId) return false
                miner = miner.copy(
                    currentDropId = drop.id,
                    statusText = "${activeCh.displayName} 적립 중 · ${drop.name} (${drop.currentMinutesWatched}/${drop.requiredMinutesWatched}분)",
                )
            }
            emitSnapshot()
            return false
        }

        synchronized(stateLock) {
            if (miningRunId.get() != runId) return false
            miner = miner.copy(
                phase = MinerPhase.SEARCHING,
                currentCampaignId = camp.id,
                currentDropId = drop.id,
                statusText = "[${camp.game.displayName}] ${drop.name} 채널 탐색 중...",
            )
        }
        emitSnapshot()

        val candidates = runCatching {
            if (camp.allowIsEnabled && camp.allowedChannels.isNotEmpty()) {
                client.fetchUsersLiveStatus(camp.allowedChannels.map { it.id })
            } else {
                client.fetchGameDropsStreams(camp.game.name, 25)
            }
        }.getOrElse { e ->
            addLog("warn", "라이브 채널 조회 실패 (${camp.game.name}): ${e.message}")
            emptyList()
        }

        val ranked = DropLogic.rankEligibleChannels(
            candidates,
            camp,
            settingsSnap,
            cdSnap,
            System.currentTimeMillis(),
        )
        var chosen: LiveChannel? = null
        var fallback: LiveChannel? = null

        for (cand in ranked.take(6)) {
            if (miningRunId.get() != runId) return false
            val check = runCatching { client.fetchChannelLiveAndCampaigns(cand.login, authTok) }.getOrNull()
                ?: continue
            val live = check.channel
            if (live == null) {
                cooldowns[cand.login.lowercase()] = System.currentTimeMillis() + 10L * 60_000L
                continue
            }
            val effective = if (cand.fromDropsDirectory) live.copy(fromDropsDirectory = true) else live
            if (DropLogic.isWatchdogChannelValid(effective, camp, settingsSnap)) {
                if (check.campaigns.any { (it["id"]?.toString()?.trim('"')) == camp.id }) {
                    chosen = effective
                    break
                }
                if (fallback == null) fallback = effective
            }
        }
        chosen = chosen ?: fallback

        if (chosen == null) {
            synchronized(stateLock) {
                if (miningRunId.get() != runId) return false
                miner = miner.copy(
                    phase = MinerPhase.WAITING_FOR_CAMPAIGN,
                    activeChannel = null,
                    hlsStatus = null,
                    beaconStatus = null,
                    statusText = "[${camp.game.displayName}] 현재 검증된 Drops 활성 방송이 없습니다.",
                )
            }
            emitSnapshot()
            return true
        }

        synchronized(stateLock) {
            if (miningRunId.get() != runId) return false
            miner = miner.copy(
                phase = MinerPhase.WATCHING,
                activeChannel = chosen,
                hlsStatus = null,
                beaconStatus = null,
                stalledCycles = 0,
                statusText = "${chosen.displayName} 적립 중 · ${drop.name} (${drop.currentMinutesWatched}/${drop.requiredMinutesWatched}분)",
            )
        }
        addLog("success", "채널 연결: ${chosen.displayName} (${camp.game.displayName} · 시청자 ${"%,d".format(chosen.viewersCount)}명) → ${drop.name}")
        emitSnapshot()
        return true
    }

    private data class PickContext(
        val target: Pair<DropCampaign, com.autodrops.android.model.TimeBasedDrop>?,
        val activeCh: LiveChannel?,
        val curPhase: MinerPhase,
        val curCampId: String?,
        val probeGame: String?,
        val probeStartedAtMs: Long,
        val settingsSnap: AppSettings,
        val cdSnap: Map<String, Long>,
        val authTok: String?,
    )

    private suspend fun fetchVariantWithRefresh(login: String): String? {
        refreshTokenIfNeeded(force = false)
        var tok = synchronized(stateLock) { accessToken }
        for (attempt in 0..1) {
            try {
                return client.fetchHlsVariantUrl(login, tok)
            } catch (e: TwitchAuthException) {
                if (attempt == 0 && refreshTokenIfNeeded(force = true, failedToken = tok)) {
                    tok = synchronized(stateLock) { accessToken }
                    continue
                }
                throw e
            }
        }
        return null
    }

    private suspend fun runMiningLoop(runId: Int) {
        var variantUrl: String? = null
        var variantFetchedAt = 0L
        var lastHlsAt = 0L
        var lastBeaconAt = 0L
        var lastSessionAt = 0L
        var lastWatchdogAt = 0L
        var lastSyncAt = 0L
        var syncCycle = 0
        var lastProgressKey: String? = null
        var lastProgressMin = -1
        var lastProgressAt = monotonicNowMs()
        var errBackoffMs = 5_000L

        fun isActive(): Boolean = miningRunId.get() == runId

        try {
            runCatching {
                syncNow(quick = false, claimAfter = false, waitForLock = true)
                claimReadyDrops(runId)
                if (pickChannelForTarget(keepCurrent = false, runId = runId)) {
                    variantUrl = null
                    variantFetchedAt = 0L
                    lastHlsAt = 0L
                    lastBeaconAt = 0L
                    lastProgressKey = null
                    lastProgressMin = -1
                    lastProgressAt = monotonicNowMs()
                }
            }.onFailure { e ->
                addLog("warn", "초기 동기화 오류 (자동 재시도): ${e.message}")
            }
            lastSyncAt = monotonicNowMs()

            while (isActive()) {
                try {
                    if (!hasLiveInternetNetwork()) {
                        delay(4_000L)
                        continue
                    }
                    val now = monotonicNowMs()
                    val (syncIntervalSec, phase, ch, curCampId, curDropId, userId, settingsSnap) =
                        synchronized(stateLock) {
                            LoopSnap(
                                settings.syncIntervalSec.coerceAtLeast(30),
                                miner.phase,
                                miner.activeChannel,
                                miner.currentCampaignId,
                                miner.currentDropId,
                                user?.id ?: "",
                                settings,
                            )
                        }

                    // 1) Periodic Inventory Sync & Auto-Claim
                    val waitMs = (if (phase == MinerPhase.WAITING_FOR_CAMPAIGN) 300 else syncIntervalSec) * 1000L
                    if (now - lastSyncAt >= waitMs) {
                        val wallNow = System.currentTimeMillis()
                        cooldowns.entries.removeIf { it.value <= wallNow }
                        syncCycle += 1
                        val isFull = (phase == MinerPhase.WAITING_FOR_CAMPAIGN) ||
                            (phase != MinerPhase.PROBING && syncCycle % 5 == 0)
                        val syncOk = syncNow(quick = !isFull, claimAfter = false)
                        lastSyncAt = monotonicNowMs()
                        claimReadyDrops(runId)
                        if (!isActive()) break

                        if (syncOk && phase == MinerPhase.WATCHING && curCampId != null && curDropId != null && ch != null) {
                            val curDrop = synchronized(stateLock) {
                                campaigns.firstOrNull { it.id == curCampId }?.drops?.firstOrNull { it.id == curDropId }
                            }
                            if (curDrop != null) {
                                val pk = "$curCampId:$curDropId"
                                if (lastProgressKey == pk) {
                                    if (curDrop.currentMinutesWatched > lastProgressMin) {
                                        lastProgressMin = curDrop.currentMinutesWatched
                                        lastProgressAt = monotonicNowMs()
                                        synchronized(stateLock) {
                                            if (isActive()) miner = miner.copy(stalledCycles = 0)
                                        }
                                    } else {
                                        val stalled = synchronized(stateLock) {
                                            val next = miner.stalledCycles + 1
                                            if (isActive()) miner = miner.copy(stalledCycles = next)
                                            next
                                        }
                                        val elapsed = monotonicNowMs() - lastProgressAt
                                        if (stalled >= 5 && elapsed >= 6L * 60_000L) {
                                            cooldowns[ch.login.lowercase()] = System.currentTimeMillis() + 15L * 60_000L
                                            addLog("warn", "${ch.login} ${elapsed / 60_000L}분(${stalled}회) 진행도 미증가 — 15분 쿨다운 후 전환")
                                            if (pickChannelForTarget(keepCurrent = false, runId = runId)) {
                                                variantUrl = null
                                                variantFetchedAt = 0L
                                                lastHlsAt = 0L
                                                lastBeaconAt = 0L
                                                lastProgressAt = monotonicNowMs()
                                            }
                                            delay(2_000L)
                                            continue
                                        }
                                    }
                                } else {
                                    lastProgressKey = pk
                                    lastProgressMin = curDrop.currentMinutesWatched
                                    lastProgressAt = monotonicNowMs()
                                    synchronized(stateLock) {
                                        if (isActive()) miner = miner.copy(stalledCycles = 0)
                                    }
                                }
                            }
                        }

                        if (pickChannelForTarget(keepCurrent = true, runId = runId)) {
                            variantUrl = null
                            variantFetchedAt = 0L
                            lastHlsAt = 0L
                            lastBeaconAt = 0L
                            lastProgressKey = null
                            lastProgressMin = -1
                            lastProgressAt = monotonicNowMs()
                        }
                    }

                    if (!isActive()) break

                    // 2) Channel Watchdog (30s)
                    if ((phase == MinerPhase.WATCHING || phase == MinerPhase.PROBING) && ch != null && (now - lastWatchdogAt >= 30_000L)) {
                        lastWatchdogAt = now
                        runCatching {
                            if (phase == MinerPhase.PROBING) {
                                val (pGame, pStarted) = synchronized(stateLock) { probeGame to probeStartedAtMs }
                                if (pGame == null || (System.currentTimeMillis() - pStarted) >= PROBE_DURATION_MS) {
                                    if (pickChannelForTarget(keepCurrent = false, runId = runId)) {
                                        variantUrl = null
                                        variantFetchedAt = 0L
                                        lastHlsAt = 0L
                                        lastBeaconAt = 0L
                                        lastSessionAt = 0L
                                        lastProgressAt = monotonicNowMs()
                                    }
                                    return@runCatching
                                }
                                val tok = synchronized(stateLock) { accessToken }
                                val check = client.fetchChannelLiveAndCampaigns(ch.login, tok)
                                val live = check.channel
                                val blocked = settingsSnap.blockedChannels.map { it.lowercase() }.toSet()
                                val validProbe = live != null &&
                                    live.login.lowercase() !in blocked &&
                                    DropLogic.normalizeGameName(live.gameName) == DropLogic.normalizeGameName(pGame)
                                if (!validProbe) {
                                    cooldowns[ch.login.lowercase()] = System.currentTimeMillis() + 10L * 60_000L
                                    if (pickChannelForTarget(keepCurrent = false, runId = runId)) {
                                        variantUrl = null
                                        variantFetchedAt = 0L
                                        lastHlsAt = 0L
                                        lastBeaconAt = 0L
                                        lastSessionAt = 0L
                                        lastProgressAt = monotonicNowMs()
                                    }
                                } else {
                                    val updated = if (ch.fromDropsDirectory) live.copy(fromDropsDirectory = true) else live
                                    synchronized(stateLock) {
                                        if (isActive()) miner = miner.copy(activeChannel = updated)
                                    }
                                    emitSnapshot()
                                }
                            } else {
                                val tok = synchronized(stateLock) { accessToken }
                                val check = client.fetchChannelLiveAndCampaigns(ch.login, tok)
                                val live = check.channel?.let {
                                    if (ch.fromDropsDirectory) it.copy(fromDropsDirectory = true) else it
                                }
                                val camp = synchronized(stateLock) { campaigns.firstOrNull { it.id == curCampId } }
                                if (!DropLogic.isWatchdogChannelValid(live, camp, settingsSnap)) {
                                    cooldowns[ch.login.lowercase()] = System.currentTimeMillis() + 10L * 60_000L
                                    addLog("warn", "${ch.login} 오프라인/게임 변경/Drops 비활성 감지 — 채널 전환")
                                    if (pickChannelForTarget(keepCurrent = false, runId = runId)) {
                                        variantUrl = null
                                        variantFetchedAt = 0L
                                        lastHlsAt = 0L
                                        lastBeaconAt = 0L
                                        lastSessionAt = 0L
                                        lastProgressAt = monotonicNowMs()
                                    }
                                } else if (live != null) {
                                    synchronized(stateLock) {
                                        if (isActive()) miner = miner.copy(activeChannel = live)
                                    }
                                    emitSnapshot()
                                }
                            }
                        }
                    }

                    if (!isActive()) break

                    // 3) Multi-chunk 160p30 HLS HEAD Heartbeat (every 20s)
                    if ((phase == MinerPhase.WATCHING || phase == MinerPhase.PROBING) && ch != null && (now - lastHlsAt >= 20_000L)) {
                        lastHlsAt = now
                        try {
                            if (variantUrl == null || (now - variantFetchedAt >= 15L * 60_000L)) {
                                val vUrl = fetchVariantWithRefresh(ch.login)
                                if (vUrl != null) {
                                    variantUrl = vUrl
                                    variantFetchedAt = now
                                } else {
                                    variantUrl = null
                                    synchronized(stateLock) {
                                        if (isActive()) miner = miner.copy(hlsStatus = "NO_STREAM")
                                    }
                                    addLog("warn", "HLS 재생목록을 가져오지 못했습니다 (${ch.login})")
                                    emitSnapshot()
                                }
                            }
                            val curVar = variantUrl
                            if (curVar != null) {
                                var res = client.sendHlsHeadHeartbeat(curVar)
                                if (!res.ok) {
                                    val vUrl = fetchVariantWithRefresh(ch.login)
                                    if (vUrl != null) {
                                        variantUrl = vUrl
                                        variantFetchedAt = now
                                        res = client.sendHlsHeadHeartbeat(vUrl)
                                    } else {
                                        variantUrl = null
                                    }
                                }
                                synchronized(stateLock) {
                                    if (isActive()) {
                                        val statusLabel = if (res.totalCount > 0) {
                                            "HTTP ${res.status} (${res.okCount}/${res.totalCount})"
                                        } else if (res.status > 0) {
                                            "HTTP ${res.status}"
                                        } else {
                                            "FAIL"
                                        }
                                        miner = miner.copy(
                                            hlsHeartbeatAt = if (res.ok) Instant.now().toString() else miner.hlsHeartbeatAt,
                                            hlsStatus = statusLabel,
                                        )
                                    }
                                }
                                if (!res.ok && res.okCount == 0 && !res.errorDetail.isNullOrBlank()) {
                                    addLog("warn", "HLS HEAD 세그먼트 전송 실패 (${ch.login}): ${res.errorDetail}")
                                }
                                emitSnapshot()
                            }
                        } catch (e: Exception) {
                            variantUrl = null
                            synchronized(stateLock) {
                                if (isActive()) miner = miner.copy(hlsStatus = "ERR")
                            }
                            addLog("warn", "HLS HEAD 하트비트 오류: ${e.message}")
                            emitSnapshot()
                        }
                    }

                    if (!isActive()) break

                    // 4) Minute-Watched GQL sendSpadeEvents + Beacon (every 59s)
                    if ((phase == MinerPhase.WATCHING || phase == MinerPhase.PROBING) && ch != null && (now - lastBeaconAt >= 59_000L)) {
                        lastBeaconAt = now
                        var effectiveUserId = userId
                        if (effectiveUserId.isBlank() && !synchronized(stateLock) { accessToken.isNullOrBlank() }) {
                            runCatching { ensureValidToken() }
                            effectiveUserId = synchronized(stateLock) { user?.id ?: "" }
                        }
                        if (effectiveUserId.isBlank() || ch.streamId.isBlank() || ch.id.isBlank()) {
                            synchronized(stateLock) {
                                if (isActive()) miner = miner.copy(beaconStatus = "NO_IDS")
                            }
                            addLog("warn", "Beacon 전송 생략: 필수 ID 누락 (${ch.login})")
                            emitSnapshot()
                        } else {
                            try {
                                refreshTokenIfNeeded(force = false)
                                val tok = synchronized(stateLock) { accessToken }
                                val res = client.sendMinuteWatchedBeacon(
                                    login = ch.login,
                                    streamId = ch.streamId,
                                    broadcasterId = ch.id,
                                    userId = effectiveUserId,
                                    gameName = ch.gameName,
                                    gameId = ch.gameId,
                                    token = tok,
                                )
                                synchronized(stateLock) {
                                    if (isActive()) {
                                        miner = miner.copy(
                                            beaconHeartbeatAt = if (res.ok) Instant.now().toString() else miner.beaconHeartbeatAt,
                                            beaconStatus = res.label.ifBlank { "HTTP ${res.status}" },
                                        )
                                    }
                                }
                                if (!res.ok) {
                                    addLog("warn", "Beacon 응답 비정상: ${res.label} (HTTP ${res.status})")
                                }
                                emitSnapshot()
                            } catch (e: TwitchAuthException) {
                                refreshTokenIfNeeded(force = true, failedToken = synchronized(stateLock) { accessToken })
                            } catch (e: Exception) {
                                synchronized(stateLock) {
                                    if (isActive()) miner = miner.copy(beaconStatus = "ERR")
                                }
                                addLog("warn", "Beacon 하트비트 오류: ${e.message}")
                                emitSnapshot()
                            }
                        }
                    }

                    if (!isActive()) break

                    // 5) Real-time dropCurrentSession poll (every 30s)
                    if ((phase == MinerPhase.WATCHING || phase == MinerPhase.PROBING) && ch != null && (now - lastSessionAt >= 30_000L)) {
                        lastSessionAt = now
                        try {
                            val tok = synchronized(stateLock) { accessToken }
                            if (!tok.isNullOrBlank() && ch.id.isNotBlank()) {
                                val sess = client.fetchCurrentDropSession(tok, ch.id)
                                if (sess != null) {
                                    observedDropMinutes.merge(sess.dropID, sess.currentMinutesWatched, ::maxOf)
                                    var triggerSync = false
                                    var loggedMsg: String? = null
                                    var matchedAny = false
                                    synchronized(stateLock) {
                                        if (isActive()) {
                                            val activeDropId = miner.currentDropId
                                            campaigns = campaigns.map { c ->
                                                if (c.status != "ACTIVE") return@map c
                                                var campChanged = false
                                                val newDrops = c.drops.map { d ->
                                                    if (d.id != sess.dropID) {
                                                        d
                                                    } else {
                                                        matchedAny = true
                                                        if (sess.currentMinutesWatched <= d.currentMinutesWatched) {
                                                            d
                                                        } else {
                                                            val prevM = d.currentMinutesWatched
                                                            val reqM = d.requiredMinutesWatched
                                                            campChanged = true
                                                            lastProgressMin = sess.currentMinutesWatched
                                                            lastProgressKey = "${c.id}:${d.id}"
                                                            lastProgressAt = monotonicNowMs()
                                                            if (d.id == activeDropId) {
                                                                miner = miner.copy(
                                                                    stalledCycles = 0,
                                                                    statusText = "${ch.displayName} 적립 중 · ${d.name} (${sess.currentMinutesWatched}/${reqM}분)",
                                                                )
                                                            }
                                                            if (prevM < reqM || d.id == activeDropId) {
                                                                loggedMsg = "실시간 진행도 상승: ${d.name} (${sess.currentMinutesWatched}/${reqM}분)"
                                                            }
                                                            if (reqM > 0 && prevM < reqM && reqM <= sess.currentMinutesWatched) {
                                                                triggerSync = true
                                                            }
                                                            d.copy(
                                                                currentMinutesWatched = sess.currentMinutesWatched,
                                                                isClaimable = !d.dropInstanceID.isNullOrBlank() &&
                                                                    !d.isClaimed &&
                                                                    d.isWatchable &&
                                                                    sess.currentMinutesWatched >= reqM,
                                                            )
                                                        }
                                                    }
                                                }
                                                if (campChanged) c.copy(drops = newDrops) else c
                                            }
                                            if (!matchedAny) {
                                                triggerSync = true
                                                loggedMsg = "신규 드롭스 세션 감지 — 인벤토리 즉시 동기화"
                                            }
                                        }
                                    }
                                    if (loggedMsg != null) {
                                        addLog("success", loggedMsg)
                                        emitSnapshot()
                                    }
                                    if (triggerSync) {
                                        lastSyncAt = 0L
                                    }
                                }
                            }
                        } catch (e: TwitchAuthException) {
                            refreshTokenIfNeeded(force = true, failedToken = synchronized(stateLock) { accessToken })
                        } catch (_: Exception) {
                        }
                    }

                    errBackoffMs = 5_000L
                    delay(2_000L)
                } catch (e: kotlinx.coroutines.CancellationException) {
                    throw e
                } catch (e: Exception) {
                    addLog("error", "파밍 루프 예외 (${errBackoffMs / 1000L}초 후 복구): ${e.message}")
                    delay(errBackoffMs)
                    errBackoffMs = minOf(30_000L, errBackoffMs * 2L)
                }
            }
        } finally {
            synchronized(stateLock) {
                if (miningRunId.get() == runId && miner.running) {
                    miner = miner.copy(running = false, phase = MinerPhase.IDLE)
                }
            }
            emitSnapshot()
        }
    }

    private data class LoopSnap(
        val syncIntervalSec: Int,
        val phase: MinerPhase,
        val ch: LiveChannel?,
        val curCampId: String?,
        val curDropId: String?,
        val userId: String,
        val settingsSnap: AppSettings,
    )

    fun updateSettings(transform: (AppSettings) -> AppSettings) {
        synchronized(stateLock) {
            val prevGames = DropLogic.getWatchedGames(settings).map { DropLogic.normalizeGameName(it) }.toSet()
            settings = DropLogic.sanitizeSettings(transform(settings))
            val nextGames = DropLogic.getWatchedGames(settings).map { DropLogic.normalizeGameName(it) }.toSet()
            (nextGames - prevGames).forEach { probeCooldowns.remove(it) }
        }
        persistState()
        emitSnapshot()
    }

    fun toggleCampaign(campaignId: String, enabled: Boolean) {
        updateSettings { cur ->
            val en = cur.enabledCampaignIds.toMutableSet()
            val dis = cur.disabledCampaignIds.toMutableSet()
            if (enabled) {
                en.add(campaignId)
                dis.remove(campaignId)
            } else {
                en.remove(campaignId)
                dis.add(campaignId)
            }
            cur.copy(enabledCampaignIds = en.toList(), disabledCampaignIds = dis.toList())
        }
    }

    fun moveCampaignPriority(campaignId: String, direction: Int) {
        synchronized(stateLock) {
            val order = settings.campaignPriorityOrder.toMutableList()
            if (order.isEmpty()) order.addAll(campaigns.map { it.id })
            campaigns.forEach { if (it.id !in order) order.add(it.id) }
            val idx = order.indexOf(campaignId)
            if (idx < 0) return
            val targetIdx = idx + direction
            if (targetIdx !in order.indices) return
            order.removeAt(idx)
            order.add(targetIdx, campaignId)
            settings = settings.copy(campaignPriorityOrder = order)
            campaigns = DropLogic.sortCampaigns(campaigns, order)
        }
        persistState()
        emitSnapshot()
    }

    fun prioritizeTarkovOnly() {
        synchronized(stateLock) {
            val tarkovIds = campaigns.filter { DropLogic.isTarkovGame(it.game.name) }.map { it.id }
            val otherIds = campaigns.filterNot { DropLogic.isTarkovGame(it.game.name) }.map { it.id }
            val order = tarkovIds + otherIds
            settings = settings.copy(
                tarkovWatchlistAutoStart = true,
                enabledGameNames = listOf("Escape from Tarkov"),
                enabledCampaignIds = tarkovIds,
                disabledCampaignIds = otherIds,
                campaignPriorityOrder = order,
            )
            campaigns = DropLogic.sortCampaigns(campaigns, order)
        }
        persistState()
        addLog("success", "Escape from Tarkov 드롭스만 우선 파밍하도록 정렬했습니다.")
        emitSnapshot()
    }

    fun shutdown() {
        stopMining()
        if (connectivityRegistered) {
            runCatching { connectivityManager?.unregisterNetworkCallback(networkCallback) }
            connectivityRegistered = false
        }
        client.shutdown()
    }

    companion object {
        private const val TOKEN_REFRESH_MARGIN_SEC = 300L
        private const val MAX_CLAIM_RETRIES = 5
        private const val PROBE_DURATION_MS = 180_000L
        private const val PROBE_COOLDOWN_MS = 1_200_000L
    }
}
