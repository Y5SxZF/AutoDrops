package com.autodrops.android.network

import com.autodrops.android.domain.DropLogic
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayInputStream
import java.net.URLDecoder
import java.util.Base64
import java.util.zip.GZIPInputStream

class TwitchHeadlessClientTest {
    private lateinit var server: MockWebServer
    private lateinit var client: TwitchHeadlessClient
    private val json = Json { ignoreUnknownKeys = true }

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        client = TwitchHeadlessClient(
            gqlUrl = server.url("/gql").toString(),
            deviceUrl = server.url("/oauth2/device").toString(),
            tokenUrl = server.url("/oauth2/token").toString(),
            validateUrl = server.url("/oauth2/validate").toString(),
            usherBaseUrl = server.url("/api/channel/hls").toString(),
            wwwBaseUrl = server.url("/www").toString(),
            defaultBeaconUrls = listOf(server.url("/beacon/track").toString()),
        )
    }

    @After
    fun tearDown() {
        client.shutdown()
        server.shutdown()
    }

    private fun RecordedRequest.normalizedMethodAndPath(): Pair<String, String> {
        val parts = requestLine.trim().split(Regex("\\s+"))
        return parts.getOrElse(0) { "" } to parts.getOrElse(1) { "" }
    }

    @Test
    fun omitsAudioOnlyAndHeadsEvery160p30Segment() {
        val seg1 = server.url("/seg-1.ts").toString()
        val seg2 = server.url("/seg-2.ts").toString()
        val seg3 = server.url("/seg-3.ts").toString()
        val var160 = server.url("/160p30.m3u8").toString()

        server.enqueue(
            MockResponse().setBody(
                """{"data":{"streamPlaybackAccessToken":{"value":"tokv","signature":"sigv"}}}""",
            ),
        )
        server.enqueue(
            MockResponse().setBody(
                """
                #EXTM3U
                #EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080
                ${server.url("/1080p.m3u8")}
                #EXT-X-STREAM-INF:BANDWIDTH=216000,RESOLUTION=284x160
                $var160
                """.trimIndent(),
            ),
        )
        server.enqueue(
            MockResponse().setBody(
                "#EXTM3U\n#EXTINF:2.0,\n$seg1\n#EXTINF:2.0,\n$seg2\n#EXTINF:2.0,\n$seg3\n",
            ),
        )
        repeat(3) { server.enqueue(MockResponse().setResponseCode(200)) }

        val variant = client.fetchHlsVariantUrl("pestily", "my-token")
        assertEquals(var160, variant)

        val gqlReq = server.takeRequest()
        assertEquals("OAuth my-token", gqlReq.getHeader("Authorization"))
        val usherReq = server.takeRequest()
        val (usherMethod, usherPath) = usherReq.normalizedMethodAndPath()
        assertEquals("GET", usherMethod)
        assertTrue(usherPath.startsWith("/api/channel/hls/pestily.m3u8"))
        assertFalse(usherPath.contains("allow_audio_only"))

        val hb = client.sendHlsHeadHeartbeat(variant!!)
        assertTrue(hb.ok)
        assertEquals(200, hb.status)
        assertEquals(3, hb.okCount)
        assertEquals(3, hb.totalCount)

        server.takeRequest() // media playlist GET
        val h1 = server.takeRequest().normalizedMethodAndPath()
        val h2 = server.takeRequest().normalizedMethodAndPath()
        val h3 = server.takeRequest().normalizedMethodAndPath()
        assertEquals("HEAD" to "/seg-1.ts", h1)
        assertEquals("HEAD" to "/seg-2.ts", h2)
        assertEquals("HEAD" to "/seg-3.ts", h3)
    }

    @Test
    fun sendsGzipSendSpadeEventsAndBeaconTrack() {
        server.enqueue(MockResponse().setBody("""{"data":{"sendSpadeEvents":{"statusCode":204}}}"""))
        server.enqueue(MockResponse().setResponseCode(200).setBody("<html></html>"))
        server.enqueue(MockResponse().setResponseCode(204))

        val res = client.sendMinuteWatchedBeacon(
            login = "Pestily",
            streamId = "999",
            broadcasterId = "123",
            userId = "456",
            gameName = "Escape from Tarkov",
            gameId = "491931",
            token = "tok123",
        )
        assertTrue(res.ok)
        assertEquals("gql:204+beacon:204", res.label)

        val gqlBody = json.parseToJsonElement(server.takeRequest().body.readUtf8()).jsonObject
        val b64 = gqlBody["variables"]!!.jsonObject["input"]!!.jsonObject["data"]!!.jsonPrimitive.content
        val unzipped = GZIPInputStream(ByteArrayInputStream(Base64.getDecoder().decode(b64))).bufferedReader().readText()
        val arr = json.parseToJsonElement(unzipped).jsonArray
        val props = arr[0].jsonObject["properties"]!!.jsonObject
        assertEquals("minute-watched", arr[0].jsonObject["event"]!!.jsonPrimitive.content)
        assertEquals("pestily", props["channel"]!!.jsonPrimitive.content)
        assertEquals("999", props["broadcast_id"]!!.jsonPrimitive.content)
        assertEquals("123", props["channel_id"]!!.jsonPrimitive.content)
        assertEquals("456", props["user_id"]!!.jsonPrimitive.content)

        server.takeRequest() // www page check
        val beaconBody = server.takeRequest().body.readUtf8()
        val rawData = URLDecoder.decode(beaconBody.removePrefix("data="), "UTF-8")
        val decoded = String(Base64.getDecoder().decode(rawData), Charsets.UTF_8)
        assertTrue(decoded.contains("\"event\":\"minute-watched\""))
    }

    @Test
    fun claimsViaPersistedQueryWithRawFallback() {
        server.enqueue(MockResponse().setBody("""{"errors":[{"message":"PersistedQueryNotFound"}]}"""))
        server.enqueue(MockResponse().setBody("""{"data":{"claimDropRewards":{"status":"ELIGIBLE_FOR_ALL"}}}"""))

        val res = client.claimDrop("tok", "inst-1")
        assertTrue(res.ok)
        val first = server.takeRequest().body.readUtf8()
        assertTrue(first.contains(TwitchHeadlessClient.CLAIM_DROP_PERSISTED_HASH))
        val second = server.takeRequest().body.readUtf8()
        assertTrue(second.contains("claimDropRewards"))
    }

    @Test(expected = TwitchAuthException::class)
    fun throwsTwitchAuthExceptionOnHttp401() {
        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"Unauthorized"}"""))
        client.fetchCurrentDropSession("expired", "123")
    }

    @Test
    fun parsesDropCurrentSession() {
        server.enqueue(
            MockResponse().setBody(
                """{"data":{"currentUser":{"dropCurrentSession":{"dropID":"free-1","currentMinutesWatched":198,"channel":{"id":"123"}}}}}""",
            ),
        )
        val sess = client.fetchCurrentDropSession("tok", "123")
        assertNotNull(sess)
        assertEquals("free-1", sess!!.dropID)
        assertEquals(198, sess.currentMinutesWatched)
    }

    @Test
    fun filtersNullGameBadgeAndMismatchedGamesInFetchGamePreviewWithAuth() {
        server.enqueue(
            MockResponse().setBody(
                """
                {
                  "data": {
                    "game": {
                      "id": "66366",
                      "name": "War Thunder",
                      "displayName": "War Thunder",
                      "streams": {
                        "edges": [
                          {
                            "node": {
                              "id": "s1",
                              "title": "WT Drops",
                              "viewersCount": 100,
                              "broadcaster": { "id": "b1", "login": "wt_ch", "displayName": "WT_CH" },
                              "freeformTags": [{ "name": "DropsEnabled" }]
                            }
                          }
                        ]
                      }
                    }
                  }
                }
                """.trimIndent(),
            ),
        )
        server.enqueue(
            MockResponse().setBody(
                """
                {
                  "data": {
                    "user": {
                      "id": "b1",
                      "login": "wt_ch",
                      "displayName": "WT_CH",
                      "stream": {
                        "id": "s1",
                        "title": "WT Drops",
                        "viewersCount": 100,
                        "game": { "id": "66366", "name": "War Thunder", "displayName": "War Thunder" },
                        "freeformTags": [{ "name": "DropsEnabled" }]
                      }
                    },
                    "channel": {
                      "id": "b1",
                      "name": "wt_ch",
                      "viewerDropCampaigns": [
                        { "id": "badge-only", "name": "AztecEagles1", "game": null },
                        {
                          "id": "real-wt",
                          "name": "WT Event",
                          "self": { "isAccountConnected": true },
                          "game": { "id": "66366", "name": "War Thunder", "displayName": "War Thunder" }
                        },
                        {
                          "id": "other-game",
                          "name": "Rust Event",
                          "game": { "id": "263490", "name": "Rust", "displayName": "Rust" }
                        }
                      ]
                    }
                  }
                }
                """.trimIndent(),
            ),
        )

        val (camps, streams) = client.fetchGamePreview("War Thunder", token = "tok-xyz", limit = 10)
        assertEquals(1, streams.size)
        assertEquals(listOf("real-wt"), camps.map { it["id"].toString().trim('"') })

        server.takeRequest() // GameDropsStreams
        val chReq = server.takeRequest()
        assertEquals("OAuth tok-xyz", chReq.getHeader("Authorization"))
        assertTrue(chReq.body.readUtf8().contains("isAccountConnected"))
    }

    @Test
    fun usesDesktopChromeUserAgent() {
        server.enqueue(
            MockResponse().setBody(
                """{"data":{"currentUser":{"dropCurrentSession":{"dropID":"d1","currentMinutesWatched":5,"channel":{"id":"123"}}}}}""",
            ),
        )
        client.fetchCurrentDropSession("tok", "123")
        val ua = server.takeRequest().getHeader("User-Agent") ?: ""
        assertTrue(ua.contains("Windows NT 10.0"))
        assertFalse(ua.contains("Mobile"))
    }

    @Test
    fun classifiesPollDeviceAuthResponses() {
        server.enqueue(MockResponse().setResponseCode(429).setBody("""{"message":"rate limited"}"""))
        assertEquals(DevicePollResult.SlowDown, client.pollDeviceAuth("code-1"))

        server.enqueue(MockResponse().setResponseCode(400).setBody("""{"message":"access_denied"}"""))
        val denied = client.pollDeviceAuth("code-2")
        assertTrue(denied is DevicePollResult.Denied)

        server.enqueue(MockResponse().setResponseCode(403).setBody("""{"message":"forbidden"}"""))
        val fatalErr = runCatching { client.pollDeviceAuth("code-3") }.exceptionOrNull()
        assertTrue(fatalErr is DevicePollFatalException)

        server.enqueue(MockResponse().setResponseCode(503).setBody("""{"message":"unavailable"}"""))
        val transientErr = runCatching { client.pollDeviceAuth("code-4") }.exceptionOrNull()
        assertNotNull(transientErr)
        assertFalse(transientErr is DevicePollFatalException)
    }

    @Test
    fun allAndroidRegexesAreIcuStrictCompatible() {
        val quantifier = Regex("""^\{\d+(?:,\d*)?\}""")
        val patterns = listOf(
            "HLS_WRAPPED_URL_REGEX" to TwitchHeadlessClient.HLS_WRAPPED_URL_REGEX.pattern,
            "SETTINGS_JS_REGEX" to TwitchHeadlessClient.SETTINGS_JS_REGEX.pattern,
            "BEACON_URL_REGEX" to TwitchHeadlessClient.BEACON_URL_REGEX.pattern,
            "BANDWIDTH_REGEX" to DropLogic.BANDWIDTH_REGEX.pattern,
        )
        for ((name, pat) in patterns) {
            var i = 0
            while (i < pat.length) {
                val ch = pat[i]
                if (ch == '\\') {
                    i += 2
                    continue
                }
                if (ch == '{') {
                    val m = quantifier.find(pat.substring(i))
                    assertNotNull("Unescaped '{' outside quantifier in $name: $pat", m)
                    i += m!!.value.length
                    continue
                }
                assertFalse("Unescaped '}' in $name (throws PatternSyntaxException on ART/ICU): $pat", ch == '}')
                i += 1
            }
        }
    }

    @Test
    fun handlesWrappedJsonErrorPayloadInHlsMediaPlaylist() {
        val var160 = server.url("/160p30.m3u8").toString()
        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                """{"error":"forbidden","url":"https://x.ttvnw.net/a}",}""",
            ),
        )
        val hb = client.sendHlsHeadHeartbeat(var160)
        assertFalse(hb.ok)
        assertEquals(0, hb.totalCount)
        assertEquals("JSON error payload", hb.errorDetail)
    }

    @Test
    fun omitsSelfFieldWithoutTokenAndFallsBackToPublicQueryOnServiceError() {
        // 1) Unauthenticated: must omit isAccountConnected and Authorization header
        server.enqueue(
            MockResponse().setBody(
                """{"data":{"user":{"id":"b1","login":"pestily","displayName":"Pestily","stream":{"id":"s1","title":"Drops","viewersCount":100,"game":{"id":"491931","name":"Escape from Tarkov","displayName":"Escape from Tarkov"},"freeformTags":[{"name":"DropsEnabled"}]}},"channel":{"id":"b1","name":"pestily","viewerDropCampaigns":[{"id":"camp-1","name":"Sub Reward","game":{"id":"491931","name":"Escape from Tarkov","displayName":"Escape from Tarkov"}}]}}}""",
            ),
        )
        val unauth = client.fetchChannelLiveAndCampaigns("pestily", token = null)
        assertEquals(1, unauth.campaigns.size)
        val unauthReq = server.takeRequest()
        assertEquals(null, unauthReq.getHeader("Authorization"))
        assertFalse(unauthReq.body.readUtf8().contains("isAccountConnected"))

        // 2) Authenticated error with viewerDropCampaigns: null -> fallback to public query
        server.enqueue(
            MockResponse().setBody(
                """{"errors":[{"message":"service error"}],"data":{"user":{"id":"b1","login":"pestily","displayName":"Pestily","stream":null},"channel":{"id":"b1","name":"pestily","viewerDropCampaigns":null}}}""",
            ),
        )
        server.enqueue(
            MockResponse().setBody(
                """{"data":{"user":{"id":"b1","login":"pestily","displayName":"Pestily","stream":{"id":"s1","title":"Drops","viewersCount":100,"game":{"id":"491931","name":"Escape from Tarkov","displayName":"Escape from Tarkov"},"freeformTags":[{"name":"DropsEnabled"}]}},"channel":{"id":"b1","name":"pestily","viewerDropCampaigns":[{"id":"camp-1","name":"Sub Reward","game":{"id":"491931","name":"Escape from Tarkov","displayName":"Escape from Tarkov"}}]}}}""",
            ),
        )
        val fallback = client.fetchChannelLiveAndCampaigns("pestily", token = "tok-abc")
        assertEquals(1, fallback.campaigns.size)
        val authReq = server.takeRequest()
        assertEquals("OAuth tok-abc", authReq.getHeader("Authorization"))
        assertTrue(authReq.body.readUtf8().contains("isAccountConnected"))
        val fbReq = server.takeRequest()
        assertEquals(null, fbReq.getHeader("Authorization"))
        assertFalse(fbReq.body.readUtf8().contains("isAccountConnected"))
    }
}
