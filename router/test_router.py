import http.client
import io
import json
import os
import re
import socket
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from unittest.mock import patch

from autodrops_router import (
    DEFAULT_SETTINGS,
    MAX_HTTP_BYTES,
    PROBE_DURATION_SEC,
    AutoDropsHTTPServer,
    DevicePollFatalError,
    RouterMinerDaemon,
    RouterStorage,
    TwitchAuthError,
    TwitchHeadlessClient,
    get_claimable_drops,
    get_next_farmable_drop,
    get_watched_games,
    is_tarkov_game,
    is_watchdog_channel_valid,
    main as router_main,
    make_handler,
    merge_campaigns,
    normalize_drop,
    parse_hls_all_segments,
    parse_hls_last_segment,
    parse_hls_lowest_variant,
    parse_port,
    rank_eligible_channels,
    select_next_target_campaign,
    validate_settings,
)

TARKOV_MIXED = {
    "id": "a4acf14d-9ecc-4689-abee-b3eb9601c99e",
    "name": "Winter 26/27 Sub Reward",
    "status": "ACTIVE",
    "startAt": "2026-12-27T15:00:00Z",
    "endAt": "2027-01-05T14:59:59.999Z",
    "game": {
        "id": "491931",
        "name": "Escape from Tarkov",
        "displayName": "Escape from Tarkov",
        "boxArtURL": "https://img/box.jpg",
    },
    "allow": {"isEnabled": False, "channels": None},
    "timeBasedDrops": [
        {"id": "sub-1", "name": "Subscription Drops", "requiredMinutesWatched": 0, "requiredSubs": 5},
        {"id": "free-1", "name": "Quest Drops", "requiredMinutesWatched": 15, "requiredSubs": 0},
    ],
}

CSRF_HEADERS = {
    "Content-Type": "application/json",
    "X-AutoDrops-CSRF": "1",
}


