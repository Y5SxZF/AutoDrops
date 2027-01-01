package com.autodrops.android.network

import com.autodrops.android.domain.DropLogic
import com.autodrops.android.model.ClaimResult
import com.autodrops.android.model.GameEventDrop
import com.autodrops.android.model.LiveChannel
import com.autodrops.android.model.TwitchUser
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.ConnectionPool
import okhttp3.FormBody
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.ByteArrayOutputStream
import java.net.URI
import java.net.URLEncoder
import java.security.SecureRandom
import java.time.Instant
import java.util.Base64
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPOutputStream

class TwitchAuthException(message: String) : RuntimeException(message)

class DevicePollFatalException(message: String) : RuntimeException(message)

data class DeviceAuthStart(
    val deviceCode: String,
    val userCode: String,
    val verificationUri: String,
    val intervalSec: Int,
    val expiresAtMs: Long,
)

sealed class DevicePollResult {
    data object Pending : DevicePollResult()
    data object SlowDown : DevicePollResult()
    data object Expired : DevicePollResult()
    data class Denied(val message: String) : DevicePollResult()
    data class Success(
        val accessToken: String,
        val refreshToken: String?,
        val expiresInSec: Long?,
    ) : DevicePollResult()
}

data class TokenValidation(
    val userId: String?,
    val login: String?,
    val expiresInSec: Long?,
)

data class AccountRawBundle(
    val user: TwitchUser,
    val dashboard: List<JsonObject>,
    val inventoryInProgress: List<JsonObject>,
    val gameEventDrops: List<GameEventDrop>,
)

data class DropSessionInfo(
    val dropID: String,
    val currentMinutesWatched: Int,
    val channelID: String,
)

data class HlsHeartbeatResult(
    val ok: Boolean,
    val status: Int,
    val okCount: Int,
    val totalCount: Int,
    val errorDetail: String? = null,
)

data class BeaconHeartbeatResult(
    val ok: Boolean,
    val status: Int,
    val label: String,
)

data class ChannelCheckResult(
    val channel: LiveChannel?,
    val campaigns: List<JsonObject>,
)

