package com.autodrops.android.domain

import com.autodrops.android.model.AllowedChannel
import com.autodrops.android.model.AppSettings
import com.autodrops.android.model.DropBenefit
import com.autodrops.android.model.DropCampaign
import com.autodrops.android.model.GameInfo
import com.autodrops.android.model.LiveChannel
import com.autodrops.android.model.TimeBasedDrop
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.net.URI
import java.time.Instant

object DropLogic {
    internal val BANDWIDTH_REGEX = Regex("""BANDWIDTH=(\d+)""")

    fun normalizeGameName(name: String?): String = (name ?: "").trim().lowercase()

    fun isTarkovGame(name: String?): Boolean {
        val n = normalizeGameName(name)
        return n == "escape from tarkov" || n.startsWith("escape from tarkov:")
    }

    fun getWatchedGames(settings: AppSettings): List<String> {
        val games = mutableListOf<String>()
        val seen = mutableSetOf<String>()
        fun add(name: String?) {
            val cleaned = name?.trim().orEmpty()
            val norm = normalizeGameName(cleaned)
            if (cleaned.isNotEmpty() && seen.add(norm)) {
                games.add(cleaned)
            }
        }
        if (settings.tarkovWatchlistAutoStart) {
            add("Escape from Tarkov")
        }
        settings.enabledGameNames.forEach { add(it) }
        return games
    }

    fun parseIsoEpochMs(value: String?): Long? {
        if (value.isNullOrBlank()) return null
        return try {
            Instant.parse(value.trim()).toEpochMilli()
        } catch (_: Exception) {
            null
        }
    }

    fun isTimeWindowActive(startAt: String?, endAt: String?, nowMs: Long): Boolean {
        val s = parseIsoEpochMs(startAt)
        if (s != null && nowMs < s) return false
        val e = parseIsoEpochMs(endAt)
        if (e != null && nowMs > e) return false
        return true
    }

    private fun JsonObject.str(key: String): String? =
        (this[key] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }

    private fun JsonObject.intVal(key: String): Int? =
        (this[key] as? JsonPrimitive)?.intOrNull

    private fun JsonObject.boolVal(key: String): Boolean? =
        (this[key] as? JsonPrimitive)?.booleanOrNull

    private fun JsonObject.obj(key: String): JsonObject? = this[key] as? JsonObject

    private fun JsonObject.arr(key: String): JsonArray? = this[key] as? JsonArray

    fun normalizeDrop(rawDrop: JsonObject, existing: TimeBasedDrop? = null): TimeBasedDrop {
        val reqMin = (rawDrop.intVal("requiredMinutesWatched") ?: existing?.requiredMinutesWatched ?: 0).coerceAtLeast(0)
        val reqSubs = (rawDrop.intVal("requiredSubs") ?: existing?.requiredSubs ?: 0).coerceAtLeast(0)
        val selfObj = rawDrop.obj("self")
        val rawCur = (selfObj?.intVal("currentMinutesWatched") ?: 0).coerceAtLeast(0)
        val curMin = maxOf(rawCur, existing?.currentMinutesWatched ?: 0)
        val instanceId = selfObj?.str("dropInstanceID") ?: existing?.dropInstanceID
        val isClaimed = (selfObj?.boolVal("isClaimed") == true) || (existing?.isClaimed == true)

        val preIds = rawDrop.arr("preconditionDrops")?.mapNotNull { el ->
            when (el) {
                is JsonPrimitive -> el.contentOrNull?.takeIf { it.isNotBlank() }
                is JsonObject -> el.str("id")
                else -> null
            }
        } ?: existing?.preconditionDropIds.orEmpty()

        val hasPreMet = selfObj?.boolVal("hasPreconditionsMet")
            ?: existing?.hasPreconditionsMet
            ?: preIds.isEmpty()

        val benefits = rawDrop.arr("benefitEdges")?.mapNotNull { edgeEl ->
            val b = (edgeEl as? JsonObject)?.obj("benefit") ?: return@mapNotNull null
            DropBenefit(
                id = b.str("id") ?: "",
                name = b.str("name") ?: "Reward",
                imageUrl = b.str("imageAssetURL") ?: b.str("imageUrl") ?: "",
            )
        }?.takeIf { it.isNotEmpty() } ?: existing?.benefits.orEmpty()

        val isSubOnly = reqSubs > 0 && reqMin <= 0
        val isWatchable = reqMin > 0 && reqSubs <= 0
        val isClaimable = !instanceId.isNullOrBlank() && !isClaimed && isWatchable && curMin >= reqMin

        return TimeBasedDrop(
            id = rawDrop.str("id") ?: existing?.id ?: "",
            name = rawDrop.str("name") ?: existing?.name ?: "Drop Reward",
            startAt = rawDrop.str("startAt") ?: existing?.startAt,
            endAt = rawDrop.str("endAt") ?: existing?.endAt,
            requiredMinutesWatched = reqMin,
            requiredSubs = reqSubs,
            currentMinutesWatched = curMin,
            dropInstanceID = instanceId,
            isClaimed = isClaimed,
            hasPreconditionsMet = hasPreMet,
            preconditionDropIds = preIds,
            benefits = benefits,
            isSubOnly = isSubOnly,
            isWatchable = isWatchable,
            isClaimable = isClaimable,
        )
    }

