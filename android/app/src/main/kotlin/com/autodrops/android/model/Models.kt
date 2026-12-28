package com.autodrops.android.model

import kotlinx.serialization.Serializable

@Serializable
data class TwitchUser(
    val id: String,
    val login: String,
    val displayName: String,
    val avatarUrl: String = "",
)

@Serializable
data class DropBenefit(
    val id: String,
    val name: String,
    val imageUrl: String = "",
)

@Serializable
data class TimeBasedDrop(
    val id: String,
    val name: String,
    val startAt: String? = null,
    val endAt: String? = null,
    val requiredMinutesWatched: Int = 0,
    val requiredSubs: Int = 0,
    val currentMinutesWatched: Int = 0,
    val dropInstanceID: String? = null,
    val isClaimed: Boolean = false,
    val hasPreconditionsMet: Boolean = true,
    val preconditionDropIds: List<String> = emptyList(),
    val benefits: List<DropBenefit> = emptyList(),
    val isSubOnly: Boolean = false,
    val isWatchable: Boolean = false,
    val isClaimable: Boolean = false,
)

@Serializable
data class AllowedChannel(
    val id: String,
    val login: String,
    val displayName: String,
)

@Serializable
data class GameInfo(
    val id: String = "",
    val name: String = "",
    val displayName: String = "",
    val boxArtURL: String = "",
)

@Serializable
data class DropCampaign(
    val id: String,
    val name: String,
    val description: String = "",
    val status: String = "ACTIVE",
    val startAt: String? = null,
    val endAt: String? = null,
    val detailsURL: String = "",
    val accountLinkURL: String = "",
    val ownerName: String = "",
    val game: GameInfo = GameInfo(),
    val isAccountConnected: Boolean = false,
    val allowIsEnabled: Boolean = false,
    val allowedChannels: List<AllowedChannel> = emptyList(),
    val drops: List<TimeBasedDrop> = emptyList(),
    val isPublicPreview: Boolean = false,
)

@Serializable
data class GameEventDrop(
    val id: String,
    val name: String,
    val imageUrl: String = "",
    val lastAwardedAt: String? = null,
    val totalCount: Int = 1,
    val gameName: String = "",
)

@Serializable
data class ClaimedHistoryItem(
    val id: String,
    val dropId: String,
    val dropName: String,
    val campaignId: String,
    val campaignName: String,
    val gameName: String,
    val benefitName: String,
    val imageUrl: String = "",
    val claimedAt: String,
    val source: String = "auto",
)

@Serializable
data class LiveChannel(
    val id: String,
    val streamId: String = "",
    val login: String,
    val displayName: String,
    val title: String = "",
    val viewersCount: Int = 0,
    val gameId: String = "",
    val gameName: String = "",
    val dropsEnabled: Boolean = false,
    val fromDropsDirectory: Boolean = false,
    val verifiedCampaignIds: List<String> = emptyList(),
)

@Serializable
data class DeviceAuthState(
    val status: String = "idle", // idle | pending | success | expired | error
    val userCode: String? = null,
    val verificationUri: String? = null,
    val expiresAtSec: Long? = null,
    val message: String = "",
)

@Serializable
data class AppSettings(
    val autoClaim: Boolean = true,
    val autoStartOnBoot: Boolean = false,
    val tarkovWatchlistAutoStart: Boolean = true,
    val hideSubOnlyDrops: Boolean = false,
    val syncIntervalSec: Int = 60,
    val preferredChannels: List<String> = listOf("pestily", "lvndmark"),
    val blockedChannels: List<String> = emptyList(),
    val enabledGameNames: List<String> = listOf("Escape from Tarkov"),
    val enabledCampaignIds: List<String> = emptyList(),
    val disabledCampaignIds: List<String> = emptyList(),
    val campaignPriorityOrder: List<String> = emptyList(),
)

@Serializable
data class ActivityLogEntry(
    val id: String,
    val timestamp: String,
    val level: String, // info | success | warn | error
    val message: String,
)

enum class MinerPhase {
    IDLE,
    SYNCING,
    SEARCHING,
    PROBING,
    WATCHING,
    CLAIMING,
    WAITING_FOR_CAMPAIGN,
    ERROR,
}

data class MinerState(
    val running: Boolean = false,
    val phase: MinerPhase = MinerPhase.IDLE,
    val statusText: String = "대기 중 — 자동 드롭스 시작 버튼을 눌러 주세요.",
    val currentCampaignId: String? = null,
    val currentDropId: String? = null,
    val activeChannel: LiveChannel? = null,
    val lastSyncAt: String? = null,
    val hlsHeartbeatAt: String? = null,
    val hlsStatus: String? = null,
    val beaconHeartbeatAt: String? = null,
    val beaconStatus: String? = null,
    val stalledCycles: Int = 0,
)

data class AppSnapshot(
    val user: TwitchUser? = null,
    val isLoggedIn: Boolean = false,
    val isSyncing: Boolean = false,
    val deviceAuth: DeviceAuthState = DeviceAuthState(),
    val campaigns: List<DropCampaign> = emptyList(),
    val gameEventDrops: List<GameEventDrop> = emptyList(),
    val claimHistory: List<ClaimedHistoryItem> = emptyList(),
    val miner: MinerState = MinerState(),
    val settings: AppSettings = AppSettings(),
    val logs: List<ActivityLogEntry> = emptyList(),
    val tarkovLiveChannels: List<LiveChannel> = emptyList(),
)

data class ClaimResult(
    val ok: Boolean,
    val alreadyClaimed: Boolean = false,
    val permanent: Boolean = false,
    val status: String? = null,
    val message: String,
)

@Serializable
data class PersistedAuth(
    val accessToken: String? = null,
    val refreshToken: String? = null,
    val tokenExpiresAtSec: Double? = null,
    val user: TwitchUser? = null,
    val encrypted: Boolean = false,
)

@Serializable
data class PersistedState(
    val auth: PersistedAuth = PersistedAuth(),
    val settings: AppSettings = AppSettings(),
    val claimHistory: List<ClaimedHistoryItem> = emptyList(),
)