class TestRouterLogic(unittest.TestCase):
    def test_tarkov_detection(self):
        self.assertTrue(is_tarkov_game("Escape from Tarkov"))
        self.assertTrue(is_tarkov_game("Escape from Tarkov: Arena"))
        self.assertFalse(is_tarkov_game("Rust"))

    def test_mixed_sub_and_free_drop_filtering(self):
        sub_d = normalize_drop(TARKOV_MIXED["timeBasedDrops"][0])
        free_d = normalize_drop(TARKOV_MIXED["timeBasedDrops"][1])
        self.assertTrue(sub_d["isSubOnly"])
        self.assertFalse(sub_d["isWatchable"])
        self.assertFalse(free_d["isSubOnly"])
        self.assertTrue(free_d["isWatchable"])

        camps = merge_campaigns([], [], [], [TARKOV_MIXED])
        nxt = get_next_farmable_drop(camps[0], 1798448400.0)  # 2026-12-28T09:00:00Z
        self.assertIsNotNone(nxt)
        self.assertEqual(nxt["id"], "free-1")

    def test_precondition_and_claimable(self):
        raw = {
            **TARKOV_MIXED,
            "id": "chain-1",
            "timeBasedDrops": [
                {
                    "id": "d1",
                    "name": "Drop 1",
                    "requiredMinutesWatched": 30,
                    "requiredSubs": 0,
                    "self": {
                        "currentMinutesWatched": 30,
                        "dropInstanceID": "inst-1",
                        "isClaimed": False,
                        "hasPreconditionsMet": True,
                    },
                },
                {
                    "id": "d2",
                    "name": "Drop 2",
                    "requiredMinutesWatched": 60,
                    "requiredSubs": 0,
                    "preconditionDrops": [{"id": "d1"}],
                    "self": {"currentMinutesWatched": 0, "isClaimed": False, "hasPreconditionsMet": False},
                },
            ],
        }
        camps = merge_campaigns([], [raw])
        claimable = get_claimable_drops(camps)
        self.assertEqual(len(claimable), 1)
        self.assertEqual(claimable[0][1]["dropInstanceID"], "inst-1")
        self.assertIsNone(get_next_farmable_drop(camps[0], 1798448400.0))

        camps[0]["drops"][0]["isClaimed"] = True
        self.assertEqual(get_next_farmable_drop(camps[0], 1798448400.0)["id"], "d2")

    def test_channel_ranking_and_acl(self):
        channels = [
            {"id": "1", "login": "big", "displayName": "Big", "viewersCount": 50000, "gameId": "491931", "gameName": "Escape from Tarkov", "dropsEnabled": True},
            {"id": "2", "login": "pestily", "displayName": "Pestily", "viewersCount": 12000, "gameId": "491931", "gameName": "Escape from Tarkov", "dropsEnabled": True},
            {"id": "3", "login": "lvndmark", "displayName": "LVNDMARK", "viewersCount": 20000, "gameId": "491931", "gameName": "Escape from Tarkov", "dropsEnabled": True},
            {"id": "4", "login": "skipme", "displayName": "Skip", "viewersCount": 99999, "gameId": "491931", "gameName": "Escape from Tarkov", "dropsEnabled": True},
        ]
        settings = {**DEFAULT_SETTINGS, "blockedChannels": ["skipme"]}
        open_camp = merge_campaigns([TARKOV_MIXED])[0]
        ranked = rank_eligible_channels(channels, open_camp, settings, {}, 100.0)
        self.assertEqual([c["login"] for c in ranked], ["pestily", "lvndmark", "big"])

        ranked_cd = rank_eligible_channels(channels, open_camp, settings, {"pestily": 999.0}, 100.0)
        self.assertEqual([c["login"] for c in ranked_cd], ["lvndmark", "big"])

        acl_camp = merge_campaigns(
            [{**TARKOV_MIXED, "allow": {"isEnabled": True, "channels": [{"id": "1", "name": "big", "displayName": "Big"}]}}]
        )[0]
        ranked_acl = rank_eligible_channels(channels, acl_camp, settings, {}, 100.0)
        self.assertEqual([c["login"] for c in ranked_acl], ["big"])

    def test_select_target_campaign_respects_disable(self):
        rust = {
            "id": "rust-1",
            "name": "Rust Campaign",
            "status": "ACTIVE",
            "startAt": "2026-12-20T00:00:00Z",
            "endAt": "2027-01-10T00:00:00Z",
            "game": {"id": "263490", "name": "Rust", "displayName": "Rust"},
            "allow": {"isEnabled": False, "channels": None},
            "timeBasedDrops": [{"id": "rd1", "name": "Skin", "requiredMinutesWatched": 60, "requiredSubs": 0}],
        }
        camps = merge_campaigns([TARKOV_MIXED, rust])
        t = select_next_target_campaign(camps, DEFAULT_SETTINGS, 1798448400.0)
        self.assertEqual(t[0]["id"], TARKOV_MIXED["id"])

        custom = {**DEFAULT_SETTINGS, "disabledCampaignIds": [TARKOV_MIXED["id"]], "enabledCampaignIds": ["rust-1"]}
        t2 = select_next_target_campaign(camps, custom, 1798448400.0)
        self.assertEqual(t2[0]["id"], "rust-1")

    def test_hls_parsers_and_relative_uris(self):
        master = """#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080
https://playlist.ttvnw.net/1080p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=230000,RESOLUTION=284x160
https://playlist.ttvnw.net/160p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=120000,CODECS="mp4a.40.2"
https://playlist.ttvnw.net/audio.m3u8
"""
        self.assertEqual(parse_hls_lowest_variant(master), "https://playlist.ttvnw.net/audio.m3u8")

        rel_master = """#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=500000
high/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=100000
low/index.m3u8
"""
        self.assertEqual(
            parse_hls_lowest_variant(rel_master, base_url="https://usher.ttvnw.net/api/channel/hls/test.m3u8"),
            "https://usher.ttvnw.net/api/channel/hls/low/index.m3u8",
        )

        media = """#EXTM3U
#EXTINF:2.0,
https://cdn.hls.ttvnw.net/seg-1.ts
#EXTINF:2.0,
https://cdn.hls.ttvnw.net/seg-2.ts
"""
        self.assertEqual(parse_hls_last_segment(media), "https://cdn.hls.ttvnw.net/seg-2.ts")

        rel_media = """#EXTM3U
#EXTINF:2.0,
seg-1.ts
#EXTINF:2.0,
chunks/seg-2.ts
"""
        self.assertEqual(
            parse_hls_last_segment(rel_media, base_url="https://cdn.hls.ttvnw.net/live/index.m3u8"),
            "https://cdn.hls.ttvnw.net/live/chunks/seg-2.ts",
        )
        self.assertEqual(
            parse_hls_all_segments(rel_media, base_url="https://cdn.hls.ttvnw.net/live/index.m3u8"),
            [
                "https://cdn.hls.ttvnw.net/live/seg-1.ts",
                "https://cdn.hls.ttvnw.net/live/chunks/seg-2.ts",
            ],
        )

    def test_hls_multi_chunk_head_and_no_audio_only(self):
        client = TwitchHeadlessClient()
        captured_urls = []

        def fake_gql(query=None, variables=None, token=None, body_override=None):
            return {"data": {"streamPlaybackAccessToken": {"value": "tokval", "signature": "sigval"}}}

        def fake_http(url, headers=None, timeout=10.0, **kwargs):
            captured_urls.append(url)
            if "usher.ttvnw.net" in url:
                return 200, (
                    "#EXTM3U\n"
                    "#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080\n"
                    "https://playlist.ttvnw.net/1080p.m3u8\n"
                    "#EXT-X-STREAM-INF:BANDWIDTH=216000,RESOLUTION=284x160\n"
                    "https://playlist.ttvnw.net/160p.m3u8\n"
                )
            return 200, (
                "#EXTM3U\n"
                "#EXTINF:2.0,\nhttps://cdn.example.net/seg-1.ts\n"
                "#EXTINF:2.0,\nhttps://cdn.example.net/seg-2.ts\n"
                "#EXTINF:2.0,\nhttps://cdn.example.net/seg-3.ts\n"
            )

        head_paths = []

        class FakeResp:
            status = 200
            def read(self):
                return b""

        class FakeConn:
            def __init__(self, host, port, timeout=8.0, context=None):
                self.host = host
            def request(self, method, path, headers=None):
                self.assert_method = method
                head_paths.append((method, self.host, path))
            def getresponse(self):
                return FakeResp()
            def close(self):
                pass

        with patch.object(client, "gql", side_effect=fake_gql), patch.object(
            client, "_http", side_effect=fake_http
        ), patch("autodrops_router.http.client.HTTPSConnection", FakeConn):
            v_url = client.fetch_hls_variant_url("pestily", "tok")
            self.assertEqual(v_url, "https://playlist.ttvnw.net/160p.m3u8")
            self.assertNotIn("allow_audio_only", captured_urls[0])

            ok, st, ok_cnt, tot_cnt = client.send_hls_head_heartbeat(v_url)
            self.assertTrue(ok)
            self.assertEqual(st, 200)
            self.assertEqual((ok_cnt, tot_cnt), (3, 3))
            self.assertEqual(
                head_paths,
                [
                    ("HEAD", "cdn.example.net", "/seg-1.ts"),
                    ("HEAD", "cdn.example.net", "/seg-2.ts"),
                    ("HEAD", "cdn.example.net", "/seg-3.ts"),
                ],
            )

    def test_minute_watched_gql_send_spade_events_and_drop_session(self):
        client = TwitchHeadlessClient()
        captured_gql = []

        def fake_gql(query=None, variables=None, token=None, body_override=None):
            captured_gql.append((query, variables, token))
            if query and "sendSpadeEvents" in query:
                return {"data": {"sendSpadeEvents": {"statusCode": 204}}}
            if query and "dropCurrentSession" in query:
                return {
                    "data": {
                        "currentUser": {
                            "dropCurrentSession": {
                                "currentMinutesWatched": 197,
                                "dropID": "free-1",
                                "channel": {"id": "123"},
                            }
                        }
                    }
                }
            return {}

        with patch.object(client, "gql", side_effect=fake_gql), patch.object(
            client, "discover_beacon_urls", return_value=["https://beacon.twitch.tv/track"]
        ), patch.object(client, "_http", return_value=(204, "")):
            ok, st, label = client.send_minute_watched_beacon(
                "pestily", "999", "123", "456", game_name="Escape from Tarkov", game_id="491931", token="tok"
            )
            self.assertTrue(ok)
            self.assertEqual(st, 204)
            self.assertEqual(label, "gql:204+beacon:204")
            self.assertTrue(any("sendSpadeEvents" in (q or "") for q, _, _ in captured_gql))

            sess = client.fetch_current_drop_session("tok", "123")
            self.assertEqual(sess, {"dropID": "free-1", "currentMinutesWatched": 197, "channelID": "123"})

    def test_quick_sync_preserves_acl_nulls_and_preview(self):
        with tempfile.TemporaryDirectory() as td:
            daemon = RouterMinerDaemon(td, skip_boot_network=True)
            daemon.access_token = "tok-1"
            existing_camp = merge_campaigns(
                details=[
                    {
                        **TARKOV_MIXED,
                        "description": "Keep this description",
                        "detailsURL": "https://www.twitch.tv/drops/details",
                        "allow": {
                            "isEnabled": True,
                            "channels": [{"id": "42", "name": "pestily", "displayName": "Pestily"}],
                        },
                    }
                ]
            )[0]
            preview_camp = merge_campaigns(
                public=[{**TARKOV_MIXED, "id": "pub-only", "name": "Preview Campaign"}]
            )[0]
            daemon.campaigns = [existing_camp, preview_camp]

            inv_update = [
                {
                    "id": TARKOV_MIXED["id"],
                    "name": None,
                    "description": None,
                    "status": None,
                    "startAt": None,
                    "endAt": None,
                    "detailsURL": None,
                    "allow": {"isEnabled": True, "channels": None},
                    "timeBasedDrops": [
                        {
                            "id": "free-1",
                            "name": None,
                            "requiredMinutesWatched": None,
                            "self": {"currentMinutesWatched": 10},
                        }
                    ],
                }
            ]
            with patch.object(
                daemon.client,
                "fetch_inventory_only",
                return_value=({"id": "u1", "login": "tester", "displayName": "Tester", "avatarUrl": ""}, inv_update, []),
            ):
                res = daemon.sync_now(quick=True)
            self.assertTrue(res["ok"])
            by_id = {c["id"]: c for c in daemon.campaigns}
            updated = by_id[TARKOV_MIXED["id"]]
            self.assertTrue(updated["allowIsEnabled"])
            self.assertEqual([ch["login"] for ch in updated["allowedChannels"]], ["pestily"])
            self.assertEqual(updated["description"], "Keep this description")
            self.assertEqual(updated["status"], "ACTIVE")
            self.assertEqual(updated["startAt"], TARKOV_MIXED["startAt"])
            self.assertEqual(updated["detailsURL"], "https://www.twitch.tv/drops/details")
            self.assertFalse(updated["isPublicPreview"])
            free_d = next(d for d in updated["drops"] if d["id"] == "free-1")
            self.assertEqual(free_d["currentMinutesWatched"], 10)
            self.assertEqual(free_d["requiredMinutesWatched"], 15)
            self.assertEqual(free_d["name"], "Quest Drops")
            self.assertTrue(by_id["pub-only"]["isPublicPreview"])
            daemon.shutdown()

    def test_token_refresh_proactive_and_reactive(self):
        with tempfile.TemporaryDirectory() as td:
            daemon = RouterMinerDaemon(td, skip_boot_network=True)
            daemon.access_token = "old-token"
            daemon.refresh_token = "old-refresh"
            daemon.token_expires_at = time.time() - 10  # expired -> triggers proactive refresh

            refresh_calls = []

            def fake_refresh(rt):
                refresh_calls.append(rt)
                return {
                    "access_token": f"tok-{len(refresh_calls)}",
                    "refresh_token": f"ref-{len(refresh_calls)}",
                    "expires_in": 14400,
                }

            inv_tokens = []

            def fake_inv(tok):
                inv_tokens.append(tok)
                if len(inv_tokens) == 2:
                    # Simulate sudden 401/null currentUser on second sync
                    raise TwitchAuthError("currentUser is null")
                return ({"id": "1", "login": "u", "displayName": "U", "avatarUrl": ""}, [], [])

            with patch.object(daemon.client, "refresh_oauth_token", side_effect=fake_refresh), patch.object(
                daemon.client, "fetch_inventory_only", side_effect=fake_inv
            ):
                res1 = daemon.sync_now(quick=True)
                self.assertTrue(res1["ok"])
                self.assertEqual(daemon.access_token, "tok-1")
                self.assertIsNotNone(daemon.token_expires_at)
                self.assertGreater(daemon.token_expires_at, time.time() + 10000)

                # Now simulate reactive refresh on TwitchAuthError
                res2 = daemon.sync_now(quick=True)
                self.assertTrue(res2["ok"])
                self.assertEqual(daemon.access_token, "tok-2")
                self.assertEqual(refresh_calls, ["old-refresh", "ref-1"])

            persisted = daemon.storage.load()
            self.assertEqual(persisted["auth"]["accessToken"], "tok-2")
            self.assertIsNotNone(persisted["auth"]["tokenExpiresAt"])
            daemon.shutdown()

    def test_claim_resilience_backoff_and_live_mark_claimed(self):
        with tempfile.TemporaryDirectory() as td:
            daemon = RouterMinerDaemon(td, skip_boot_network=True)
            daemon.access_token = "tok"
            raw = {
                **TARKOV_MIXED,
                "id": "camp-claim",
                "timeBasedDrops": [
                    {
                        "id": "d-err",
                        "name": "Err Drop",
                        "requiredMinutesWatched": 15,
                        "requiredSubs": 0,
                        "self": {"currentMinutesWatched": 15, "dropInstanceID": "inst-err", "isClaimed": False, "hasPreconditionsMet": True},
                    },
                    {
                        "id": "d-perm",
                        "name": "Perm Drop",
                        "requiredMinutesWatched": 15,
                        "requiredSubs": 0,
                        "self": {"currentMinutesWatched": 15, "dropInstanceID": "inst-perm", "isClaimed": False, "hasPreconditionsMet": True},
                    },
                    {
                        "id": "d-ok",
                        "name": "OK Drop",
                        "requiredMinutesWatched": 15,
                        "requiredSubs": 0,
                        "self": {"currentMinutesWatched": 15, "dropInstanceID": "inst-ok", "isClaimed": False, "hasPreconditionsMet": True},
                    },
                ],
            }
            daemon.campaigns = merge_campaigns(inventory_in_progress=[raw])
            calls = []

            def fake_claim(_tok, inst_id):
                calls.append(inst_id)
                if inst_id == "inst-err":
                    raise RuntimeError("HTTP 502")
                if inst_id == "inst-perm":
                    return {"ok": False, "status": "NOT_ELIGIBLE", "permanent": True, "message": "not eligible"}
                return {"ok": True, "status": "ELIGIBLE_FOR_ALL", "message": "ok"}

            with patch.object(daemon.client, "claim_drop", side_effect=fake_claim):
                daemon._claim_ready_drops()
                self.assertEqual(set(calls), {"inst-err", "inst-perm", "inst-ok"})
                ok_drop = next(d for d in daemon.campaigns[0]["drops"] if d["id"] == "d-ok")
                self.assertTrue(ok_drop["isClaimed"])
                self.assertFalse(ok_drop["isClaimable"])
                self.assertEqual(len(daemon.claim_history), 1)

                # Immediate re-run must skip both backed-off and permanently failed drops
                calls.clear()
                daemon._claim_ready_drops()
                self.assertEqual(calls, [])

            # Verify _mark_claimed updates freshly replaced live campaign dict
            fresh_camp = merge_campaigns(inventory_in_progress=[raw])[0]
            daemon.campaigns = [fresh_camp]
            daemon._mark_claimed("camp-claim", "d-err", "inst-err", "manual")
            self.assertTrue(next(d for d in daemon.campaigns[0]["drops"] if d["id"] == "d-err")["isClaimed"])
            daemon.shutdown()

    def test_start_stop_race_and_finally_reset(self):
        with tempfile.TemporaryDirectory() as td:
            daemon = RouterMinerDaemon(td, skip_boot_network=True)
            daemon.access_token = "tok"
            entered = threading.Event()
            release_first = threading.Event()
            call_count = 0

            def fake_sync(quick=False):
                nonlocal call_count
                call_count += 1
                if call_count == 1:
                    entered.set()
                    release_first.wait(2.0)
                return {"ok": True}

            with patch.object(daemon, "sync_now", side_effect=fake_sync), patch.object(
                daemon, "_pick_channel_for_target", return_value=(False, True)
            ):
                r1 = daemon.start_mining()
                self.assertTrue(r1["ok"])
                self.assertTrue(entered.wait(1.0))

                # Rapid stop -> start while first thread is blocked inside sync_now
                daemon.stop_mining()
                r2 = daemon.start_mining()
                self.assertTrue(r2["ok"])
                self.assertNotIn("이미", r2.get("message", ""))

                release_first.set()
                time.sleep(0.15)
                self.assertTrue(daemon.miner["running"])
                self.assertGreaterEqual(call_count, 2)
                daemon.stop_mining()
                time.sleep(0.1)
                self.assertFalse(daemon.miner["running"])
            daemon.shutdown()

    def test_settings_validation_and_noop_skip(self):
        with tempfile.TemporaryDirectory() as td:
            daemon = RouterMinerDaemon(td, skip_boot_network=True)
            with self.assertRaises(ValueError):
                validate_settings({"syncIntervalSec": "abc"}, DEFAULT_SETTINGS)
            with self.assertRaises(ValueError):
                validate_settings({"syncIntervalSec": True}, DEFAULT_SETTINGS)
            with self.assertRaises(ValueError):
                validate_settings({"preferredChannels": "pestily"}, DEFAULT_SETTINGS)
            with self.assertRaises(ValueError):
                validate_settings({"preferredChannels": [123]}, DEFAULT_SETTINGS)
            with self.assertRaises(ValueError):
                validate_settings({"autoClaim": "yes"}, DEFAULT_SETTINGS)

            before = dict(daemon.settings)
            with self.assertRaises(ValueError):
                daemon.update_settings({"syncIntervalSec": "bad"})
            self.assertEqual(daemon.settings, before)

            with patch.object(daemon.storage, "save") as mock_save:
                daemon.update_settings({"syncIntervalSec": DEFAULT_SETTINGS["syncIntervalSec"]})
                mock_save.assert_not_called()
                daemon.update_settings({"syncIntervalSec": 90})
                mock_save.assert_called_once()
            daemon.shutdown()

    def test_watchdog_validation(self):
        camp = merge_campaigns([TARKOV_MIXED])[0]
        live_ok = {
            "id": "10",
            "login": "pestily",
            "gameId": "491931",
            "gameName": "Escape from Tarkov",
            "dropsEnabled": True,
            "verifiedCampaignIds": [TARKOV_MIXED["id"]],
        }
        self.assertTrue(is_watchdog_channel_valid(live_ok, camp, DEFAULT_SETTINGS))
        self.assertFalse(is_watchdog_channel_valid({**live_ok, "dropsEnabled": False}, camp, DEFAULT_SETTINGS))
        self.assertFalse(
            is_watchdog_channel_valid(live_ok, camp, {**DEFAULT_SETTINGS, "blockedChannels": ["pestily"]})
        )
        self.assertFalse(
            is_watchdog_channel_valid({**live_ok, "verifiedCampaignIds": ["other-camp"]}, camp, DEFAULT_SETTINGS)
        )
        # Non-English DROPS_ENABLED directory streams may omit freeform "DropsEnabled" tag
        intl_stream = {**live_ok, "dropsEnabled": False, "fromDropsDirectory": True, "verifiedCampaignIds": ["sub-camp"]}
        self.assertTrue(is_watchdog_channel_valid(intl_stream, camp, DEFAULT_SETTINGS))
        empty_gid_camp = {**camp, "game": {"id": "", "name": "", "displayName": ""}}
        self.assertFalse(
            is_watchdog_channel_valid({**live_ok, "gameId": "", "gameName": ""}, empty_gid_camp, DEFAULT_SETTINGS)
        )

    def test_beacon_discovery_and_validation(self):
        client = TwitchHeadlessClient()
        self.assertEqual(client.send_minute_watched_beacon("pestily", "", "123", "456"), (False, 0, ""))
        self.assertEqual(client.send_minute_watched_beacon("pestily", "999", "", "456"), (False, 0, ""))
        self.assertEqual(client.send_minute_watched_beacon("pestily", "999", "123", ""), (False, 0, ""))

        def fake_http(url, **kwargs):
            if "twitch.tv/pestily" in url:
                return 200, '<script src="https://static.twitchcdn.net/config/settings.deadbeef1234.js"></script>'
            if "settings.deadbeef1234.js" in url:
                return 200, '{"spade_url":"https://video-edge.example/track","beacon_url":"https://trowel.twitch.tv/track"}'
            return 404, ""

        with patch.object(client, "_http", side_effect=fake_http):
            urls = client.discover_beacon_urls("pestily", force=True)
            self.assertEqual(urls[0], "https://video-edge.example/track")
            self.assertIn("https://trowel.twitch.tv/track", urls)
            self.assertGreater(client._beacon_cache_ttl, 3600)

        with patch.object(client, "_http", side_effect=OSError("offline")):
            client.discover_beacon_urls("pestily", force=True)
            self.assertLessEqual(client._beacon_cache_ttl, 300)

    def test_storage_permissions_and_cleanup(self):
        with tempfile.TemporaryDirectory() as td:
            storage = RouterStorage(td)
            open_modes = []
            real_open = os.open

            def spy_open(path, flags, mode=0o777, *args, **kwargs):
                open_modes.append(mode)
                return real_open(path, flags, mode, *args, **kwargs)

            with patch("os.open", side_effect=spy_open):
                storage.save(
                    {
                        "auth": {
                            "accessToken": "secret",
                            "refreshToken": "ref",
                            "tokenExpiresAt": 123456.5,
                            "user": {"id": "1", "login": "u"},
                        },
                        "settings": dict(DEFAULT_SETTINGS),
                        "claimHistory": [],
                    }
                )
            self.assertIn(0o600, open_modes)
            self.assertFalse(os.path.exists(storage.state_path + ".tmp"))
            loaded = storage.load()
            self.assertEqual(loaded["auth"]["tokenExpiresAt"], 123456.5)

            # Simulate failure mid-dump and verify .tmp cleanup
            with patch("json.dump", side_effect=OSError("disk full")):
                with self.assertRaises(OSError):
                    storage.save({"auth": {}, "settings": dict(DEFAULT_SETTINGS), "claimHistory": []})
            self.assertFalse(os.path.exists(storage.state_path + ".tmp"))

    def test_http_error_closes_response_and_cap(self):
        client = TwitchHeadlessClient()
        closed = {"flag": False}

        class FakeErrResp:
            def read(self, n=-1):
                return b"err"

            def close(self):
                closed["flag"] = True

        err = urllib.error.HTTPError("https://example.com", 404, "Not Found", {}, FakeErrResp())
        with patch("urllib.request.urlopen", side_effect=err):
            st, body = client._http("https://example.com", method="HEAD")
        self.assertEqual(st, 404)
        self.assertEqual(body, "")
        self.assertTrue(closed["flag"])

        class HugeResp:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self, n=-1):
                return b"x" * (MAX_HTTP_BYTES + 10)

        with patch("urllib.request.urlopen", return_value=HugeResp()):
            with self.assertRaises(RuntimeError):
                client._http("https://example.com")

    def test_http_server_endpoints_and_security(self):
        with tempfile.TemporaryDirectory() as td:
            daemon = RouterMinerDaemon(td, skip_boot_network=True)
            ui_path = os.path.join(os.path.dirname(__file__), "ui.html")
            server = AutoDropsHTTPServer(("127.0.0.1", 0), make_handler(daemon, ui_path))
            self.assertFalse(server.block_on_close)
            port = server.server_address[1]
            t = threading.Thread(target=server.serve_forever, daemon=True)
            t.start()
            try:
                base = f"http://127.0.0.1:{port}"
                with urllib.request.urlopen(base + "/") as r:
                    html = r.read().decode("utf-8")
                    self.assertEqual(r.status, 200)
                    self.assertIn("AutoDrops Router", html)
                    self.assertEqual(r.headers.get("X-Content-Type-Options"), "nosniff")
                    self.assertEqual(r.headers.get("X-Frame-Options"), "DENY")
                    self.assertEqual(r.headers.get("Referrer-Policy"), "no-referrer")
                    self.assertIn("default-src 'self'", r.headers.get("Content-Security-Policy") or "")

                with urllib.request.urlopen(base + "/api/state") as r:
                    st = json.loads(r.read().decode("utf-8"))
                    self.assertFalse(st["isLoggedIn"])
                    self.assertIn("settings", st)

                # Valid POST with CSRF + JSON
                req = urllib.request.Request(
                    base + "/api/settings",
                    data=json.dumps({"syncIntervalSec": 120}).encode("utf-8"),
                    headers=CSRF_HEADERS,
                    method="POST",
                )
                with urllib.request.urlopen(req) as r:
                    res = json.loads(r.read().decode("utf-8"))
                    self.assertEqual(res["settings"]["syncIntervalSec"], 120)

                # Invalid settings type -> 400
                req_bad = urllib.request.Request(
                    base + "/api/settings",
                    data=json.dumps({"syncIntervalSec": "not-an-int"}).encode("utf-8"),
                    headers=CSRF_HEADERS,
                    method="POST",
                )
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(req_bad)
                self.assertEqual(ctx.exception.code, 400)
                ctx.exception.close()

                # Duplicate Host headers rejection -> 403
                with socket.create_connection(("127.0.0.1", port), timeout=5) as sock:
                    sock.sendall(
                        f"GET /api/state HTTP/1.1\r\n"
                        f"Host: 127.0.0.1:{port}\r\n"
                        f"Host: evil.example:{port}\r\n"
                        f"Connection: close\r\n\r\n".encode("ascii")
                    )
                    raw = sock.recv(4096).decode("ascii", errors="replace")
                self.assertIn("403", raw.splitlines()[0])

                # DNS rebinding Host rejection -> 403
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                conn.putrequest("GET", "/api/state", skip_host=True)
                conn.putheader("Host", f"evil.example:{port}")
                conn.endheaders()
                resp = conn.getresponse()
                resp.read()
                self.assertEqual(resp.status, 403)
                conn.close()

                # Missing CSRF header -> 403
                req_nocsrf = urllib.request.Request(
                    base + "/api/logs/clear",
                    data=b"{}",
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(req_nocsrf)
                self.assertEqual(ctx.exception.code, 403)
                ctx.exception.close()

                # Non-JSON Content-Type -> 415
                req_text = urllib.request.Request(
                    base + "/api/logs/clear",
                    data=b"{}",
                    headers={"Content-Type": "text/plain", "X-AutoDrops-CSRF": "1"},
                    method="POST",
                )
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(req_text)
                self.assertEqual(ctx.exception.code, 415)
                ctx.exception.close()

                # Cross-origin Origin -> 403
                req_origin = urllib.request.Request(
                    base + "/api/logs/clear",
                    data=b"{}",
                    headers={**CSRF_HEADERS, "Origin": "https://evil.example"},
                    method="POST",
                )
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(req_origin)
                self.assertEqual(ctx.exception.code, 403)
                ctx.exception.close()

                # Sec-Fetch-Site cross-site -> 403
                req_sfs = urllib.request.Request(
                    base + "/api/logs/clear",
                    data=b"{}",
                    headers={**CSRF_HEADERS, "Sec-Fetch-Site": "cross-site"},
                    method="POST",
                )
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(req_sfs)
                self.assertEqual(ctx.exception.code, 403)
                ctx.exception.close()

                # Malformed Content-Length -> 400
                with socket.create_connection(("127.0.0.1", port), timeout=5) as sock:
                    sock.sendall(
                        f"POST /api/logs/clear HTTP/1.1\r\n"
                        f"Host: 127.0.0.1:{port}\r\n"
                        f"Content-Type: application/json\r\n"
                        f"X-AutoDrops-CSRF: 1\r\n"
                        f"Content-Length: abc\r\n"
                        f"Connection: close\r\n\r\n".encode("ascii")
                    )
                    raw = sock.recv(4096).decode("ascii", errors="replace")
                self.assertIn("400", raw.splitlines()[0])

                # Oversized Content-Length -> 413
                with socket.create_connection(("127.0.0.1", port), timeout=5) as sock:
                    sock.sendall(
                        f"POST /api/logs/clear HTTP/1.1\r\n"
                        f"Host: 127.0.0.1:{port}\r\n"
                        f"Content-Type: application/json\r\n"
                        f"X-AutoDrops-CSRF: 1\r\n"
                        f"Content-Length: 100000\r\n"
                        f"Connection: close\r\n\r\n".encode("ascii")
                    )
                    raw = sock.recv(4096).decode("ascii", errors="replace")
                self.assertIn("413", raw.splitlines()[0])

                # Clear logs succeeds
                req_clr = urllib.request.Request(
                    base + "/api/logs/clear", data=b"{}", headers=CSRF_HEADERS, method="POST"
                )
                with urllib.request.urlopen(req_clr) as r:
                    self.assertEqual(r.status, 200)
            finally:
                daemon.shutdown()
                server.shutdown()
                server.server_close()

    def test_boot_retries_on_transient_refresh_error(self):
        with tempfile.TemporaryDirectory() as td:
            daemon = RouterMinerDaemon(td, skip_boot_network=True)
            daemon.access_token = "expired-tok"
            daemon.refresh_token = "valid-ref"
            daemon.settings["autoStartOnBoot"] = False

            refresh_attempts = 0

            def fake_refresh(_rt):
                nonlocal refresh_attempts
                refresh_attempts += 1
                if refresh_attempts == 1:
                    raise OSError("temporary DNS failure")
                return {"access_token": "fresh-tok", "refresh_token": "fresh-ref", "expires_in": 14400}

            waits = []

            def fake_wait(secs):
                waits.append(secs)
                return False

            with patch.object(daemon, "refresh_public_tarkov_preview", return_value=True), patch.object(
                daemon.client, "validate_token", return_value=None
            ), patch.object(daemon.client, "refresh_oauth_token", side_effect=fake_refresh), patch.object(
                daemon._stop_event, "wait", side_effect=fake_wait
            ), patch.object(daemon, "sync_now", return_value={"ok": True}) as mock_sync:
                daemon._boot_async()

            self.assertEqual(refresh_attempts, 2)
            self.assertEqual(daemon.access_token, "fresh-tok")
            self.assertTrue(waits)
            mock_sync.assert_called_once_with(quick=False, claim_after=True)
            daemon.shutdown()

    def test_merge_existing_acl_beats_stale_public(self):
        pub_raw = [{**TARKOV_MIXED, "allow": {"isEnabled": False, "channels": None}}]
        ex_raw = [
            {
                **TARKOV_MIXED,
                "_isPublicPreview": False,
                "allow": {
                    "isEnabled": True,
                    "channels": [{"id": "42", "name": "pestily", "displayName": "Pestily"}],
                },
            }
        ]
        merged = merge_campaigns(public=pub_raw, existing_raw=ex_raw)
        self.assertTrue(merged[0]["allowIsEnabled"])
        self.assertEqual([c["login"] for c in merged[0]["allowedChannels"]], ["pestily"])
        self.assertFalse(merged[0]["isPublicPreview"])

    def test_port_parsing_validation(self):
        self.assertEqual(parse_port(1), 1)
        self.assertEqual(parse_port("9000"), 9000)
        self.assertEqual(parse_port(" 65535 "), 65535)
        for bad in (None, "", "   ", 0, -1, 65536, "abc", "90.5", True, False):
            with self.assertRaises(ValueError):
                parse_port(bad)

        with patch.object(sys, "argv", ["autodrops_router.py"]), patch.dict(
            os.environ, {}, clear=False
        ):
            os.environ.pop("AUTODROPS_PORT", None)
            with patch("sys.stderr", new_callable=io.StringIO):
                with self.assertRaises(SystemExit) as ctx:
                    router_main()
                self.assertEqual(ctx.exception.code, 2)

    def test_ui_and_init_hygiene(self):
        router_dir = os.path.dirname(__file__)
        allowed_ips = {"192.168.1.1", "127.0.0.1", "0.0.0.0"}
        ipv4_re = re.compile(r"(?<!Chrome/)\b(?:\d{1,3}\.){3}\d{1,3}\b")
        legacy_port = "87" + "87"

        with open(os.path.join(router_dir, "ui.html"), "r", encoding="utf-8") as f:
            ui = f.read()
        self.assertIn("OpenWrt", ui)
        self.assertEqual(set(ipv4_re.findall(ui)) - allowed_ips, set())
        self.assertNotIn(legacy_port, ui)
        self.assertIsNone(re.search(r"\bon(?:click|change|input)\s*=", ui, re.IGNORECASE))
        self.assertIn("X-AutoDrops-CSRF", ui)
        self.assertIn("safeHttpsUrl", ui)
        self.assertIn("gameEventDrops", ui)
        self.assertIn("window.location.host", ui)

        with open(os.path.join(router_dir, "autodrops.init"), "rb") as f:
            init_raw = f.read()
        self.assertNotIn(b"\r", init_raw)
        init_txt = init_raw.decode("utf-8")
        self.assertEqual(set(ipv4_re.findall(init_txt)) - allowed_ips, set())
        self.assertNotIn(legacy_port, init_txt)
        self.assertIn("python3 -B", init_txt)
        self.assertIn("respawn 3600 15 0", init_txt)
        self.assertIn("network.lan.ipaddr", init_txt)

        with open(os.path.join(router_dir, "autodrops_router.py"), "r", encoding="utf-8") as f:
            py_txt = f.read()
        self.assertEqual(set(ipv4_re.findall(py_txt)) - allowed_ips, set())
        self.assertNotIn(legacy_port, py_txt)
        self.assertIn('default="192.168.1.1"', py_txt)
        self.assertIn("AUTODROPS_PORT", py_txt)

        with open(os.path.join(router_dir, "deploy.ps1"), "r", encoding="utf-8") as f:
            deploy_txt = f.read()
        self.assertEqual(set(ipv4_re.findall(deploy_txt)) - allowed_ips, set())
        self.assertNotIn(legacy_port, deploy_txt)
        self.assertIn('= "192.168.1.1"', deploy_txt)
        self.assertIn("= 22", deploy_txt)
        self.assertIn("$WebPort", deploy_txt)
        self.assertIn("/etc/config/autodrops", deploy_txt)
        self.assertNotIn("-pw ", deploy_txt)
        self.assertIn("-O", deploy_txt)
        self.assertIn("opkg", deploy_txt)
        self.assertIn("apk", deploy_txt)
        self.assertIn("ca-bundle", deploy_txt)

    def test_get_watched_games_and_fetch_game_preview_filters_null_game(self):
        games = get_watched_games(
            {
                "tarkovWatchlistAutoStart": True,
                "enabledGameNames": ["War Thunder", "escape from tarkov", "  war thunder  ", ""],
            }
        )
        self.assertEqual(games, ["Escape from Tarkov", "War Thunder"])

        client = TwitchHeadlessClient()
        seen_tokens = []

        def fake_streams(game_name, limit=25):
            return [{"login": "wt_streamer", "id": "10", "viewersCount": 50, "fromDropsDirectory": True}]

        def fake_ch(login, token=None):
            seen_tokens.append((login, token))
            return (
                {"id": "10", "login": login, "gameName": "War Thunder", "viewersCount": 50},
                [
                    {"id": "badge-only", "name": "AztecEagles1", "game": None},
                    {
                        "id": "real-wt",
                        "name": "WT Drops",
                        "game": {"id": "66366", "name": "War Thunder", "displayName": "War Thunder"},
                    },
                    {
                        "id": "other-game",
                        "name": "Other Drops",
                        "game": {"id": "999", "name": "Rust", "displayName": "Rust"},
                    },
                ],
            )

        with patch.object(client, "fetch_game_drops_streams", side_effect=fake_streams), patch.object(
            client, "fetch_channel_live_and_campaigns", side_effect=fake_ch
        ):
            camps, streams = client.fetch_game_preview("War Thunder", token="tok-abc", limit=10)
        self.assertEqual(len(streams), 1)
        self.assertEqual([c["id"] for c in camps], ["real-wt"])
        self.assertEqual(seen_tokens, [("wt_streamer", "tok-abc")])

    def test_discovery_probe_lifecycle_and_session_status_text_guard(self):
        with tempfile.TemporaryDirectory() as tmp:
            daemon = RouterMinerDaemon(tmp, skip_boot_network=True)
            daemon.access_token = "tok"
            daemon.user = {"id": "1", "login": "tester", "displayName": "tester"}
            daemon.settings["enabledGameNames"] = ["Escape from Tarkov", "War Thunder"]

            fake_wt = {
                "id": "20",
                "streamId": "200",
                "login": "wt_live",
                "displayName": "WTLive",
                "title": "WT Drops",
                "viewersCount": 123,
                "gameId": "66366",
                "gameName": "War Thunder",
                "dropsEnabled": True,
                "fromDropsDirectory": True,
            }

            with patch.object(
                daemon.client,
                "fetch_game_drops_streams",
                side_effect=lambda g, limit=25: [dict(fake_wt)] if g == "War Thunder" else [],
            ), patch.object(
                daemon.client,
                "fetch_channel_live_and_campaigns",
                return_value=(dict(fake_wt), []),
            ):
                ok, changed = daemon._pick_channel_for_target(keep_current=False)
                self.assertTrue(ok)
                self.assertTrue(changed)
                self.assertEqual(daemon.miner["phase"], "probing")
                self.assertEqual(daemon._probe_game, "War Thunder")
                self.assertEqual(daemon.miner["activeChannel"]["login"], "wt_live")

                # Still inside probe window -> keep probing
                ok2, changed2 = daemon._pick_channel_for_target(keep_current=True)
                self.assertTrue(ok2)
                self.assertFalse(changed2)

                # Simulate probe timeout -> enters cooldown and falls back to waiting
                daemon._probe_started_at = time.time() - PROBE_DURATION_SEC - 5
                ok3, changed3 = daemon._pick_channel_for_target(keep_current=True)
                self.assertFalse(ok3)
                self.assertTrue(changed3)
                self.assertEqual(daemon.miner["phase"], "waiting_for_campaign")
                self.assertIn("war thunder", daemon._probe_cooldowns)

                # When a new campaign appears, switch cleanly back to watching
                daemon.campaigns = merge_campaigns(
                    [],
                    [
                        {
                            "id": "wt-new",
                            "name": "WT Event",
                            "status": "ACTIVE",
                            "startAt": "2026-01-01T00:00:00Z",
                            "endAt": "2030-01-01T00:00:00Z",
                            "game": {"id": "66366", "name": "War Thunder", "displayName": "War Thunder"},
                            "timeBasedDrops": [
                                {"id": "wt-d1", "name": "WT Drop 1", "requiredMinutesWatched": 60, "requiredSubs": 0}
                            ],
                        }
                    ],
                )
                ok4, changed4 = daemon._pick_channel_for_target(keep_current=False)
                self.assertTrue(ok4)
                self.assertTrue(changed4)
                self.assertEqual(daemon.miner["phase"], "watching")
                self.assertIsNone(daemon._probe_game)

            # Verify update_settings clears cooldown for newly added game
            daemon._probe_cooldowns["rust"] = time.time() + 999
            daemon.update_settings({"enabledGameNames": ["Escape from Tarkov", "War Thunder", "Rust"]})
            self.assertNotIn("rust", daemon._probe_cooldowns)

            # Verify mining loop session handler: sibling drop doesn't clobber active statusText,
            # and unknown dropID triggers immediate sync.
            daemon.campaigns = merge_campaigns(
                [],
                [
                    {
                        "id": "eft-day1",
                        "name": "Day 1",
                        "status": "ACTIVE",
                        "startAt": "2026-01-01T00:00:00Z",
                        "endAt": "2030-01-01T00:00:00Z",
                        "game": {"id": "491931", "name": "Escape from Tarkov", "displayName": "Escape from Tarkov"},
                        "timeBasedDrops": [
                            {
                                "id": "drop-5",
                                "name": "Drop 5",
                                "requiredMinutesWatched": 300,
                                "requiredSubs": 0,
                                "self": {"currentMinutesWatched": 295, "isClaimed": False, "hasPreconditionsMet": True},
                            },
                            {
                                "id": "quest-drop",
                                "name": "Quest Drops",
                                "requiredMinutesWatched": 15,
                                "requiredSubs": 0,
                                "self": {"currentMinutesWatched": 295, "isClaimed": False, "hasPreconditionsMet": True},
                            },
                        ],
                    }
                ],
            )
            stop_ev = threading.Event()
            daemon._mining_stop = stop_ev
            daemon.miner["running"] = True
            daemon.miner["phase"] = "watching"
            daemon.miner["currentCampaignId"] = "eft-day1"
            daemon.miner["currentDropId"] = "drop-5"
            daemon.miner["activeChannel"] = dict(fake_wt, gameId="491931", gameName="Escape from Tarkov")
            daemon.miner["statusText"] = "WTLive 시청 중 · Drop 5 (295/300분)"

            call_idx = {"n": 0}
            fake_clock = {"t": 1000.0}
            orig_stop_wait = stop_ev.wait

            def fast_wait(timeout=None):
                fake_clock["t"] += 35.0
                return orig_stop_wait(0.01)

            def fake_session(tok, cid):
                call_idx["n"] += 1
                if call_idx["n"] == 1:
                    return {"dropID": "quest-drop", "currentMinutesWatched": 296, "channelID": cid}
                return {"dropID": "unknown-day2-drop", "currentMinutesWatched": 1, "channelID": cid}

            orig_add_log = daemon.add_log

            def spy_add_log(level, msg):
                orig_add_log(level, msg)
                if "신규 드롭스 세션 감지" in msg:
                    stop_ev.set()

            with patch.object(daemon, "add_log", side_effect=spy_add_log), patch.object(
                daemon.client, "fetch_current_drop_session", side_effect=fake_session
            ), patch.object(
                daemon, "sync_now", return_value={"ok": True}
            ), patch.object(daemon, "_claim_ready_drops"), patch.object(
                daemon, "_pick_channel_for_target", return_value=(True, False)
            ), patch.object(
                daemon.client, "fetch_hls_variant_url", return_value=None
            ), patch.object(
                daemon.client, "send_minute_watched_beacon", return_value=(True, 204, "gql:204+beacon:204")
            ), patch.object(
                daemon.client, "fetch_channel_live_and_campaigns", return_value=(dict(fake_wt, gameId="491931", gameName="Escape from Tarkov"), [])
            ), patch.object(
                stop_ev, "wait", side_effect=fast_wait
            ), patch("autodrops_router.time.time", side_effect=lambda: fake_clock["t"]):
                t = threading.Thread(target=daemon._mining_loop, args=(stop_ev,), daemon=True)
                t.start()
                t.join(timeout=8.0)

            self.assertEqual(daemon.miner["statusText"], "WTLive 시청 중 · Drop 5 (295/300분)")
            self.assertTrue(any("신규 드롭스 세션 감지" in l["message"] for l in daemon.logs))
            daemon.shutdown()

    def test_device_auth_poll_retries_transient_errors_and_stops_on_fatal(self):
        with tempfile.TemporaryDirectory() as tmp:
            daemon = RouterMinerDaemon(tmp, skip_boot_network=True)
            cancel_ev = threading.Event()
            daemon._device_cancel = cancel_ev
            daemon.device_auth = {"status": "pending", "message": "wait"}

            outcomes = [
                urllib.error.URLError("temporary dns failure"),
                RuntimeError("Device poll HTTP 503: unavailable"),
                {"access_token": "tok-ok", "refresh_token": "ref-ok", "expires_in": 3600},
            ]
            idx = {"n": 0}

            def fake_poll(_code):
                val = outcomes[idx["n"]]
                idx["n"] += 1
                if isinstance(val, Exception):
                    raise val
                return val

            with patch.object(daemon.client, "poll_device_auth", side_effect=fake_poll), patch.object(
                daemon, "_complete_login"
            ) as mock_complete, patch.object(cancel_ev, "wait", return_value=False):
                daemon._poll_device_auth_loop("dev-1", 3, time.time() + 120, cancel_ev)

            self.assertEqual(idx["n"], 3)
            mock_complete.assert_called_once_with("tok-ok", "ref-ok", expires_in=3600)
            self.assertTrue(any("일시 네트워크 오류" in l["message"] for l in daemon.logs))

            # Fatal error must abort immediately with status == "error"
            cancel_ev2 = threading.Event()
            daemon._device_cancel = cancel_ev2
            daemon.device_auth = {"status": "pending", "message": "wait"}
            with patch.object(
                daemon.client,
                "poll_device_auth",
                side_effect=DevicePollFatalError("사용자가 Twitch 기기 승인을 거부했습니다."),
            ), patch.object(cancel_ev2, "wait", return_value=False):
                daemon._poll_device_auth_loop("dev-2", 3, time.time() + 120, cancel_ev2)

            self.assertEqual(daemon.device_auth["status"], "error")
            self.assertIn("거부", daemon.device_auth["message"])
            daemon.shutdown()

    def test_channel_query_omits_self_without_token_and_falls_back(self):
        client = TwitchHeadlessClient()
        calls = []

        def fake_gql(query=None, variables=None, token=None, body_override=None):
            calls.append((query, token))
            if len(calls) == 1:
                return {"data": {"user": None, "channel": {"viewerDropCampaigns": [{"id": "c1"}]}}}
            if len(calls) == 2:
                return {
                    "errors": [{"message": "service error"}],
                    "data": {"user": None, "channel": {"viewerDropCampaigns": None}},
                }
            return {"data": {"user": None, "channel": {"viewerDropCampaigns": [{"id": "c1"}]}}}

        with patch.object(client, "gql", side_effect=fake_gql):
            _, camps1 = client.fetch_channel_live_and_campaigns("pestily", token=None)
            self.assertEqual([c["id"] for c in camps1], ["c1"])
            self.assertNotIn("isAccountConnected", calls[0][0])
            self.assertIsNone(calls[0][1])

            _, camps2 = client.fetch_channel_live_and_campaigns("pestily", token="tok-abc")
            self.assertEqual([c["id"] for c in camps2], ["c1"])
            self.assertIn("isAccountConnected", calls[1][0])
            self.assertEqual(calls[1][1], "tok-abc")
            self.assertNotIn("isAccountConnected", calls[2][0])
            self.assertIsNone(calls[2][1])

    def test_observed_drop_minutes_prevents_public_preview_reset_bounce(self):
        with tempfile.TemporaryDirectory() as tmp:
            daemon = RouterMinerDaemon(tmp, skip_boot_network=True)
            daemon.access_token = "tok"
            daemon.user = {"id": "1", "login": "tester", "displayName": "tester"}
            daemon.public_raw_campaigns = [TARKOV_MIXED]
            daemon._observed_drop_minutes["free-1"] = 4042

            merged = merge_campaigns([], [], [], [TARKOV_MIXED])
            with patch.object(
                daemon.client, "fetch_full_account_data", return_value=(daemon.user, merged, [])
            ), patch.object(daemon, "refresh_public_tarkov_preview", return_value=True):
                res = daemon.sync_now(quick=False, claim_after=False)
            self.assertTrue(res["ok"])
            free_drop = [d for d in daemon.campaigns[0]["drops"] if d["id"] == "free-1"][0]
            self.assertEqual(free_drop["currentMinutesWatched"], 4042)
            self.assertFalse(free_drop["isClaimable"])
            self.assertIsNone(select_next_target_campaign(daemon.campaigns, daemon.settings, 1798448400.0))
            daemon.shutdown()


if __name__ == "__main__":
    unittest.main()