    private fun mergeRawCampaign(
        existing: DropCampaign?,
        raw: JsonObject,
        sourceType: String,
    ): DropCampaign {
        val rawGame = raw.obj("game")
        val game = GameInfo(
            id = rawGame?.str("id") ?: existing?.game?.id ?: "",
            name = rawGame?.str("name") ?: rawGame?.str("displayName") ?: existing?.game?.name ?: "",
            displayName = rawGame?.str("displayName") ?: rawGame?.str("name") ?: existing?.game?.displayName ?: "",
            boxArtURL = rawGame?.str("boxArtURL") ?: existing?.game?.boxArtURL ?: "",
        )

        var allowEnabled = existing?.allowIsEnabled ?: false
        var allowedChannels = existing?.allowedChannels.orEmpty()
        val rawAllow = raw.obj("allow")
        if (rawAllow != null) {
            val chArr = rawAllow.arr("channels")
            if (chArr != null) {
                val parsed = chArr.mapNotNull { el ->
                    val o = el as? JsonObject ?: return@mapNotNull null
                    val cid = o.str("id") ?: ""
                    val login = (o.str("name") ?: o.str("login") ?: "").lowercase()
                    val disp = o.str("displayName") ?: o.str("name") ?: o.str("login") ?: ""
                    if (cid.isEmpty() && login.isEmpty()) null else AllowedChannel(cid, login, disp)
                }
                allowEnabled = rawAllow.boolVal("isEnabled") != false && parsed.isNotEmpty()
                allowedChannels = parsed
            } else if (rawAllow.boolVal("isEnabled") == false && raw["channels"] == null) {
                allowEnabled = false
                allowedChannels = emptyList()
            }
        }

        val dropMap = LinkedHashMap<String, TimeBasedDrop>()
        existing?.drops?.forEach { dropMap[it.id] = it }
        raw.arr("timeBasedDrops")?.forEach { el ->
            val obj = el as? JsonObject ?: return@forEach
            val did = obj.str("id") ?: return@forEach
            dropMap[did] = normalizeDrop(obj, dropMap[did])
        }

        val sortedDrops = dropMap.values.sortedWith(
            compareBy<TimeBasedDrop>({ if (it.isSubOnly) 1 else 0 }, { it.requiredMinutesWatched }, { it.name }),
        )
        val claimedIds = sortedDrops.filter { it.isClaimed }.map { it.id }.toSet()
        val finalDrops = sortedDrops.map { d ->
            if (d.preconditionDropIds.isNotEmpty() && d.preconditionDropIds.all { it in claimedIds }) {
                d.copy(hasPreconditionsMet = true)
            } else {
                d
            }
        }

        val isConnected = raw.obj("self")?.boolVal("isAccountConnected") ?: existing?.isAccountConnected ?: false
        val isPublic = if (sourceType == "public") {
            existing?.isPublicPreview ?: true
        } else {
            false
        }

        val rawStatus = raw.str("status")?.uppercase()
        val prevStatus = existing?.status?.uppercase() ?: ""
        val status = when {
            prevStatus == "EXPIRED" && rawStatus == "ACTIVE" -> "EXPIRED"
            !rawStatus.isNullOrBlank() -> rawStatus
            prevStatus.isNotBlank() -> prevStatus
            else -> "ACTIVE"
        }

        return DropCampaign(
            id = raw.str("id") ?: existing?.id ?: "",
            name = raw.str("name") ?: existing?.name ?: "Campaign",
            description = raw.str("description") ?: existing?.description ?: "",
            status = status,
            startAt = raw.str("startAt") ?: existing?.startAt,
            endAt = raw.str("endAt") ?: existing?.endAt,
            detailsURL = raw.str("detailsURL") ?: existing?.detailsURL ?: "",
            accountLinkURL = raw.str("accountLinkURL") ?: existing?.accountLinkURL ?: "",
            ownerName = raw.obj("owner")?.str("name") ?: existing?.ownerName ?: "",
            game = game,
            isAccountConnected = isConnected,
            allowIsEnabled = allowEnabled,
            allowedChannels = allowedChannels,
            drops = finalDrops,
            isPublicPreview = isPublic,
        )
    }