class TwitchHeadlessClient(
    private val gqlUrl: String = DEFAULT_GQL_URL,
    private val deviceUrl: String = DEFAULT_DEVICE_URL,
    private val tokenUrl: String = DEFAULT_TOKEN_URL,
    private val validateUrl: String = DEFAULT_VALIDATE_URL,
    private val usherBaseUrl: String = DEFAULT_USHER_BASE_URL,
    private val wwwBaseUrl: String = DEFAULT_WWW_BASE_URL,
    private val defaultBeaconUrls: List<String> = DEFAULT_BEACON_URLS,
) {
    private val json = Json { ignoreUnknownKeys = true }
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()
    private val rng = SecureRandom()
    private val clientSessionId = randomHex(8)
    private val deviceId = randomHex(16)

    private val httpClient = OkHttpClient.Builder()
        .connectionPool(ConnectionPool(8, 5, TimeUnit.MINUTES))
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(14, TimeUnit.SECONDS)
        .writeTimeout(10, TimeUnit.SECONDS)
        .build()

    @Volatile
    private var beaconCacheUrls: List<String> = defaultBeaconUrls

    @Volatile
    private var beaconCacheAtMs: Long = 0L

    @Volatile
    private var beaconCacheTtlMs: Long = 0L

    @Volatile
    private var beaconFailures: Int = 0

    private fun randomHex(bytes: Int): String {
        val buf = ByteArray(bytes)
        rng.nextBytes(buf)
        return buf.joinToString("") { "%02x".format(it) }
    }

    private fun JsonObject.str(key: String): String? =
        (this[key] as? JsonPrimitive)?.contentOrNull

    private fun JsonObject.obj(key: String): JsonObject? = this[key] as? JsonObject

    private fun JsonObject.arr(key: String): JsonArray? = this[key] as? JsonArray

    private fun mapGameEventDrops(arr: JsonArray?): List<GameEventDrop> {
        if (arr == null) return emptyList()
        return arr.mapNotNull { el ->
            val g = el as? JsonObject ?: return@mapNotNull null
            val gid = g.str("id") ?: return@mapNotNull null
            val game = g.obj("game")
            GameEventDrop(
                id = gid,
                name = g.str("name") ?: "Reward",
                imageUrl = g.str("imageURL") ?: "",
                lastAwardedAt = g.str("lastAwardedAt"),
                totalCount = (g["totalCount"] as? JsonPrimitive)?.intOrNull ?: 1,
                gameName = game?.str("displayName") ?: game?.str("name") ?: "",
            )
        }
    }

    private fun executeText(request: Request): Pair<Int, String> {
        httpClient.newCall(request).execute().use { resp ->
            val code = resp.code
            val body = if (request.method == "HEAD") "" else (resp.body?.string() ?: "")
            return code to body
        }
    }

    fun startDeviceAuth(): DeviceAuthStart {
        val body = FormBody.Builder()
            .add("client_id", TWITCH_TV_CLIENT_ID)
            .add("scopes", "")
            .build()
        val req = Request.Builder()
            .url(deviceUrl)
            .header("User-Agent", BROWSER_UA)
            .post(body)
            .build()
        val (status, text) = executeText(req)
        if (status != 200) {
            throw RuntimeException("Twitch 기기 인증 실패 (HTTP $status): ${text.take(200)}")
        }
        val obj = json.parseToJsonElement(text).jsonObject
        val expiresIn = (obj["expires_in"] as? JsonPrimitive)?.contentOrNull?.toLongOrNull() ?: 1800L
        return DeviceAuthStart(
            deviceCode = obj.str("device_code") ?: throw RuntimeException("Missing device_code"),
            userCode = obj.str("user_code") ?: throw RuntimeException("Missing user_code"),
            verificationUri = obj.str("verification_uri") ?: "https://www.twitch.tv/activate",
            intervalSec = maxOf(3, (obj["interval"] as? JsonPrimitive)?.intOrNull ?: 5),
            expiresAtMs = System.currentTimeMillis() + expiresIn * 1000L,
        )
    }

    fun pollDeviceAuth(deviceCode: String): DevicePollResult {
        val body = FormBody.Builder()
            .add("client_id", TWITCH_TV_CLIENT_ID)
            .add("device_code", deviceCode)
            .add("grant_type", "urn:ietf:params:oauth:grant-type:device_code")
            .build()
        val req = Request.Builder()
            .url(tokenUrl)
            .header("User-Agent", BROWSER_UA)
            .post(body)
            .build()
        val (status, text) = executeText(req)
        if (status == 200) {
            val obj = json.parseToJsonElement(text).jsonObject
            return DevicePollResult.Success(
                accessToken = obj.str("access_token") ?: throw RuntimeException("Missing access_token"),
                refreshToken = obj.str("refresh_token"),
                expiresInSec = (obj["expires_in"] as? JsonPrimitive)?.contentOrNull?.toLongOrNull(),
            )
        }
        if (status == 429) return DevicePollResult.SlowDown
        if (status == 400) {
            val lower = text.lowercase()
            if ("authorization_pending" in lower) return DevicePollResult.Pending
            if ("slow_down" in lower) return DevicePollResult.SlowDown
            if ("expired" in lower || "invalid device" in lower) return DevicePollResult.Expired
            if ("access_denied" in lower) {
                return DevicePollResult.Denied("사용자가 Twitch 기기 승인을 거부했습니다.")
            }
            throw DevicePollFatalException("Device poll HTTP $status: ${text.take(180)}")
        }
        if (status == 401 || status == 403 || status in 400..499) {
            throw DevicePollFatalException("Device poll HTTP $status: ${text.take(180)}")
        }
        throw RuntimeException("Device poll HTTP $status: ${text.take(180)}")
    }

    fun refreshOAuthToken(refreshToken: String): DevicePollResult.Success? {
        val body = FormBody.Builder()
            .add("client_id", TWITCH_TV_CLIENT_ID)
            .add("grant_type", "refresh_token")
            .add("refresh_token", refreshToken)
            .build()
        val req = Request.Builder()
            .url(tokenUrl)
            .header("User-Agent", BROWSER_UA)
            .post(body)
            .build()
        val (status, text) = executeText(req)
        if (status == 200) {
            val obj = json.parseToJsonElement(text).jsonObject
            val at = obj.str("access_token") ?: return null
            return DevicePollResult.Success(
                accessToken = at,
                refreshToken = obj.str("refresh_token"),
                expiresInSec = (obj["expires_in"] as? JsonPrimitive)?.contentOrNull?.toLongOrNull(),
            )
        }
        if (status == 400 || status == 401 || status == 403) return null
        throw RuntimeException("OAuth refresh HTTP $status: ${text.take(160)}")
    }

    fun validateToken(token: String): TokenValidation? {
        val req = Request.Builder()
            .url(validateUrl)
            .header("User-Agent", BROWSER_UA)
            .header("Authorization", "OAuth $token")
            .get()
            .build()
        val (status, text) = executeText(req)
        if (status == 200) {
            val obj = json.parseToJsonElement(text).jsonObject
            return TokenValidation(
                userId = obj.str("user_id"),
                login = obj.str("login"),
                expiresInSec = (obj["expires_in"] as? JsonPrimitive)?.contentOrNull?.toLongOrNull(),
            )
        }
        if (status == 401 || status == 403) return null
        throw RuntimeException("OAuth validate HTTP $status: ${text.take(160)}")
    }

    fun gql(
        query: String? = null,
        variables: JsonObject? = null,
        token: String? = null,
        bodyOverride: JsonObject? = null,
    ): JsonObject {
        val payload = bodyOverride ?: buildJsonObject {
            if (query != null) put("query", query)
            if (variables != null) put("variables", variables)
        }
        val reqBuilder = Request.Builder()
            .url(gqlUrl)
            .header("User-Agent", BROWSER_UA)
            .header("Client-Id", TWITCH_TV_CLIENT_ID)
            .header("Client-Session-Id", clientSessionId)
            .header("X-Device-Id", deviceId)
            .header("Origin", TWITCH_TV_ORIGIN)
            .header("Referer", TWITCH_TV_ORIGIN)
            .post(payload.toString().toRequestBody(jsonMediaType))
        if (!token.isNullOrBlank()) {
            reqBuilder.header("Authorization", "OAuth $token")
        }
        val (status, text) = executeText(reqBuilder.build())
        if (status == 401) {
            throw TwitchAuthException("GQL HTTP 401: ${text.take(180)}")
        }
        if (status != 200) {
            throw RuntimeException("GQL HTTP $status: ${text.take(180)}")
        }
        val parsed = json.parseToJsonElement(text).jsonObject
        val errs = parsed.arr("errors")
        if (!token.isNullOrBlank() && errs != null) {
            for (err in errs) {
                val msg = (err as? JsonObject)?.str("message")?.lowercase() ?: ""
                if ("invalid oauth token" in msg || "unauthenticated" in msg || "unauthorized" in msg) {
                    throw TwitchAuthException("GQL auth error: ${msg.take(160)}")
                }
            }
        }
        return parsed
    }

    fun fetchGameDropsStreams(gameName: String, limit: Int = 25): List<LiveChannel> {
        val vars = buildJsonObject {
            put("name", gameName)
            put("first", limit)
        }
        val res = gql(GAME_DROPS_STREAMS_QUERY, vars)
        val game = res.obj("data")?.obj("game") ?: return emptyList()
        val edges = game.obj("streams")?.arr("edges") ?: return emptyList()
        val gameId = game.str("id") ?: ""
        val displayGame = game.str("displayName") ?: game.str("name") ?: gameName

        return edges.mapNotNull { edge ->
            val node = (edge as? JsonObject)?.obj("node") ?: return@mapNotNull null
            val bc = node.obj("broadcaster") ?: return@mapNotNull null
            val login = bc.str("login")?.lowercase() ?: return@mapNotNull null
            LiveChannel(
                id = bc.str("id") ?: "",
                streamId = node.str("id") ?: "",
                login = login,
                displayName = bc.str("displayName") ?: login,
                title = node.str("title") ?: "",
                viewersCount = (node["viewersCount"] as? JsonPrimitive)?.intOrNull ?: 0,
                gameId = gameId,
                gameName = displayGame,
                dropsEnabled = true,
                fromDropsDirectory = true,
            )
        }
    }

    fun fetchUsersLiveStatus(userIds: List<String>): List<LiveChannel> {
        val clean = userIds.filter { it.isNotBlank() }.distinct()
        if (clean.isEmpty()) return emptyList()
        val out = mutableListOf<LiveChannel>()
        clean.chunked(50).forEach { chunk ->
            val vars = buildJsonObject {
                put("ids", JsonArray(chunk.map { JsonPrimitive(it) }))
            }
            val res = gql(USERS_LIVE_STATUS_QUERY, vars)
            val users = res.obj("data")?.arr("users") ?: return@forEach
            for (el in users) {
                val u = el as? JsonObject ?: continue
                DropLogic.parseLiveChannel(u)?.let { out.add(it) }
            }
        }
        return out
    }

    fun fetchChannelLiveAndCampaigns(login: String, token: String? = null): ChannelCheckResult {
        val vars = buildJsonObject { put("login", login.lowercase()) }
        val useAuth = !token.isNullOrBlank()
        var res = gql(
            if (useAuth) CHANNEL_LIVE_AND_DROPS_QUERY else CHANNEL_LIVE_AND_DROPS_PUBLIC_QUERY,
            vars,
            token = if (useAuth) token else null,
        )
        var data = res.obj("data")
        if (useAuth && data?.obj("channel")?.arr("viewerDropCampaigns") == null && res.arr("errors") != null) {
            res = gql(CHANNEL_LIVE_AND_DROPS_PUBLIC_QUERY, vars, token = null)
            data = res.obj("data")
        }
        val finalData = data ?: return ChannelCheckResult(null, emptyList())
        val rawCamps = finalData.obj("channel")?.arr("viewerDropCampaigns")
        val campObjects = rawCamps?.mapNotNull { it as? JsonObject }.orEmpty()
        val live = finalData.obj("user")?.let { DropLogic.parseLiveChannel(it, rawCamps) }
        return ChannelCheckResult(live, campObjects)
    }

    fun fetchGamePreview(
        gameName: String,
        token: String? = null,
        limit: Int = 20,
    ): Pair<List<JsonObject>, List<LiveChannel>> {
        val streams = fetchGameDropsStreams(gameName, limit)
        val targetNorm = DropLogic.normalizeGameName(gameName)
        val camps = mutableListOf<JsonObject>()
        val seenIds = mutableSetOf<String>()
        streams.take(3).forEach { ch ->
            runCatching {
                fetchChannelLiveAndCampaigns(ch.login, token = token).campaigns.forEach { c ->
                    val cid = c.str("id") ?: return@forEach
                    if (cid in seenIds) return@forEach
                    val gObj = c.obj("game") ?: return@forEach
                    val cGnorm = DropLogic.normalizeGameName(gObj.str("name") ?: gObj.str("displayName"))
                    if (cGnorm.isEmpty() || cGnorm != targetNorm) return@forEach
                    seenIds.add(cid)
                    camps.add(c)
                }
            }
        }
        return camps to streams
    }

    fun fetchPublicTarkovPreview(token: String? = null): Pair<List<JsonObject>, List<LiveChannel>> =
        fetchGamePreview("Escape from Tarkov", token = token, limit = 20)

    fun fetchAccountFull(token: String): AccountRawBundle {
        val res = gql(ACCOUNT_FULL_QUERY, token = token)
        val cu = res.obj("data")?.obj("currentUser")
            ?: throw TwitchAuthException("currentUser가 null입니다. 토큰이 만료되었을 수 있습니다.")
        val user = DropLogic.extractUserFromGqlObject(cu)
            ?: throw TwitchAuthException("currentUser 정보가 불완전합니다.")
        val inv = cu.obj("inventory")
        return AccountRawBundle(
            user = user,
            dashboard = cu.arr("dropCampaigns")?.mapNotNull { it as? JsonObject }.orEmpty(),
            inventoryInProgress = inv?.arr("dropCampaignsInProgress")?.mapNotNull { it as? JsonObject }.orEmpty(),
            gameEventDrops = mapGameEventDrops(inv?.arr("gameEventDrops")),
        )
    }

    fun fetchInventoryOnly(token: String): Triple<TwitchUser, List<JsonObject>, List<GameEventDrop>> {
        val res = gql(INVENTORY_ONLY_QUERY, token = token)
        val cu = res.obj("data")?.obj("currentUser")
            ?: throw TwitchAuthException("currentUser가 null입니다.")
        val user = DropLogic.extractUserFromGqlObject(cu)
            ?: throw TwitchAuthException("currentUser 정보가 불완전합니다.")
        val inv = cu.obj("inventory")
        return Triple(
            user,
            inv?.arr("dropCampaignsInProgress")?.mapNotNull { it as? JsonObject }.orEmpty(),
            mapGameEventDrops(inv?.arr("gameEventDrops")),
        )
    }

    fun fetchCampaignDetail(token: String, login: String, campaignId: String): JsonObject? {
        val vars = buildJsonObject {
            put("login", login)
            put("campaignId", campaignId)
        }
        val res = gql(CAMPAIGN_DETAILS_QUERY, vars, token = token)
        return res.obj("data")?.obj("user")?.obj("dropCampaign")?.takeIf { it.str("id") != null }
    }

    fun claimDrop(token: String, dropInstanceID: String): ClaimResult {
        var res: JsonObject? = try {
            val persistedBody = buildJsonObject {
                put("operationName", "DropsPage_ClaimDropRewards")
                put(
                    "variables",
                    buildJsonObject {
                        put("input", buildJsonObject { put("dropInstanceID", dropInstanceID) })
                    },
                )
                put(
                    "extensions",
                    buildJsonObject {
                        put(
                            "persistedQuery",
                            buildJsonObject {
                                put("version", 1)
                                put("sha256Hash", CLAIM_DROP_PERSISTED_HASH)
                            },
                        )
                    },
                )
            }
            gql(token = token, bodyOverride = persistedBody)
        } catch (e: TwitchAuthException) {
            throw e
        } catch (_: Exception) {
            null
        }

        var status = res?.obj("data")?.obj("claimDropRewards")?.str("status")
        val errsStr = res?.arr("errors")?.toString()?.lowercase() ?: ""
        if (status == null && (res == null || "persistedquerynotfound" in errsStr || "error" in errsStr)) {
            val vars = buildJsonObject {
                put("input", buildJsonObject { put("dropInstanceID", dropInstanceID) })
            }
            res = gql(CLAIM_DROP_MUTATION, vars, token = token)
            status = res.obj("data")?.obj("claimDropRewards")?.str("status")
        }

        if (status == "ELIGIBLE_FOR_ALL") {
            return ClaimResult(ok = true, status = status, message = "드롭스 자동 수령 완료!")
        }
        if (status == "DROP_INSTANCE_ALREADY_CLAIMED") {
            return ClaimResult(
                ok = true,
                alreadyClaimed = true,
                status = status,
                message = "이미 수령된 보상입니다.",
            )
        }
        val errMsg = status ?: res?.arr("errors")?.toString()?.take(160) ?: "알 수 없는 응답"
        val permanent = status in setOf("NOT_ELIGIBLE", "DROP_INSTANCE_EXPIRED", "INVALID_DROP_INSTANCE")
        return ClaimResult(
            ok = false,
            permanent = permanent,
            status = status,
            message = "수령 실패: $errMsg",
        )
    }

    fun fetchCurrentDropSession(token: String, channelId: String): DropSessionInfo? {
        if (token.isBlank() || channelId.isBlank()) return null
        val vars = buildJsonObject { put("channelID", channelId) }
        val res = gql(DROP_CURRENT_SESSION_QUERY, vars, token = token)
        val sess = res.obj("data")?.obj("currentUser")?.obj("dropCurrentSession") ?: return null
        val dropId = sess.str("dropID") ?: return null
        val mins = (sess["currentMinutesWatched"] as? JsonPrimitive)?.intOrNull ?: 0
        val chId = sess.obj("channel")?.str("id") ?: channelId
        return DropSessionInfo(dropID = dropId, currentMinutesWatched = maxOf(0, mins), channelID = chId)
    }

    fun fetchHlsVariantUrl(login: String, token: String?): String? {
        val cleanLogin = login.lowercase()
        val vars = buildJsonObject { put("channelName", cleanLogin) }
        val res = gql(PLAYBACK_TOKEN_QUERY, vars, token = token)
        val pat = res.obj("data")?.obj("streamPlaybackAccessToken") ?: return null
        val tokVal = pat.str("value") ?: return null
        val sig = pat.str("signature") ?: return null

        // Do NOT pass allow_audio_only=true: selecting 160p30 video ensures Twitch counts Drops watch time
        val encodedLogin = URLEncoder.encode(cleanLogin, Charsets.UTF_8.name())
        val encodedSig = URLEncoder.encode(sig, Charsets.UTF_8.name())
        val encodedTok = URLEncoder.encode(tokVal, Charsets.UTF_8.name())
        val usherUrl = "${usherBaseUrl.trimEnd('/')}/$encodedLogin.m3u8?sig=$encodedSig&token=$encodedTok"

        val req = Request.Builder()
            .url(usherUrl)
            .header("User-Agent", BROWSER_UA)
            .get()
            .build()
        val (status, master) = executeText(req)
        if (status != 200) return null
        if (master.trimStart().startsWith("{") || master.trimStart().startsWith("[")) return null
        return DropLogic.parseHlsLowestVariant(master, usherUrl)
    }

    fun sendHlsHeadHeartbeat(variantUrl: String): HlsHeartbeatResult {
        val req = Request.Builder()
            .url(variantUrl)
            .header("User-Agent", BROWSER_UA)
            .get()
            .build()
        val (status, media) = executeText(req)
        if (status != 200) return HlsHeartbeatResult(false, status, 0, 0)
        val trimmedMedia = media.trimStart()
        if (!trimmedMedia.startsWith("#EXTM3U")) {
            val cleaned = trimmedMedia.replace(HLS_WRAPPED_URL_REGEX, "").trimStart()
            if (cleaned.startsWith("{") || cleaned.startsWith("[")) {
                return HlsHeartbeatResult(false, 0, 0, 0, "JSON error payload")
            }
        }
        val chunks = DropLogic.parseHlsAllSegments(media, variantUrl)
        if (chunks.isEmpty()) return HlsHeartbeatResult(false, 0, 0, 0)

        var okCount = 0
        var lastStatus = 0
        var lastError: String? = null
        for (segUrl in chunks) {
            var code = 0
            for (attempt in 0..1) {
                try {
                    val headReq = Request.Builder()
                        .url(segUrl)
                        .header("User-Agent", BROWSER_UA)
                        .head()
                        .build()
                    httpClient.newCall(headReq).execute().use { resp ->
                        code = resp.code
                    }
                    lastError = null
                    break
                } catch (e: Exception) {
                    code = 0
                    lastError = "${e.javaClass.simpleName}: ${e.message}"
                }
            }
            lastStatus = code
            if (code in 200..299) okCount += 1
        }
        return HlsHeartbeatResult(
            ok = chunks.isNotEmpty() && okCount == chunks.size,
            status = lastStatus,
            okCount = okCount,
            totalCount = chunks.size,
            errorDetail = if (okCount == 0) lastError else null,
        )
    }

    fun discoverBeaconUrls(login: String, force: Boolean = false): List<String> {
        val now = System.currentTimeMillis()
        if (!force && beaconCacheTtlMs > 0L && (now - beaconCacheAtMs) < beaconCacheTtlMs) {
            return beaconCacheUrls
        }
        val found = mutableListOf<String>()
        var foundLive = false
        runCatching {
            val encoded = URLEncoder.encode(login, Charsets.UTF_8.name())
            val req = Request.Builder()
                .url("${wwwBaseUrl.trimEnd('/')}/$encoded")
                .header("User-Agent", BROWSER_UA)
                .get()
                .build()
            val (st, html) = executeText(req)
            if (st == 200) {
                val cfgMatch = SETTINGS_JS_REGEX.find(html)
                if (cfgMatch != null) {
                    val sReq = Request.Builder()
                        .url(cfgMatch.value)
                        .header("User-Agent", BROWSER_UA)
                        .get()
                        .build()
                    val (st2, sJs) = executeText(sReq)
                    if (st2 == 200) {
                        for (bm in BEACON_URL_REGEX.findAll(sJs)) {
                            val cand = bm.groupValues[1]
                            if ("spade.twitch.tv" !in cand && cand !in found) {
                                found.add(cand)
                                foundLive = true
                            }
                        }
                    }
                }
            }
        }
        for (fb in defaultBeaconUrls) {
            if (fb !in found) found.add(fb)
        }
        beaconCacheUrls = found.toList()
        beaconCacheAtMs = System.currentTimeMillis()
        beaconCacheTtlMs = if (foundLive) BEACON_CACHE_OK_TTL_MS else BEACON_CACHE_FALLBACK_TTL_MS
        return beaconCacheUrls
    }

    fun sendMinuteWatchedBeacon(
        login: String,
        streamId: String,
        broadcasterId: String,
        userId: String,
        gameName: String = "",
        gameId: String = "",
        token: String? = null,
    ): BeaconHeartbeatResult {
        if (login.isBlank() || streamId.isBlank() || broadcasterId.isBlank() || userId.isBlank()) {
            return BeaconHeartbeatResult(false, 0, "")
        }
        val uidElement: JsonPrimitive = if (userId.all { it.isDigit() }) {
            JsonPrimitive(userId.toLong())
        } else {
            JsonPrimitive(userId)
        }
        val payloadArr = JsonArray(
            listOf(
                buildJsonObject {
                    put("event", "minute-watched")
                    put(
                        "properties",
                        buildJsonObject {
                            put("broadcast_id", streamId)
                            put("channel_id", broadcasterId)
                            put("channel", login.lowercase())
                            put("client_time", Instant.now().toString())
                            put("game", gameName)
                            put("game_id", gameId)
                            put("hidden", false)
                            put("is_live", true)
                            put("live", true)
                            put("location", "channel")
                            put("logged_in", true)
                            put("minutes_logged", 1)
                            put("muted", false)
                            put("player", "site")
                            put("user_id", uidElement)
                        },
                    )
                },
            ),
        )
        val minifiedBytes = payloadArr.toString().toByteArray(Charsets.UTF_8)

        var gqlOk = false
        var gqlStatus = 0
        if (!token.isNullOrBlank()) {
            try {
                val gzipped = gzipCompress(minifiedBytes)
                val g64 = Base64.getEncoder().encodeToString(gzipped)
                val vars = buildJsonObject {
                    put("input", buildJsonObject { put("data", g64) })
                }
                val gRes = gql(SEND_SPADE_EVENTS_MUTATION, vars, token = token)
                val sc = (gRes.obj("data")?.obj("sendSpadeEvents")?.get("statusCode") as? JsonPrimitive)?.intOrNull ?: 0
                gqlStatus = sc
                if (sc == 204) gqlOk = true
            } catch (e: TwitchAuthException) {
                throw e
            } catch (_: Exception) {
                gqlStatus = 0
            }
        }

        val b64 = Base64.getEncoder().encodeToString(minifiedBytes)
        val urls = discoverBeaconUrls(login)
        var beaconOk = false
        var beaconStatus = 0
        var lastUrl = urls.firstOrNull() ?: defaultBeaconUrls.first()
        for (url in urls) {
            lastUrl = url
            try {
                val form = FormBody.Builder().add("data", b64).build()
                val req = Request.Builder()
                    .url(url)
                    .header("User-Agent", BROWSER_UA)
                    .post(form)
                    .build()
                val (st, _) = executeText(req)
                beaconStatus = st
                if (st in 200..299) {
                    beaconOk = true
                    beaconFailures = 0
                    break
                }
            } catch (_: Exception) {
                continue
            }
        }

        if (!beaconOk) {
            beaconFailures += 1
            if (beaconFailures >= 3) {
                beaconCacheAtMs = 0L
                beaconCacheTtlMs = 0L
                beaconFailures = 0
            }
        }

        if (gqlOk && beaconOk) {
            return BeaconHeartbeatResult(true, 204, "gql:$gqlStatus+beacon:$beaconStatus")
        }
        if (gqlOk) {
            return BeaconHeartbeatResult(true, gqlStatus, "gql:$gqlStatus")
        }
        val hostShort = runCatching { URI(lastUrl).host }.getOrNull() ?: "beacon"
        return BeaconHeartbeatResult(beaconOk, beaconStatus, "$hostShort:$beaconStatus")
    }

    fun shutdown() {
        httpClient.connectionPool.evictAll()
    }

    private fun gzipCompress(data: ByteArray): ByteArray {
        val baos = ByteArrayOutputStream()
        GZIPOutputStream(baos).use { it.write(data) }
        return baos.toByteArray()
    }

    companion object {
        const val TWITCH_TV_CLIENT_ID = "ue6666qo983tsx6so1t0vnawi233wa"
        const val TWITCH_TV_ORIGIN = "https://android.tv.twitch.tv"
        const val CLAIM_DROP_PERSISTED_HASH =
            "a455deea71bdc9015b78eb49f4acfbce8baa7ccbedd28e549bb025bd0f751930"
        const val DEFAULT_GQL_URL = "https://gql.twitch.tv/gql"
        const val DEFAULT_DEVICE_URL = "https://id.twitch.tv/oauth2/device"
        const val DEFAULT_TOKEN_URL = "https://id.twitch.tv/oauth2/token"
        const val DEFAULT_VALIDATE_URL = "https://id.twitch.tv/oauth2/validate"
        const val DEFAULT_USHER_BASE_URL = "https://usher.ttvnw.net/api/channel/hls"
        const val DEFAULT_WWW_BASE_URL = "https://www.twitch.tv"
        val DEFAULT_BEACON_URLS = listOf(
            "https://beacon.twitch.tv/track",
            "https://trowel.twitch.tv/track",
        )
        private const val BROWSER_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36"
        private const val BEACON_CACHE_OK_TTL_MS = 6L * 3600_000L
        private const val BEACON_CACHE_FALLBACK_TTL_MS = 300_000L
        internal val HLS_WRAPPED_URL_REGEX = Regex(""""url": ?".+\}",?""")
        internal val SETTINGS_JS_REGEX =
            Regex("""https://(?:static\.twitchcdn\.net|assets\.twitch\.tv)/config/settings\.[0-9a-f]+\.js""")
        internal val BEACON_URL_REGEX = Regex(""""(?:spade_url|beacon_url)"\s*:\s*"(https://[^"]+)"""")

        const val ACCOUNT_FULL_QUERY = """query AutoDropsAccountFull {
  currentUser {
    id login displayName profileImageURL(width: 70)
    dropCampaigns {
      id name status startAt endAt detailsURL accountLinkURL
      game { id name displayName boxArtURL(width: 144, height: 192) }
      self { isAccountConnected }
    }
    inventory {
      dropCampaignsInProgress {
        id name status startAt endAt detailsURL accountLinkURL
        game { id name displayName boxArtURL(width: 144, height: 192) }
        allow { isEnabled channels { id name displayName } }
        self { isAccountConnected }
        timeBasedDrops {
          id name startAt endAt requiredMinutesWatched requiredSubs
          preconditionDrops { id }
          benefitEdges { benefit { id name imageAssetURL } }
          self { currentMinutesWatched dropInstanceID isClaimed hasPreconditionsMet }
        }
      }
      gameEventDrops {
        id name imageURL lastAwardedAt totalCount
        game { id name displayName }
      }
    }
  }
}"""

        const val INVENTORY_ONLY_QUERY = """query AutoDropsInventoryOnly {
  currentUser {
    id login displayName profileImageURL(width: 70)
    inventory {
      dropCampaignsInProgress {
        id name status startAt endAt detailsURL accountLinkURL
        game { id name displayName boxArtURL(width: 144, height: 192) }
        allow { isEnabled channels { id name displayName } }
        self { isAccountConnected }
        timeBasedDrops {
          id name startAt endAt requiredMinutesWatched requiredSubs
          preconditionDrops { id }
          benefitEdges { benefit { id name imageAssetURL } }
          self { currentMinutesWatched dropInstanceID isClaimed hasPreconditionsMet }
        }
      }
      gameEventDrops {
        id name imageURL lastAwardedAt totalCount
        game { id name displayName }
      }
    }
  }
}"""

        const val CAMPAIGN_DETAILS_QUERY = """query AutoDropsCampaignDetails(${'$'}login: String!, ${'$'}campaignId: ID!) {
  user(login: ${'$'}login) {
    dropCampaign(id: ${'$'}campaignId) {
      id name description status startAt endAt detailsURL accountLinkURL
      owner { name }
      game { id name displayName boxArtURL(width: 144, height: 192) }
      allow { isEnabled channels { id name displayName } }
      self { isAccountConnected }
      timeBasedDrops {
        id name startAt endAt requiredMinutesWatched requiredSubs
        preconditionDrops { id }
        benefitEdges { benefit { id name imageAssetURL } }
        self { currentMinutesWatched dropInstanceID isClaimed hasPreconditionsMet }
      }
    }
  }
}"""

        const val CLAIM_DROP_MUTATION = """mutation ClaimDrop(${'$'}input: ClaimDropRewardsInput!) {
  claimDropRewards(input: ${'$'}input) { status }
}"""

        const val SEND_SPADE_EVENTS_MUTATION = """mutation SendEvents(${'$'}input: SendSpadeEventsInput!) {
  sendSpadeEvents(input: ${'$'}input) { statusCode }
}"""

        const val DROP_CURRENT_SESSION_QUERY = """query DropCurrentSession(${'$'}channelID: ID!) {
  currentUser {
    dropCurrentSession(channelID: ${'$'}channelID) {
      currentMinutesWatched dropID channel { id }
    }
  }
}"""

        const val GAME_DROPS_STREAMS_QUERY = """query GameDropsStreams(${'$'}name: String!, ${'$'}first: Int!) {
  game(name: ${'$'}name) {
    id name displayName
    streams(first: ${'$'}first, options: { systemFilters: [DROPS_ENABLED], sort: VIEWER_COUNT }) {
      edges {
        node {
          id title viewersCount
          broadcaster { id login displayName }
          freeformTags { name }
        }
      }
    }
  }
}"""

        const val USERS_LIVE_STATUS_QUERY = """query UsersLiveStatus(${'$'}ids: [ID!]!) {
  users(ids: ${'$'}ids) {
    id login displayName
    stream {
      id title viewersCount
      game { id name displayName }
      freeformTags { name }
    }
  }
}"""

        const val CHANNEL_LIVE_AND_DROPS_PUBLIC_QUERY = """query ChannelLiveAndDrops(${'$'}login: String!) {
  user(login: ${'$'}login) {
    id login displayName
    stream {
      id title viewersCount
      game { id name displayName }
      freeformTags { name }
    }
  }
  channel(name: ${'$'}login) {
    id name
    viewerDropCampaigns {
      id name status startAt endAt detailsURL accountLinkURL
      game { id name displayName boxArtURL(width: 144, height: 192) }
      allow { isEnabled channels { id name displayName } }
      timeBasedDrops {
        id name startAt endAt requiredMinutesWatched requiredSubs
        preconditionDrops { id }
        benefitEdges { benefit { id name imageAssetURL } }
      }
    }
  }
}"""

        const val CHANNEL_LIVE_AND_DROPS_QUERY = """query ChannelLiveAndDrops(${'$'}login: String!) {
  user(login: ${'$'}login) {
    id login displayName
    stream {
      id title viewersCount
      game { id name displayName }
      freeformTags { name }
    }
  }
  channel(name: ${'$'}login) {
    id name
    viewerDropCampaigns {
      id name status startAt endAt detailsURL accountLinkURL
      game { id name displayName boxArtURL(width: 144, height: 192) }
      allow { isEnabled channels { id name displayName } }
      self { isAccountConnected }
      timeBasedDrops {
        id name startAt endAt requiredMinutesWatched requiredSubs
        preconditionDrops { id }
        benefitEdges { benefit { id name imageAssetURL } }
      }
    }
  }
}"""

        const val PLAYBACK_TOKEN_QUERY = """query PlaybackToken(${'$'}channelName: String!) {
  streamPlaybackAccessToken(
    channelName: ${'$'}channelName,
    params: { platform: "web", playerBackend: "mediaplayer", playerType: "site" }
  ) {
    value signature
  }
}"""
    }
}
