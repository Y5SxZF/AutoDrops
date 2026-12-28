package com.autodrops.android.domain

import com.autodrops.android.model.AppSettings
import com.autodrops.android.model.LiveChannel
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DropLogicTest {
    private val json = Json { ignoreUnknownKeys = true }

    private val tarkovMixed = json.parseToJsonElement(
        """
        {
          "id": "tarkov-mixed",
          "name": "Winter 26/27 Sub Reward",
          "status": "ACTIVE",
          "startAt": "2026-12-27T15:00:00Z",
          "endAt": "2027-01-05T14:59:59.999Z",
          "game": { "id": "491931", "name": "Escape from Tarkov", "displayName": "Escape from Tarkov" },
          "allow": { "isEnabled": false, "channels": null },
          "timeBasedDrops": [
            { "id": "sub-1", "name": "Subscription Drops", "requiredMinutesWatched": 0, "requiredSubs": 5 },
            { "id": "free-1", "name": "Quest Drops", "requiredMinutesWatched": 15, "requiredSubs": 0 }
          ]
        }
        """.trimIndent(),
    ).jsonObject

    @Test
    fun detectsTarkovAndFiltersSubOnlyDrops() {
        assertTrue(DropLogic.isTarkovGame("Escape from Tarkov"))
        assertTrue(DropLogic.isTarkovGame("Escape from Tarkov: Arena"))
        assertFalse(DropLogic.isTarkovGame("Rust"))

        val camps = DropLogic.mergeCampaignSources(publicCampaigns = listOf(tarkovMixed))
        assertEquals(1, camps.size)
        val sub = camps[0].drops.first { it.id == "sub-1" }
        val free = camps[0].drops.first { it.id == "free-1" }
        assertTrue(sub.isSubOnly)
        assertFalse(sub.isWatchable)
        assertTrue(free.isWatchable)
        assertFalse(free.isSubOnly)

        val next = DropLogic.getNextFarmableDrop(camps[0], 1798448400_000L)
        assertNotNull(next)
        assertEquals("free-1", next?.id)
    }

    @Test
    fun acceptsFromDropsDirectoryChannelsAndChecksWatchdogValidity() {
        val camp = DropLogic.mergeCampaignSources(publicCampaigns = listOf(tarkovMixed)).first()
        val jp = LiveChannel(
            id = "77",
            streamId = "999",
            login = "fps_shaka",
            displayName = "fps_shaka",
            viewersCount = 15000,
            gameId = "491931",
            gameName = "Escape from Tarkov",
            dropsEnabled = false,
            fromDropsDirectory = true,
        )
        val settings = AppSettings(blockedChannels = listOf("blocked"))
        val ranked = DropLogic.rankEligibleChannels(listOf(jp), camp, settings, emptyMap(), 1000L)
        assertEquals(listOf("fps_shaka"), ranked.map { it.login })
        assertTrue(DropLogic.isWatchdogChannelValid(jp, camp, settings))
        assertFalse(DropLogic.isWatchdogChannelValid(jp.copy(fromDropsDirectory = false), camp, settings))
        assertFalse(DropLogic.isWatchdogChannelValid(jp, camp, AppSettings(blockedChannels = listOf("fps_shaka"))))
    }

    @Test
    fun respectsPreconditionsAndStaysExpired() {
        val staleDetail = json.parseToJsonElement(
            """
            {
              "id": "exp-1",
              "name": "Expired Event",
              "status": "ACTIVE",
              "game": { "id": "491931", "name": "Escape from Tarkov", "displayName": "Escape from Tarkov" },
              "timeBasedDrops": [
                { "id": "d1", "name": "Drop 1", "requiredMinutesWatched": 30, "requiredSubs": 0,
                  "self": { "currentMinutesWatched": 30, "dropInstanceID": "inst-1", "isClaimed": false } },
                { "id": "d2", "name": "Drop 2", "requiredMinutesWatched": 60, "requiredSubs": 0,
                  "preconditionDrops": [{ "id": "d1" }],
                  "self": { "currentMinutesWatched": 0, "isClaimed": false, "hasPreconditionsMet": false } }
              ]
            }
            """.trimIndent(),
        ).jsonObject
        val expiredDash = json.parseToJsonElement(
            """{ "id": "exp-1", "status": "EXPIRED" }""",
        ).jsonObject

        val merged = DropLogic.mergeCampaignSources(dashboard = listOf(expiredDash), details = listOf(staleDetail))
        assertEquals("EXPIRED", merged[0].status)
        assertNull(DropLogic.getNextFarmableDrop(merged[0]))
        assertEquals(1, DropLogic.getClaimableDrops(merged).size)
    }

    @Test
    fun parsesHlsVariantsAndAllSegmentsWithRelativeResolution() {
        val master = """
            #EXTM3U
            #EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080
            https://playlist.ttvnw.net/1080p.m3u8
            #EXT-X-STREAM-INF:BANDWIDTH=216000,RESOLUTION=284x160
            https://playlist.ttvnw.net/160p30.m3u8
        """.trimIndent()
        assertEquals("https://playlist.ttvnw.net/160p30.m3u8", DropLogic.parseHlsLowestVariant(master))

        val relMedia = """
            #EXTM3U
            #EXTINF:2.0,
            seg-1.ts
            #EXTINF:2.0,
            chunks/seg-2.ts
        """.trimIndent()
        assertEquals(
            listOf("https://cdn.hls.ttvnw.net/live/seg-1.ts", "https://cdn.hls.ttvnw.net/live/chunks/seg-2.ts"),
            DropLogic.parseHlsAllSegments(relMedia, "https://cdn.hls.ttvnw.net/live/index.m3u8"),
        )
        assertEquals(
            "https://cdn.hls.ttvnw.net/live/chunks/seg-2.ts",
            DropLogic.parseHlsLastSegment(relMedia, "https://cdn.hls.ttvnw.net/live/index.m3u8"),
        )
    }

    @Test
    fun deduplicatesWatchedGamesWithTarkovFirst() {
        val games = DropLogic.getWatchedGames(
            AppSettings(
                tarkovWatchlistAutoStart = true,
                enabledGameNames = listOf("War Thunder", "escape from tarkov", "  war thunder  ", ""),
            ),
        )
        assertEquals(listOf("Escape from Tarkov", "War Thunder"), games)
    }
}