    fun sortCampaigns(
        campaigns: List<DropCampaign>,
        priorityOrder: List<String> = emptyList(),
    ): List<DropCampaign> {
        val rankMap = priorityOrder.withIndex().associate { (i, id) -> id to i }
        fun statusWeight(status: String): Int = when (status) {
            "ACTIVE" -> 0
            "UPCOMING" -> 1
            else -> 2
        }
        return campaigns.sortedWith(
            compareBy<DropCampaign>(
                { rankMap[it.id] ?: Int.MAX_VALUE },
                { if (isTarkovGame(it.game.name)) 0 else 1 },
                { statusWeight(it.status) },
                { parseIsoEpochMs(it.endAt) ?: Long.MAX_VALUE },
                { it.name },
            ),
        )
    }

    fun mergeCampaignSources(
        dashboard: List<JsonObject> = emptyList(),
        inventoryInProgress: List<JsonObject> = emptyList(),
        details: List<JsonObject> = emptyList(),
        publicCampaigns: List<JsonObject> = emptyList(),
        priorityOrder: List<String> = emptyList(),
    ): List<DropCampaign> {
        val map = LinkedHashMap<String, DropCampaign>()
        // Least to most authoritative for status & progress: public -> detail -> dashboard -> inventory
        val sources = listOf(
            "public" to publicCampaigns,
            "detail" to details,
            "dashboard" to dashboard,
            "inventory" to inventoryInProgress,
        )
        for ((type, list) in sources) {
            for (raw in list) {
                val cid = raw.str("id") ?: continue
                map[cid] = mergeRawCampaign(map[cid], raw, type)
            }
        }
        return sortCampaigns(map.values.toList(), priorityOrder)
    }

    fun applyClaimedOverrides(
        campaigns: List<DropCampaign>,
        claimedDropIds: Set<String>,
        claimedInstanceIds: Set<String>,
    ): List<DropCampaign> {
        if (claimedDropIds.isEmpty() && claimedInstanceIds.isEmpty()) return campaigns
        return campaigns.map { campaign ->
            var changed = false
            val updated = campaign.drops.map { drop ->
                val matched = ("${campaign.id}:${drop.id}" in claimedDropIds) ||
                    (drop.id in claimedDropIds) ||
                    (drop.dropInstanceID != null && drop.dropInstanceID in claimedInstanceIds)
                if (!matched || (drop.isClaimed && !drop.isClaimable)) {
                    drop
                } else {
                    changed = true
                    drop.copy(isClaimed = true, isClaimable = false)
                }
            }
            if (!changed) {
                campaign
            } else {
                val claimedIds = updated.filter { it.isClaimed }.map { it.id }.toSet()
                val finalDrops = updated.map { d ->
                    if (d.preconditionDropIds.isNotEmpty() &&
                        !d.hasPreconditionsMet &&
                        d.preconditionDropIds.all { it in claimedIds }
                    ) {
                        d.copy(hasPreconditionsMet = true)
                    } else {
                        d
                    }
                }
                campaign.copy(drops = finalDrops)
            }
        }
    }

    fun isCampaignEnabled(campaign: DropCampaign, settings: AppSettings): Boolean {
        if (campaign.id in settings.disabledCampaignIds) return false
        if (campaign.id in settings.enabledCampaignIds) return true
        if (settings.tarkovWatchlistAutoStart && isTarkovGame(campaign.game.name)) return true
        val gameNorm = normalizeGameName(campaign.game.name)
        return settings.enabledGameNames.any { normalizeGameName(it) == gameNorm }
    }

    fun getNextFarmableDrop(campaign: DropCampaign, nowMs: Long = System.currentTimeMillis()): TimeBasedDrop? {
        if (campaign.status != "ACTIVE") return null
        if (!isTimeWindowActive(campaign.startAt, campaign.endAt, nowMs)) return null
        val claimedIds = campaign.drops.filter { it.isClaimed }.map { it.id }.toSet()
        val candidates = campaign.drops.filter { drop ->
            if (!drop.isWatchable || drop.isClaimed) return@filter false
            if (drop.currentMinutesWatched >= drop.requiredMinutesWatched) return@filter false
            if (!isTimeWindowActive(drop.startAt, drop.endAt, nowMs)) return@filter false
            if (drop.preconditionDropIds.isNotEmpty()) {
                val allMet = drop.preconditionDropIds.all { it in claimedIds }
                if (!allMet && !drop.hasPreconditionsMet) return@filter false
            } else if (!drop.hasPreconditionsMet) {
                return@filter false
            }
            true
        }
        return candidates.minWithOrNull(
            compareBy<TimeBasedDrop>(
                { if (it.currentMinutesWatched > 0) 0 else 1 },
                { it.requiredMinutesWatched - it.currentMinutesWatched },
                { it.requiredMinutesWatched },
            ),
        )
    }

    fun getClaimableDrops(campaigns: List<DropCampaign>): List<Pair<DropCampaign, TimeBasedDrop>> {
        val out = mutableListOf<Pair<DropCampaign, TimeBasedDrop>>()
        for (c in campaigns) {
            for (d in c.drops) {
                if (d.isClaimable) out.add(c to d)
            }
        }
        return out
    }

    fun selectNextTargetCampaign(
        campaigns: List<DropCampaign>,
        settings: AppSettings,
        nowMs: Long = System.currentTimeMillis(),
    ): Pair<DropCampaign, TimeBasedDrop>? {
        val ordered = sortCampaigns(campaigns, settings.campaignPriorityOrder)
        for (camp in ordered) {
            if (!isCampaignEnabled(camp, settings)) continue
            if (camp.status != "ACTIVE") continue
            val drop = getNextFarmableDrop(camp, nowMs)
            if (drop != null) return camp to drop
        }
        return null
    }

    fun rankEligibleChannels(
        channels: List<LiveChannel>,
        campaign: DropCampaign,
        settings: AppSettings,
        cooldowns: Map<String, Long>,
        nowMs: Long = System.currentTimeMillis(),
    ): List<LiveChannel> {
        val blocked = settings.blockedChannels.map { it.trim().lowercase() }.filter { it.isNotEmpty() }.toSet()
        val prefIndex = settings.preferredChannels
            .map { it.trim().lowercase() }
            .filter { it.isNotEmpty() }
            .withIndex()
            .associate { (i, login) -> login to i }

        val targetGid = campaign.game.id
        val targetGnorm = normalizeGameName(campaign.game.name)
        val hasAcl = campaign.allowIsEnabled && campaign.allowedChannels.isNotEmpty()
        val aclIds = campaign.allowedChannels.map { it.id }.filter { it.isNotEmpty() }.toSet()
        val aclLogins = campaign.allowedChannels.map { it.login.lowercase() }.filter { it.isNotEmpty() }.toSet()

        return channels.filter { ch ->
            val login = ch.login.lowercase()
            if (login.isEmpty() || login in blocked) return@filter false
            if ((cooldowns[login] ?: 0L) > nowMs) return@filter false

            val gameMatch = (targetGid.isNotEmpty() && ch.gameId.isNotEmpty() && ch.gameId == targetGid) ||
                (targetGnorm.isNotEmpty() && normalizeGameName(ch.gameName) == targetGnorm)
            if (!gameMatch) return@filter false

            if (hasAcl) {
                (ch.id in aclIds) || (login in aclLogins)
            } else {
                ch.dropsEnabled || ch.fromDropsDirectory
            }
        }.sortedWith(
            compareBy<LiveChannel>(
                { prefIndex[it.login.lowercase()] ?: Int.MAX_VALUE },
                { -it.viewersCount },
            ),
        )
    }

    fun isWatchdogChannelValid(
        live: LiveChannel?,
        campaign: DropCampaign?,
        settings: AppSettings,
    ): Boolean {
        if (live == null || campaign == null || campaign.status != "ACTIVE") return false
        val login = live.login.lowercase()
        if (login.isEmpty()) return false
        val blocked = settings.blockedChannels.map { it.trim().lowercase() }.filter { it.isNotEmpty() }.toSet()
        if (login in blocked) return false

        val targetGid = campaign.game.id
        val targetGnorm = normalizeGameName(campaign.game.name)
        val gameMatch = (targetGid.isNotEmpty() && live.gameId.isNotEmpty() && live.gameId == targetGid) ||
            (targetGnorm.isNotEmpty() && normalizeGameName(live.gameName) == targetGnorm)
        if (!gameMatch) return false

        val hasAcl = campaign.allowIsEnabled && campaign.allowedChannels.isNotEmpty()
        if (hasAcl) {
            val aclIds = campaign.allowedChannels.map { it.id }.filter { it.isNotEmpty() }.toSet()
            val aclLogins = campaign.allowedChannels.map { it.login.lowercase() }.filter { it.isNotEmpty() }.toSet()
            if (live.id !in aclIds && login !in aclLogins) return false
        } else if (!live.dropsEnabled && !live.fromDropsDirectory) {
            return false
        }

        if (live.verifiedCampaignIds.isNotEmpty() &&
            campaign.id !in live.verifiedCampaignIds &&
            !live.fromDropsDirectory
        ) {
            return false
        }
        return true
    }

    private fun resolveHlsUri(line: String, baseUrl: String?): String? {
        val uri = line.trim()
        if (uri.isEmpty() || uri.startsWith("#")) return null
        if (uri.startsWith("https://") || uri.startsWith("http://")) return uri
        if (!baseUrl.isNullOrBlank()) {
            return try {
                val resolved = URI(baseUrl).resolve(uri)
                val scheme = resolved.scheme?.lowercase()
                if (scheme == "http" || scheme == "https") resolved.toString() else null
            } catch (_: Exception) {
                null
            }
        }
        return null
    }

    fun parseHlsLowestVariant(masterM3u8: String, baseUrl: String? = null): String? {
        val variants = mutableListOf<Pair<Int, String>>()
        var pendingBw: Int? = null
        for (rawLine in masterM3u8.lineSequence()) {
            val line = rawLine.trim()
            if (line.isEmpty()) continue
            if (line.startsWith("#EXT-X-STREAM-INF:")) {
                val match = BANDWIDTH_REGEX.find(line)
                pendingBw = match?.groupValues?.getOrNull(1)?.toIntOrNull() ?: 1_000_000_000
                continue
            }
            if (line.startsWith("#")) continue
            val resolved = resolveHlsUri(line, baseUrl)
            if (resolved != null) {
                variants.add((pendingBw ?: 1_000_000_000) to resolved)
                pendingBw = null
            }
        }
        return variants.minByOrNull { it.first }?.second
    }

    fun parseHlsAllSegments(mediaM3u8: String, baseUrl: String? = null): List<String> =
        mediaM3u8.lineSequence().mapNotNull { resolveHlsUri(it, baseUrl) }.toList()

    fun parseHlsLastSegment(mediaM3u8: String, baseUrl: String? = null): String? =
        parseHlsAllSegments(mediaM3u8, baseUrl).lastOrNull()

    fun hasDropsTag(tags: JsonArray?): Boolean {
        if (tags == null) return false
        return tags.any { el ->
            (el as? JsonObject)?.str("name")?.equals("dropsenabled", ignoreCase = true) == true
        }
    }

    fun sanitizeSettings(settings: AppSettings): AppSettings = settings.copy(
        syncIntervalSec = settings.syncIntervalSec.coerceIn(30, 3600),
        preferredChannels = settings.preferredChannels.map { it.trim().lowercase() }.filter { it.isNotEmpty() }.distinct(),
        blockedChannels = settings.blockedChannels.map { it.trim().lowercase() }.filter { it.isNotEmpty() }.distinct(),
        enabledGameNames = settings.enabledGameNames.map { it.trim() }.filter { it.isNotEmpty() }.distinct(),
        enabledCampaignIds = settings.enabledCampaignIds.map { it.trim() }.filter { it.isNotEmpty() }.distinct(),
        disabledCampaignIds = settings.disabledCampaignIds.map { it.trim() }.filter { it.isNotEmpty() }.distinct(),
        campaignPriorityOrder = settings.campaignPriorityOrder.map { it.trim() }.filter { it.isNotEmpty() }.distinct(),
    )

    fun extractUserFromGqlObject(cu: JsonObject): com.autodrops.android.model.TwitchUser? {
        val id = cu.str("id") ?: return null
        val login = cu.str("login") ?: return null
        return com.autodrops.android.model.TwitchUser(
            id = id,
            login = login,
            displayName = cu.str("displayName") ?: login,
            avatarUrl = cu.str("profileImageURL") ?: "",
        )
    }

    fun parseLiveChannel(userObj: JsonObject, rawCampaigns: JsonArray? = null): LiveChannel? {
        val streamObj = userObj.obj("stream") ?: return null
        val login = userObj.str("login")?.lowercase() ?: return null
        val gameObj = streamObj.obj("game")
        val verifiedIds = rawCampaigns?.mapNotNull { (it as? JsonObject)?.str("id") }.orEmpty()
        return LiveChannel(
            id = userObj.str("id") ?: "",
            streamId = streamObj.str("id") ?: "",
            login = login,
            displayName = userObj.str("displayName") ?: login,
            title = streamObj.str("title") ?: "",
            viewersCount = streamObj.intVal("viewersCount") ?: 0,
            gameId = gameObj?.str("id") ?: "",
            gameName = gameObj?.str("displayName") ?: gameObj?.str("name") ?: "",
            dropsEnabled = hasDropsTag(streamObj.arr("freeformTags")),
            verifiedCampaignIds = verifiedIds,
        )
    }
}
