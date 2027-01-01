#!/usr/bin/env python3
"""
AutoDrops Router Edition — 24/7 Headless Twitch Drops Auto-Farmer & Web UI
Zero external dependencies (Python 3 stdlib only). Optimized for OpenWrt routers.
"""

from __future__ import annotations

import argparse
import base64
import datetime as dt
import http.client
import http.server
import ipaddress
import json
import os
import random
import re
import signal
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Set, Tuple

try:
    import gzip
except ImportError:  # pragma: no cover
    gzip = None  # type: ignore[assignment]

TWITCH_TV_CLIENT_ID = "ue6666qo983tsx6so1t0vnawi233wa"
TWITCH_TV_ORIGIN = "https://android.tv.twitch.tv"
CLAIM_DROP_PERSISTED_HASH = "a455deea71bdc9015b78eb49f4acfbce8baa7ccbedd28e549bb025bd0f751930"
TWITCH_GQL_URL = "https://gql.twitch.tv/gql"
TWITCH_DEVICE_URL = "https://id.twitch.tv/oauth2/device"
TWITCH_TOKEN_URL = "https://id.twitch.tv/oauth2/token"
TWITCH_VALIDATE_URL = "https://id.twitch.tv/oauth2/validate"
DEFAULT_BEACON_URLS = [
    "https://beacon.twitch.tv/track",
    "https://trowel.twitch.tv/track",
]
CA_BUNDLE_PATH = "/etc/ssl/certs/ca-certificates.crt"
BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36"
)

MAX_HTTP_BYTES = 2 * 1024 * 1024
MAX_POST_BYTES = 65536
TOKEN_REFRESH_MARGIN_SEC = 300
MIN_STALL_ELAPSED_SEC = 360
MAX_CLAIM_RETRIES = 5
BEACON_CACHE_OK_TTL_SEC = 6 * 3600
BEACON_CACHE_FALLBACK_TTL_SEC = 300
PROBE_DURATION_SEC = 180
PROBE_COOLDOWN_SEC = 1200

DEFAULT_SETTINGS: Dict[str, Any] = {
    "autoClaim": True,
    "autoStartOnBoot": True,
    "tarkovWatchlistAutoStart": True,
    "syncIntervalSec": 60,
    "hideSubOnlyDrops": False,
    "preferredChannels": ["pestily", "lvndmark"],
    "blockedChannels": [],
    "enabledGameNames": ["Escape from Tarkov"],
    "enabledCampaignIds": [],
    "disabledCampaignIds": [],
    "campaignPriorityOrder": [],
}

_BOOL_SETTING_KEYS = (
    "autoClaim",
    "autoStartOnBoot",
    "tarkovWatchlistAutoStart",
    "hideSubOnlyDrops",
)
_STR_LIST_SETTING_KEYS = (
    "preferredChannels",
    "blockedChannels",
    "enabledGameNames",
    "enabledCampaignIds",
    "disabledCampaignIds",
    "campaignPriorityOrder",
)
_LOWER_CHANNEL_KEYS = ("preferredChannels", "blockedChannels")

ACCOUNT_FULL_QUERY = """query AutoDropsAccountFull {
  currentUser {
    id
    login
    displayName
    profileImageURL(width: 70)
    dropCampaigns {
      id
      name
      status
      startAt
      endAt
      detailsURL
      accountLinkURL
      game { id name displayName boxArtURL(width: 144, height: 192) }
      self { isAccountConnected }
    }
    inventory {
      dropCampaignsInProgress {
        id
        name
        status
        startAt
        endAt
        detailsURL
        accountLinkURL
        game { id name displayName boxArtURL(width: 144, height: 192) }
        allow { isEnabled channels { id name displayName } }
        self { isAccountConnected }
        timeBasedDrops {
          id
          name
          startAt
          endAt
          requiredMinutesWatched
          requiredSubs
          preconditionDrops { id }
          benefitEdges { benefit { id name imageAssetURL } }
          self {
            currentMinutesWatched
            dropInstanceID
            isClaimed
            hasPreconditionsMet
          }
        }
      }
      gameEventDrops {
        id
        name
        imageURL
        lastAwardedAt
        totalCount
        game { id name displayName }
      }
    }
  }
}"""

INVENTORY_ONLY_QUERY = """query AutoDropsInventoryOnly {
  currentUser {
    id
    login
    displayName
    profileImageURL(width: 70)
    inventory {
      dropCampaignsInProgress {
        id
        name
        status
        startAt
        endAt
        detailsURL
        accountLinkURL
        game { id name displayName boxArtURL(width: 144, height: 192) }
        allow { isEnabled channels { id name displayName } }
        self { isAccountConnected }
        timeBasedDrops {
          id
          name
          startAt
          endAt
          requiredMinutesWatched
          requiredSubs
          preconditionDrops { id }
          benefitEdges { benefit { id name imageAssetURL } }
          self {
            currentMinutesWatched
            dropInstanceID
            isClaimed
            hasPreconditionsMet
          }
        }
      }
      gameEventDrops {
        id
        name
        imageURL
        lastAwardedAt
        totalCount
        game { id name displayName }
      }
    }
  }
}"""

CAMPAIGN_DETAILS_QUERY = """query AutoDropsCampaignDetails($login: String!, $campaignId: ID!) {
  user(login: $login) {
    dropCampaign(id: $campaignId) {
      id
      name
      description
      status
      startAt
      endAt
      detailsURL
      accountLinkURL
      owner { name }
      game { id name displayName boxArtURL(width: 144, height: 192) }
      allow { isEnabled channels { id name displayName } }
      self { isAccountConnected }
      timeBasedDrops {
        id
        name
        startAt
        endAt
        requiredMinutesWatched
        requiredSubs
        preconditionDrops { id }
        benefitEdges { benefit { id name imageAssetURL } }
        self {
          currentMinutesWatched
          dropInstanceID
          isClaimed
          hasPreconditionsMet
        }
      }
    }
  }
}"""

CLAIM_DROP_MUTATION = """mutation ClaimDrop($input: ClaimDropRewardsInput!) {
  claimDropRewards(input: $input) {
    status
  }
}"""

SEND_SPADE_EVENTS_MUTATION = """mutation SendEvents($input: SendSpadeEventsInput!) {
  sendSpadeEvents(input: $input) {
    statusCode
  }
}"""

DROP_CURRENT_SESSION_QUERY = """query DropCurrentSession($channelID: ID!) {
  currentUser {
    dropCurrentSession(channelID: $channelID) {
      currentMinutesWatched
      dropID
      channel { id }
    }
  }
}"""

GAME_DROPS_STREAMS_QUERY = """query GameDropsStreams($name: String!, $first: Int!) {
  game(name: $name) {
    id
    name
    displayName
    streams(first: $first, options: { systemFilters: [DROPS_ENABLED], sort: VIEWER_COUNT }) {
      edges {
        node {
          id
          title
          viewersCount
          broadcaster { id login displayName }
          freeformTags { name }
        }
      }
    }
  }
}"""

USERS_LIVE_STATUS_QUERY = """query UsersLiveStatus($ids: [ID!]!) {
  users(ids: $ids) {
    id
    login
    displayName
    stream {
      id
      title
      viewersCount
      game { id name displayName }
      freeformTags { name }
    }
  }
}"""

CHANNEL_LIVE_AND_DROPS_PUBLIC_QUERY = """query ChannelLiveAndDrops($login: String!) {
  user(login: $login) {
    id
    login
    displayName
    stream {
      id
      title
      viewersCount
      game { id name displayName }
      freeformTags { name }
    }
  }
  channel(name: $login) {
    id
    name
    viewerDropCampaigns {
      id
      name
      status
      startAt
      endAt
      detailsURL
      accountLinkURL
      game { id name displayName boxArtURL(width: 144, height: 192) }
      allow { isEnabled channels { id name displayName } }
      timeBasedDrops {
        id
        name
        startAt
        endAt
        requiredMinutesWatched
        requiredSubs
        preconditionDrops { id }
        benefitEdges { benefit { id name imageAssetURL } }
      }
    }
  }
}"""

CHANNEL_LIVE_AND_DROPS_QUERY = """query ChannelLiveAndDrops($login: String!) {
  user(login: $login) {
    id
    login
    displayName
    stream {
      id
      title
      viewersCount
      game { id name displayName }
      freeformTags { name }
    }
  }
  channel(name: $login) {
    id
    name
    viewerDropCampaigns {
      id
      name
      status
      startAt
      endAt
      detailsURL
      accountLinkURL
      game { id name displayName boxArtURL(width: 144, height: 192) }
      allow { isEnabled channels { id name displayName } }
      self { isAccountConnected }
      timeBasedDrops {
        id
        name
        startAt
        endAt
        requiredMinutesWatched
        requiredSubs
        preconditionDrops { id }
        benefitEdges { benefit { id name imageAssetURL } }
      }
    }
  }
}"""

PLAYBACK_TOKEN_QUERY = """query PlaybackToken($channelName: String!) {
  streamPlaybackAccessToken(
    channelName: $channelName,
    params: { platform: "web", playerBackend: "mediaplayer", playerType: "site" }
  ) {
    value
    signature
  }
}"""


class TwitchAuthError(RuntimeError):
    """Raised when Twitch rejects an OAuth token or returns null currentUser."""


# ---------------------------------------------------------------------------
# Pure Domain Logic
# ---------------------------------------------------------------------------

def now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")


def parse_iso_ts(value: Optional[str]) -> Optional[float]:
    if not value or not isinstance(value, str):
        return None
    try:
        s = value.strip()
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return dt.datetime.fromisoformat(s).timestamp()
    except ValueError:
        return None


def _safe_int(val: Any, default: int = 0) -> int:
    if val is None or isinstance(val, bool):
        return default
    try:
        return int(val)
    except (TypeError, ValueError):
        return default


def _clone_settings(st: Dict[str, Any]) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    for k, v in st.items():
        out[k] = list(v) if isinstance(v, list) else v
    return out


def validate_settings(partial: Dict[str, Any], base: Dict[str, Any]) -> Dict[str, Any]:
    """Validate and coerce settings onto a copy of base. Raises ValueError on invalid types."""
    if not isinstance(partial, dict):
        raise ValueError("settings payload must be a JSON object")
    updated = _clone_settings(DEFAULT_SETTINGS)
    for k, v in base.items():
        if k in DEFAULT_SETTINGS:
            updated[k] = list(v) if isinstance(v, list) else v

    for k, v in partial.items():
        if k not in DEFAULT_SETTINGS:
            continue
        if k in _BOOL_SETTING_KEYS:
            if not isinstance(v, bool):
                raise ValueError(f"{k} must be a boolean")
            updated[k] = v
        elif k == "syncIntervalSec":
            if isinstance(v, bool):
                raise ValueError("syncIntervalSec must be an integer")
            if isinstance(v, int):
                iv = v
            elif isinstance(v, float) and v.is_integer():
                iv = int(v)
            else:
                raise ValueError("syncIntervalSec must be an integer")
            updated[k] = max(30, min(3600, iv))
        elif k in _STR_LIST_SETTING_KEYS:
            if not isinstance(v, list) or not all(isinstance(item, str) for item in v):
                raise ValueError(f"{k} must be a list of strings")
            seen: Set[str] = set()
            cleaned: List[str] = []
            lower_it = k in _LOWER_CHANNEL_KEYS
            for item in v:
                s = item.strip()
                if lower_it:
                    s = s.lower()
                if s and s not in seen:
                    seen.add(s)
                    cleaned.append(s)
            updated[k] = cleaned
    return updated


def _coerce_persisted_settings(raw: Any) -> Dict[str, Any]:
    merged = _clone_settings(DEFAULT_SETTINGS)
    if not isinstance(raw, dict):
        return merged
    for k, v in raw.items():
        if k not in DEFAULT_SETTINGS:
            continue
        try:
            merged = validate_settings({k: v}, merged)
        except ValueError:
            continue
    return merged


def normalize_game_name(name: Optional[str]) -> str:
    return (name or "").strip().lower()


def is_tarkov_game(name: Optional[str]) -> bool:
    n = normalize_game_name(name)
    return n == "escape from tarkov" or n.startswith("escape from tarkov:")


def get_watched_games(settings: Dict[str, Any]) -> List[str]:
    games: List[str] = []
    seen: Set[str] = set()

    def _add(name: Any) -> None:
        if not isinstance(name, str):
            return
        cleaned = name.strip()
        norm = normalize_game_name(cleaned)
        if cleaned and norm not in seen:
            seen.add(norm)
            games.append(cleaned)

    if settings.get("tarkovWatchlistAutoStart", True):
        _add("Escape from Tarkov")
    for g in settings.get("enabledGameNames", []) or []:
        _add(g)
    return games


def is_time_window_active(
    start_at: Optional[str], end_at: Optional[str], now_ts: float
) -> bool:
    st = parse_iso_ts(start_at)
    if st is not None and now_ts < st:
        return False
    et = parse_iso_ts(end_at)
    if et is not None and now_ts > et:
        return False
    return True


def normalize_drop(
    raw_drop: Dict[str, Any], existing: Optional[Dict[str, Any]] = None
) -> Dict[str, Any]:
    ex = existing or {}
    req_min = _safe_int(
        raw_drop.get("requiredMinutesWatched")
        if raw_drop.get("requiredMinutesWatched") is not None
        else ex.get("requiredMinutesWatched"),
        0,
    )
    req_subs = _safe_int(
        raw_drop.get("requiredSubs")
        if raw_drop.get("requiredSubs") is not None
        else ex.get("requiredSubs"),
        0,
    )

    self_obj = raw_drop.get("self") if isinstance(raw_drop.get("self"), dict) else {}
    raw_cur = _safe_int(self_obj.get("currentMinutesWatched"), 0)
    prev_cur = _safe_int(ex.get("currentMinutesWatched"), 0)
    cur_min = max(raw_cur, prev_cur)

    drop_instance_id = self_obj.get("dropInstanceID") or ex.get("dropInstanceID") or None
    is_claimed = bool(self_obj.get("isClaimed") or ex.get("isClaimed"))

    raw_pre = raw_drop.get("preconditionDrops")
    if isinstance(raw_pre, list):
        pre_ids = [
            str(p if isinstance(p, str) else p.get("id", ""))
            for p in raw_pre
            if (isinstance(p, str) and p) or (isinstance(p, dict) and p.get("id"))
        ]
    else:
        pre_ids = list(ex.get("preconditionDropIds", []))

    if isinstance(self_obj.get("hasPreconditionsMet"), bool):
        has_pre_met = self_obj["hasPreconditionsMet"]
    else:
        has_pre_met = bool(ex.get("hasPreconditionsMet", len(pre_ids) == 0))

    benefits = list(ex.get("benefits", []))
    raw_edges = raw_drop.get("benefitEdges")
    if isinstance(raw_edges, list) and len(raw_edges) > 0:
        parsed_benefits = []
        for edge in raw_edges:
            b = edge.get("benefit") if isinstance(edge, dict) else None
            if isinstance(b, dict):
                parsed_benefits.append(
                    {
                        "id": str(b.get("id") or ""),
                        "name": str(b.get("name") or "Reward"),
                        "imageUrl": str(b.get("imageAssetURL") or b.get("imageUrl") or ""),
                    }
                )
        if parsed_benefits:
            benefits = parsed_benefits

    is_sub_only = req_subs > 0 and req_min <= 0
    is_watchable = req_min > 0 and req_subs <= 0
    is_claimable = bool(drop_instance_id) and (not is_claimed) and is_watchable and (cur_min >= req_min)

    return {
        "id": str(raw_drop.get("id") or ex.get("id") or ""),
        "name": str(raw_drop.get("name") or ex.get("name") or "Drop Reward"),
        "startAt": raw_drop.get("startAt") or ex.get("startAt"),
        "endAt": raw_drop.get("endAt") or ex.get("endAt"),
        "requiredMinutesWatched": req_min,
        "requiredSubs": req_subs,
        "currentMinutesWatched": cur_min,
        "dropInstanceID": drop_instance_id,
        "isClaimed": is_claimed,
        "hasPreconditionsMet": has_pre_met,
        "preconditionDropIds": pre_ids,
        "benefits": benefits,
        "isSubOnly": is_sub_only,
        "isWatchable": is_watchable,
        "isClaimable": is_claimable,
    }


def _normalize_allowed_channels(raw_channels: Any) -> List[Dict[str, str]]:
    if not isinstance(raw_channels, list):
        return []
    out = []
    for ch in raw_channels:
        if not isinstance(ch, dict):
            continue
        cid = str(ch.get("id") or "")
        login = str(ch.get("name") or ch.get("login") or "").lower()
        disp = str(ch.get("displayName") or ch.get("name") or ch.get("login") or "")
        if cid or login:
            out.append({"id": cid, "login": login, "displayName": disp})
    return out


def _merge_single_campaign(
    existing: Optional[Dict[str, Any]], raw: Dict[str, Any], source_type: str
) -> Dict[str, Any]:
    ex = existing or {}
    ex_game = ex.get("game") or {}
    raw_game = raw.get("game") if isinstance(raw.get("game"), dict) else {}
    game = {
        "id": str(raw_game.get("id") or ex_game.get("id") or ""),
        "name": str(raw_game.get("name") or raw_game.get("displayName") or ex_game.get("name") or ""),
        "displayName": str(
            raw_game.get("displayName") or raw_game.get("name") or ex_game.get("displayName") or ""
        ),
        "boxArtURL": str(raw_game.get("boxArtURL") or ex_game.get("boxArtURL") or ""),
    }

    allow_enabled = bool(ex.get("allowIsEnabled", False))
    allowed_channels = list(ex.get("allowedChannels", []))
    raw_allow = raw.get("allow")
    if isinstance(raw_allow, dict):
        channels = _normalize_allowed_channels(raw_allow.get("channels"))
        if channels:
            allow_enabled = raw_allow.get("isEnabled") is not False
            allowed_channels = channels
        elif raw_allow.get("isEnabled") is False and source_type != "inventory":
            allow_enabled = False
            allowed_channels = []
        elif raw_allow.get("isEnabled") is False and not allowed_channels:
            allow_enabled = False
            allowed_channels = []

    drop_map: Dict[str, Dict[str, Any]] = {}
    for prev in ex.get("drops", []):
        drop_map[prev["id"]] = prev
    raw_drops = raw.get("timeBasedDrops")
    if isinstance(raw_drops, list):
        for rd in raw_drops:
            if not isinstance(rd, dict) or not rd.get("id"):
                continue
            did = str(rd["id"])
            drop_map[did] = normalize_drop(rd, drop_map.get(did))

    drops = sorted(
        drop_map.values(),
        key=lambda d: (1 if d["isSubOnly"] else 0, d["requiredMinutesWatched"], d["name"]),
    )

    claimed_ids = {d["id"] for d in drops if d["isClaimed"]}
    final_drops = []
    for d in drops:
        if d["preconditionDropIds"]:
            all_met = all(pid in claimed_ids for pid in d["preconditionDropIds"])
            if all_met:
                d = {**d, "hasPreconditionsMet": True}
        final_drops.append(d)

    self_obj = raw.get("self") if isinstance(raw.get("self"), dict) else {}
    if isinstance(self_obj.get("isAccountConnected"), bool):
        is_connected = self_obj["isAccountConnected"]
    else:
        is_connected = bool(ex.get("isAccountConnected", False))

    if source_type == "existing":
        is_public = bool(raw.get("_isPublicPreview", ex.get("isPublicPreview", False)))
    elif source_type == "public":
        is_public = bool(ex.get("isPublicPreview", True)) if existing else True
    elif raw.get("_isPublicPreview") is True and (not existing or ex.get("isPublicPreview", False)):
        is_public = True
    else:
        is_public = False

    owner_obj = raw.get("owner") if isinstance(raw.get("owner"), dict) else {}
    raw_status = raw.get("status")
    status_val = str(raw_status or ex.get("status") or "ACTIVE").upper()
    if status_val == "NONE" and ex.get("status"):
        status_val = str(ex["status"]).upper()

    return {
        "id": str(raw.get("id") or ex.get("id") or ""),
        "name": str(raw.get("name") or ex.get("name") or "Campaign"),
        "description": str(raw.get("description") or ex.get("description") or ""),
        "status": status_val,
        "startAt": raw.get("startAt") or ex.get("startAt"),
        "endAt": raw.get("endAt") or ex.get("endAt"),
        "detailsURL": str(raw.get("detailsURL") or ex.get("detailsURL") or ""),
        "accountLinkURL": str(raw.get("accountLinkURL") or ex.get("accountLinkURL") or ""),
        "ownerName": str(owner_obj.get("name") or ex.get("ownerName") or ""),
        "game": game,
        "isAccountConnected": is_connected,
        "allowIsEnabled": allow_enabled,
        "allowedChannels": allowed_channels,
        "drops": final_drops,
        "isPublicPreview": is_public,
    }


def sort_campaigns(
    campaigns: List[Dict[str, Any]], priority_order: Optional[List[str]] = None
) -> List[Dict[str, Any]]:
    order = priority_order or []
    rank_map = {cid: idx for idx, cid in enumerate(order)}

    def status_weight(s: str) -> int:
        if s == "ACTIVE":
            return 0
        if s == "UPCOMING":
            return 1
        return 2

    def key_fn(c: Dict[str, Any]) -> Tuple[int, int, int, float, str]:
        rank = rank_map.get(c["id"], 10**9)
        tarkov_w = 0 if is_tarkov_game(c["game"]["name"]) else 1
        st_w = status_weight(c["status"])
        end_ts = parse_iso_ts(c.get("endAt"))
        end_key = end_ts if end_ts is not None else float("inf")
        return (rank, tarkov_w, st_w, end_key, c["name"])

    return sorted(campaigns, key=key_fn)


def merge_campaigns(
    dashboard: Optional[List[Dict[str, Any]]] = None,
    inventory_in_progress: Optional[List[Dict[str, Any]]] = None,
    details: Optional[List[Dict[str, Any]]] = None,
    public: Optional[List[Dict[str, Any]]] = None,
    priority_order: Optional[List[str]] = None,
    existing_raw: Optional[List[Dict[str, Any]]] = None,
) -> List[Dict[str, Any]]:
    cmap: Dict[str, Dict[str, Any]] = {}
    for src_type, items in (
        ("public", public or []),
        ("existing", existing_raw or []),
        ("dashboard", dashboard or []),
        ("inventory", inventory_in_progress or []),
        ("detail", details or []),
    ):
        for raw in items:
            if not isinstance(raw, dict) or not raw.get("id"):
                continue
            cid = str(raw["id"])
            cmap[cid] = _merge_single_campaign(cmap.get(cid), raw, src_type)
    return sort_campaigns(list(cmap.values()), priority_order)


def get_next_farmable_drop(
    campaign: Dict[str, Any], now_ts: Optional[float] = None
) -> Optional[Dict[str, Any]]:
    ts = time.time() if now_ts is None else now_ts
    if campaign.get("status") != "ACTIVE":
        return None
    if not is_time_window_active(campaign.get("startAt"), campaign.get("endAt"), ts):
        return None

    claimed_ids = {d["id"] for d in campaign.get("drops", []) if d.get("isClaimed")}
    candidates = []
    for d in campaign.get("drops", []):
        if not d.get("isWatchable") or d.get("isClaimed"):
            continue
        if d.get("currentMinutesWatched", 0) >= d.get("requiredMinutesWatched", 0):
            continue
        if not is_time_window_active(d.get("startAt"), d.get("endAt"), ts):
            continue
        pre_ids = d.get("preconditionDropIds") or []
        if pre_ids:
            all_met = all(pid in claimed_ids for pid in pre_ids)
            if not all_met and not d.get("hasPreconditionsMet"):
                continue
        elif not d.get("hasPreconditionsMet", True):
            continue
        candidates.append(d)

    if not candidates:
        return None

    candidates.sort(
        key=lambda d: (
            0 if d["currentMinutesWatched"] > 0 else 1,
            d["requiredMinutesWatched"] - d["currentMinutesWatched"],
            d["requiredMinutesWatched"],
        )
    )
    return candidates[0]


def get_claimable_drops(
    campaigns: List[Dict[str, Any]]
) -> List[Tuple[Dict[str, Any], Dict[str, Any]]]:
    out: List[Tuple[Dict[str, Any], Dict[str, Any]]] = []
    for c in campaigns:
        for d in c.get("drops", []):
            if d.get("isClaimable"):
                out.append((c, d))
    return out


def is_campaign_enabled(campaign: Dict[str, Any], settings: Dict[str, Any]) -> bool:
    cid = campaign["id"]
    if cid in settings.get("disabledCampaignIds", []):
        return False
    if cid in settings.get("enabledCampaignIds", []):
        return True
    if settings.get("tarkovWatchlistAutoStart", True) and is_tarkov_game(campaign["game"]["name"]):
        return True
    g_norm = normalize_game_name(campaign["game"]["name"])
    return any(normalize_game_name(g) == g_norm for g in settings.get("enabledGameNames", []))


def select_next_target_campaign(
    campaigns: List[Dict[str, Any]],
    settings: Dict[str, Any],
    now_ts: Optional[float] = None,
) -> Optional[Tuple[Dict[str, Any], Dict[str, Any]]]:
    ordered = sort_campaigns(campaigns, settings.get("campaignPriorityOrder", []))
    for c in ordered:
        if not is_campaign_enabled(c, settings):
            continue
        if c.get("status") != "ACTIVE":
            continue
        drop = get_next_farmable_drop(c, now_ts)
        if drop:
            return (c, drop)
    return None


def rank_eligible_channels(
    channels: List[Dict[str, Any]],
    campaign: Dict[str, Any],
    settings: Dict[str, Any],
    cooldowns: Dict[str, float],
    now_ts: Optional[float] = None,
) -> List[Dict[str, Any]]:
    ts = time.time() if now_ts is None else now_ts
    blocked = {c.strip().lower() for c in settings.get("blockedChannels", []) if c and c.strip()}
    pref_order = [c.strip().lower() for c in settings.get("preferredChannels", []) if c and c.strip()]
    pref_index = {login: idx for idx, login in enumerate(pref_order)}

    target_game_id = str(campaign["game"].get("id") or "")
    target_game_norm = normalize_game_name(campaign["game"].get("name"))

    has_acl = bool(campaign.get("allowIsEnabled") and campaign.get("allowedChannels"))
    acl_ids = {str(ch.get("id") or "") for ch in campaign.get("allowedChannels", []) if ch.get("id")}
    acl_logins = {
        str(ch.get("login") or "").lower()
        for ch in campaign.get("allowedChannels", [])
        if ch.get("login")
    }

    eligible = []
    for ch in channels:
        login = str(ch.get("login") or "").lower()
        if not login or login in blocked:
            continue
        if cooldowns.get(login, 0.0) > ts:
            continue
        ch_gid = str(ch.get("gameId") or "")
        ch_gnorm = normalize_game_name(ch.get("gameName"))
        game_match = (bool(target_game_id) and bool(ch_gid) and ch_gid == target_game_id) or (
            bool(target_game_norm) and ch_gnorm == target_game_norm
        )
        if not game_match:
            continue
        if has_acl:
            if (str(ch.get("id") or "") not in acl_ids) and (login not in acl_logins):
                continue
        elif not (ch.get("dropsEnabled", False) or ch.get("fromDropsDirectory", False)):
            continue
        eligible.append(ch)

    eligible.sort(
        key=lambda ch: (
            pref_index.get(str(ch.get("login") or "").lower(), 10**9),
            -_safe_int(ch.get("viewersCount"), 0),
        )
    )
    return eligible


def is_watchdog_channel_valid(
    live: Optional[Dict[str, Any]],
    campaign: Optional[Dict[str, Any]],
    settings: Dict[str, Any],
) -> bool:
    if not live or not campaign or campaign.get("status") != "ACTIVE":
        return False
    login = str(live.get("login") or "").lower()
    if not login:
        return False
    blocked = {c.strip().lower() for c in settings.get("blockedChannels", []) if c and c.strip()}
    if login in blocked:
        return False

    target_gid = str((campaign.get("game") or {}).get("id") or "")
    target_gnorm = normalize_game_name((campaign.get("game") or {}).get("name"))
    live_gid = str(live.get("gameId") or "")
    live_gnorm = normalize_game_name(live.get("gameName"))
    game_match = (bool(target_gid) and bool(live_gid) and live_gid == target_gid) or (
        bool(target_gnorm) and live_gnorm == target_gnorm
    )
    if not game_match:
        return False

    has_acl = bool(campaign.get("allowIsEnabled") and campaign.get("allowedChannels"))
    if has_acl:
        acl_ids = {str(ch.get("id") or "") for ch in campaign.get("allowedChannels", []) if ch.get("id")}
        acl_logins = {
            str(ch.get("login") or "").lower()
            for ch in campaign.get("allowedChannels", [])
            if ch.get("login")
        }
        in_acl = (str(live.get("id") or "") in acl_ids) or (login in acl_logins)
        if not in_acl:
            return False
    elif not (live.get("dropsEnabled", False) or live.get("fromDropsDirectory", False)):
        return False

    verified_ids = live.get("verifiedCampaignIds")
    if isinstance(verified_ids, list) and verified_ids:
        if str(campaign.get("id") or "") not in verified_ids and not live.get("fromDropsDirectory", False):
            return False
    return True


def _resolve_hls_uri(line: str, base_url: Optional[str]) -> Optional[str]:
    uri = line.strip()
    if not uri or uri.startswith("#"):
        return None
    if uri.startswith("https://") or uri.startswith("http://"):
        return uri
    if base_url:
        resolved = urllib.parse.urljoin(base_url, uri)
        scheme = urllib.parse.urlparse(resolved).scheme.lower()
        if scheme in ("http", "https"):
            return resolved
    return None


def parse_hls_lowest_variant(master_m3u8: str, base_url: Optional[str] = None) -> Optional[str]:
    """Pick the lowest-bandwidth variant playlist URL from a Twitch master HLS playlist."""
    variants: List[Tuple[int, str]] = []
    lines = [ln.strip() for ln in master_m3u8.splitlines() if ln.strip()]
    pending_bw: Optional[int] = None
    for line in lines:
        if line.startswith("#EXT-X-STREAM-INF:"):
            m = re.search(r"BANDWIDTH=(\d+)", line)
            pending_bw = int(m.group(1)) if m else 10**9
            continue
        if line.startswith("#"):
            continue
        resolved = _resolve_hls_uri(line, base_url)
        if resolved:
            if pending_bw is not None:
                variants.append((pending_bw, resolved))
                pending_bw = None
            else:
                variants.append((10**9, resolved))
    if not variants:
        return None
    variants.sort(key=lambda pair: pair[0])
    return variants[0][1]


def parse_hls_all_segments(media_m3u8: str, base_url: Optional[str] = None) -> List[str]:
    """Return all segment URLs from an HLS media playlist resolved against base_url."""
    segs: List[str] = []
    for ln in media_m3u8.splitlines():
        resolved = _resolve_hls_uri(ln, base_url)
        if resolved:
            segs.append(resolved)
    return segs


def parse_hls_last_segment(media_m3u8: str, base_url: Optional[str] = None) -> Optional[str]:
    """Return the latest segment URL from an HLS media playlist."""
    segs = parse_hls_all_segments(media_m3u8, base_url=base_url)
    return segs[-1] if segs else None


def has_drops_tag(tags: Any) -> bool:
    if not isinstance(tags, list):
        return False
    return any(str(t.get("name", "")).lower() == "dropsenabled" for t in tags if isinstance(t, dict))


# ---------------------------------------------------------------------------
# Router-Safe Persistent Storage (NAND Wear-Protected)
# ---------------------------------------------------------------------------

class RouterStorage:
    def __init__(self, data_dir: str):
        self.data_dir = data_dir
        self.state_path = os.path.join(data_dir, "state.json")
        os.makedirs(data_dir, exist_ok=True)
        try:
            os.chmod(data_dir, 0o700)
        except OSError:
            pass

    def load(self) -> Dict[str, Any]:
        default_state: Dict[str, Any] = {
            "auth": {
                "accessToken": None,
                "refreshToken": None,
                "tokenExpiresAt": None,
                "user": None,
            },
            "settings": _clone_settings(DEFAULT_SETTINGS),
            "claimHistory": [],
        }
        if not os.path.exists(self.state_path):
            return default_state
        try:
            with open(self.state_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if not isinstance(data, dict):
                return default_state
            merged_settings = _coerce_persisted_settings(data.get("settings"))
            auth = data.get("auth") if isinstance(data.get("auth"), dict) else {}
            exp = auth.get("tokenExpiresAt")
            if isinstance(exp, bool) or not isinstance(exp, (int, float)):
                exp = None
            history = data.get("claimHistory") if isinstance(data.get("claimHistory"), list) else []
            return {
                "auth": {
                    "accessToken": auth.get("accessToken") if isinstance(auth.get("accessToken"), str) else None,
                    "refreshToken": auth.get("refreshToken") if isinstance(auth.get("refreshToken"), str) else None,
                    "tokenExpiresAt": float(exp) if exp is not None else None,
                    "user": auth.get("user") if isinstance(auth.get("user"), dict) else None,
                },
                "settings": merged_settings,
                "claimHistory": history[:300],
            }
        except Exception:
            return default_state

    def save(self, state: Dict[str, Any]) -> None:
        tmp_path = self.state_path + ".tmp"
        payload = {
            "auth": state.get("auth", {}),
            "settings": state.get("settings", DEFAULT_SETTINGS),
            "claimHistory": (state.get("claimHistory") or [])[:300],
        }
        fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(payload, f, ensure_ascii=False, indent=2)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp_path, self.state_path)
            try:
                os.chmod(self.state_path, 0o600)
            except OSError:
                pass
        except Exception:
            try:
                if os.path.exists(tmp_path):
                    os.unlink(tmp_path)
            except OSError:
                pass
            raise


# ---------------------------------------------------------------------------
# Twitch Headless Client (TV Client ID — Zero IntegrityCheckFailed)
# ---------------------------------------------------------------------------

class DevicePollFatalError(Exception):
    pass


class TwitchHeadlessClient:
    def __init__(self) -> None:
        if os.path.exists(CA_BUNDLE_PATH):
            self.ssl_ctx = ssl.create_default_context(cafile=CA_BUNDLE_PATH)
        else:
            self.ssl_ctx = ssl.create_default_context()
        self._beacon_cache_urls: List[str] = list(DEFAULT_BEACON_URLS)
        self._beacon_cache_ts: float = 0.0
        self._beacon_cache_ttl: float = 0.0
        self._beacon_consecutive_failures: int = 0
        self._beacon_lock = threading.Lock()
        self.client_session_id: str = "".join(random.choices("0123456789abcdef", k=16))
        self.device_id: str = "".join(random.choices("0123456789abcdef", k=32))

    def _http(
        self,
        url: str,
        method: str = "GET",
        data: Optional[bytes] = None,
        headers: Optional[Dict[str, str]] = None,
        timeout: float = 12.0,
        max_bytes: int = MAX_HTTP_BYTES,
        truncate: bool = False,
    ) -> Tuple[int, str]:
        req_headers = {"User-Agent": BROWSER_UA}
        if headers:
            req_headers.update(headers)
        req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
        try:
            with urllib.request.urlopen(req, context=self.ssl_ctx, timeout=timeout) as resp:
                raw_status = getattr(resp, "status", None)
                status = int(raw_status if raw_status is not None else resp.getcode())
                if method == "HEAD":
                    return status, ""
                raw = resp.read(max_bytes + 1)
                if len(raw) > max_bytes:
                    if not truncate:
                        raise RuntimeError(f"HTTP response exceeded {max_bytes} bytes limit")
                    raw = raw[:max_bytes]
                return status, raw.decode("utf-8", errors="replace")
        except urllib.error.HTTPError as e:
            body = ""
            try:
                if method != "HEAD":
                    raw = e.read(max_bytes)
                    body = raw.decode("utf-8", errors="replace")
            except Exception:
                pass
            finally:
                try:
                    e.close()
                except Exception:
                    pass
            return int(e.code), body

    def start_device_auth(self) -> Dict[str, Any]:
        body = urllib.parse.urlencode(
            {"client_id": TWITCH_TV_CLIENT_ID, "scopes": ""}
        ).encode("utf-8")
        status, text = self._http(
            TWITCH_DEVICE_URL,
            method="POST",
            data=body,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )
        if status != 200:
            raise RuntimeError(f"Twitch device auth failed (HTTP {status}): {text[:200]}")
        data = json.loads(text)
        expires_in = _safe_int(data.get("expires_in"), 1800)
        return {
            "device_code": data["device_code"],
            "user_code": data["user_code"],
            "verification_uri": data.get("verification_uri", "https://www.twitch.tv/activate"),
            "interval": max(3, _safe_int(data.get("interval"), 5)),
            "expires_at": time.time() + expires_in,
        }

    def poll_device_auth(self, device_code: str) -> Any:
        body = urllib.parse.urlencode(
            {
                "client_id": TWITCH_TV_CLIENT_ID,
                "device_code": device_code,
                "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
            }
        ).encode("utf-8")
        status, text = self._http(
            TWITCH_TOKEN_URL,
            method="POST",
            data=body,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )
        if status == 200:
            return json.loads(text)
        if status == 429:
            return "slow_down"
        if status == 400:
            lower = text.lower()
            if "authorization_pending" in lower:
                return "pending"
            if "slow_down" in lower:
                return "slow_down"
            if "expired" in lower or "invalid device" in lower:
                return "expired"
            if "access_denied" in lower:
                raise DevicePollFatalError("사용자가 Twitch 기기 승인을 거부했습니다.")
            raise DevicePollFatalError(f"Device poll HTTP {status}: {text[:180]}")
        if status in (401, 403) or (400 <= status < 500):
            raise DevicePollFatalError(f"Device poll HTTP {status}: {text[:180]}")
        raise RuntimeError(f"Device poll HTTP {status}: {text[:180]}")

    def refresh_oauth_token(self, refresh_token: str) -> Optional[Dict[str, Any]]:
        body = urllib.parse.urlencode(
            {
                "client_id": TWITCH_TV_CLIENT_ID,
                "grant_type": "refresh_token",
                "refresh_token": refresh_token,
            }
        ).encode("utf-8")
        status, text = self._http(
            TWITCH_TOKEN_URL,
            method="POST",
            data=body,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )
        if status == 200:
            return json.loads(text)
        if status in (400, 401, 403):
            return None
        raise RuntimeError(f"OAuth refresh transient HTTP {status}: {text[:160]}")

    def validate_token(self, token: str) -> Optional[Dict[str, Any]]:
        status, text = self._http(
            TWITCH_VALIDATE_URL,
            method="GET",
            headers={"Authorization": f"OAuth {token}"},
        )
        if status == 200:
            return json.loads(text)
        if status in (401, 403):
            return None
        raise RuntimeError(f"OAuth validate transient HTTP {status}: {text[:160]}")

    def gql(
        self,
        query: Optional[str] = None,
        variables: Optional[Dict[str, Any]] = None,
        token: Optional[str] = None,
        body_override: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        headers = {
            "Client-Id": TWITCH_TV_CLIENT_ID,
            "Client-Session-Id": self.client_session_id,
            "X-Device-Id": self.device_id,
            "Origin": TWITCH_TV_ORIGIN,
            "Referer": TWITCH_TV_ORIGIN,
            "Content-Type": "application/json",
        }
        if token:
            headers["Authorization"] = f"OAuth {token}"
        if body_override is not None:
            payload = body_override
        else:
            payload = {"query": query}
            if variables is not None:
                payload["variables"] = variables
        status, text = self._http(
            TWITCH_GQL_URL,
            method="POST",
            data=json.dumps(payload).encode("utf-8"),
            headers=headers,
            timeout=14.0,
        )
        if status == 401:
            raise TwitchAuthError(f"GQL HTTP 401: {text[:180]}")
        if status != 200:
            raise RuntimeError(f"GQL HTTP {status}: {text[:180]}")
        parsed = json.loads(text)
        errs = parsed.get("errors") if isinstance(parsed, dict) else None
        if isinstance(errs, list) and token:
            for err in errs:
                msg = str((err or {}).get("message") or "").lower()
                if "invalid oauth token" in msg or "unauthenticated" in msg or "unauthorized" in msg:
                    raise TwitchAuthError(f"GQL auth error: {msg[:160]}")
        return parsed

    def fetch_game_drops_streams(self, game_name: str, limit: int = 25) -> List[Dict[str, Any]]:
        res = self.gql(GAME_DROPS_STREAMS_QUERY, {"name": game_name, "first": limit})
        game = (res.get("data") or {}).get("game")
        if not game or not game.get("streams", {}).get("edges"):
            return []
        streams = []
        for edge in game["streams"]["edges"]:
            node = edge.get("node") if isinstance(edge, dict) else None
            bc = (node or {}).get("broadcaster") or {}
            if not bc.get("login"):
                continue
            streams.append(
                {
                    "id": str(bc.get("id") or ""),
                    "streamId": str(node.get("id") or ""),
                    "login": str(bc["login"]).lower(),
                    "displayName": str(bc.get("displayName") or bc["login"]),
                    "title": str(node.get("title") or ""),
                    "viewersCount": _safe_int(node.get("viewersCount"), 0),
                    "gameId": str(game.get("id") or ""),
                    "gameName": str(game.get("displayName") or game.get("name") or game_name),
                    "dropsEnabled": True,
                    "fromDropsDirectory": True,
                }
            )
        return streams

    def fetch_users_live_status(self, user_ids: List[str]) -> List[Dict[str, Any]]:
        clean = list({str(uid) for uid in user_ids if uid})
        if not clean:
            return []
        out: List[Dict[str, Any]] = []
        for i in range(0, len(clean), 50):
            chunk = clean[i : i + 50]
            res = self.gql(USERS_LIVE_STATUS_QUERY, {"ids": chunk})
            for u in (res.get("data") or {}).get("users") or []:
                st = (u or {}).get("stream")
                if not st or not u.get("login"):
                    continue
                game = st.get("game") or {}
                out.append(
                    {
                        "id": str(u.get("id") or ""),
                        "streamId": str(st.get("id") or ""),
                        "login": str(u["login"]).lower(),
                        "displayName": str(u.get("displayName") or u["login"]),
                        "title": str(st.get("title") or ""),
                        "viewersCount": _safe_int(st.get("viewersCount"), 0),
                        "gameId": str(game.get("id") or ""),
                        "gameName": str(game.get("displayName") or game.get("name") or ""),
                        "dropsEnabled": has_drops_tag(st.get("freeformTags")),
                    }
                )
        return out

    def fetch_channel_live_and_campaigns(
        self, login: str, token: Optional[str] = None
    ) -> Tuple[Optional[Dict[str, Any]], List[Dict[str, Any]]]:
        vars_dict = {"login": login.lower()}
        use_auth = bool(token)
        res = self.gql(
            CHANNEL_LIVE_AND_DROPS_QUERY if use_auth else CHANNEL_LIVE_AND_DROPS_PUBLIC_QUERY,
            vars_dict,
            token=token if use_auth else None,
        )
        data = res.get("data") or {}
        ch_data = data.get("channel") or {}
        if use_auth and ch_data.get("viewerDropCampaigns") is None and res.get("errors"):
            res = self.gql(CHANNEL_LIVE_AND_DROPS_PUBLIC_QUERY, vars_dict, token=None)
            data = res.get("data") or {}
            ch_data = data.get("channel") or {}
        u = data.get("user")
        raw_camps = ch_data.get("viewerDropCampaigns") or []
        live: Optional[Dict[str, Any]] = None
        if isinstance(u, dict) and u.get("stream") and u.get("login"):
            st = u["stream"]
            game = st.get("game") or {}
            live = {
                "id": str(u.get("id") or ""),
                "streamId": str(st.get("id") or ""),
                "login": str(u["login"]).lower(),
                "displayName": str(u.get("displayName") or u["login"]),
                "title": str(st.get("title") or ""),
                "viewersCount": _safe_int(st.get("viewersCount"), 0),
                "gameId": str(game.get("id") or ""),
                "gameName": str(game.get("displayName") or game.get("name") or ""),
                "dropsEnabled": has_drops_tag(st.get("freeformTags")),
                "verifiedCampaignIds": [
                    str(c["id"]) for c in raw_camps if isinstance(c, dict) and c.get("id")
                ],
            }
        return live, raw_camps

    def fetch_game_preview(
        self,
        game_name: str,
        token: Optional[str] = None,
        limit: int = 20,
    ) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
        streams = self.fetch_game_drops_streams(game_name, limit)
        target_norm = normalize_game_name(game_name)
        raw_camps: List[Dict[str, Any]] = []
        seen_ids: Set[str] = set()
        for s in streams[:3]:
            try:
                _, camps = self.fetch_channel_live_and_campaigns(s["login"], token=token)
                for c in camps:
                    if not isinstance(c, dict) or not c.get("id"):
                        continue
                    cid = str(c["id"])
                    if cid in seen_ids:
                        continue
                    g_obj = c.get("game")
                    if not isinstance(g_obj, dict):
                        continue
                    c_gnorm = normalize_game_name(g_obj.get("name") or g_obj.get("displayName"))
                    if not c_gnorm or c_gnorm != target_norm:
                        continue
                    seen_ids.add(cid)
                    raw_camps.append(c)
            except Exception:
                pass
        return raw_camps, streams

    def fetch_public_tarkov_preview(
        self, token: Optional[str] = None
    ) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
        return self.fetch_game_preview("Escape from Tarkov", token=token, limit=20)

    def fetch_full_account_data(
        self,
        token: str,
        priority_order: List[str],
        public_raw: List[Dict[str, Any]],
        settings: Optional[Dict[str, Any]] = None,
    ) -> Tuple[Optional[Dict[str, Any]], List[Dict[str, Any]], List[Dict[str, Any]]]:
        res = self.gql(ACCOUNT_FULL_QUERY, token=token)
        cu = (res.get("data") or {}).get("currentUser")
        if not cu:
            raise TwitchAuthError("currentUser가 null입니다. 토큰이 만료되었을 수 있습니다.")
        user = {
            "id": str(cu["id"]),
            "login": str(cu["login"]),
            "displayName": str(cu.get("displayName") or cu["login"]),
            "avatarUrl": str(cu.get("profileImageURL") or ""),
        }
        dashboard = cu.get("dropCampaigns") or []
        inv = cu.get("inventory") or {}
        inv_in_prog = inv.get("dropCampaignsInProgress") or []
        raw_ged = inv.get("gameEventDrops") or []

        # Initial merge to know which active campaigns need detail queries
        initial = merge_campaigns(dashboard, inv_in_prog, [], public_raw, priority_order)
        eff_settings = settings or DEFAULT_SETTINGS
        rank_map = {cid: idx for idx, cid in enumerate(priority_order)}
        need_details = [
            c
            for c in initial
            if c.get("status") == "ACTIVE"
            and (not c.get("drops") or is_tarkov_game(c["game"]["name"]) or is_campaign_enabled(c, eff_settings))
        ]
        need_details.sort(
            key=lambda c: (
                0 if is_campaign_enabled(c, eff_settings) else 1,
                0 if not c.get("drops") else 1,
                0 if is_tarkov_game(c["game"]["name"]) else 1,
                rank_map.get(c["id"], 10**9),
            )
        )

        details: List[Dict[str, Any]] = []
        for c in need_details[:20]:
            try:
                d_res = self.gql(
                    CAMPAIGN_DETAILS_QUERY,
                    {"login": user["login"], "campaignId": c["id"]},
                    token=token,
                )
                dc = ((d_res.get("data") or {}).get("user") or {}).get("dropCampaign")
                if isinstance(dc, dict) and dc.get("id"):
                    details.append(dc)
            except TwitchAuthError:
                raise
            except Exception:
                pass

        ged_list = [
            {
                "id": str(g["id"]),
                "name": str(g.get("name") or "Reward"),
                "imageUrl": str(g.get("imageURL") or ""),
                "lastAwardedAt": g.get("lastAwardedAt"),
                "totalCount": _safe_int(g.get("totalCount"), 1),
                "gameName": str(
                    (g.get("game") or {}).get("displayName") or (g.get("game") or {}).get("name") or ""
                ),
            }
            for g in raw_ged
            if isinstance(g, dict) and g.get("id")
        ]
        merged = merge_campaigns(dashboard, inv_in_prog, details, public_raw, priority_order)
        return user, merged, ged_list

    def fetch_inventory_only(
        self, token: str
    ) -> Tuple[Optional[Dict[str, Any]], List[Dict[str, Any]], List[Dict[str, Any]]]:
        res = self.gql(INVENTORY_ONLY_QUERY, token=token)
        cu = (res.get("data") or {}).get("currentUser")
        if not cu:
            raise TwitchAuthError("currentUser가 null입니다.")
        user = {
            "id": str(cu["id"]),
            "login": str(cu["login"]),
            "displayName": str(cu.get("displayName") or cu["login"]),
            "avatarUrl": str(cu.get("profileImageURL") or ""),
        }
        inv = cu.get("inventory") or {}
        inv_in_prog = inv.get("dropCampaignsInProgress") or []
        raw_ged = inv.get("gameEventDrops") or []
        ged_list = [
            {
                "id": str(g["id"]),
                "name": str(g.get("name") or "Reward"),
                "imageUrl": str(g.get("imageURL") or ""),
                "lastAwardedAt": g.get("lastAwardedAt"),
                "totalCount": _safe_int(g.get("totalCount"), 1),
                "gameName": str(
                    (g.get("game") or {}).get("displayName") or (g.get("game") or {}).get("name") or ""
                ),
            }
            for g in raw_ged
            if isinstance(g, dict) and g.get("id")
        ]
        return user, inv_in_prog, ged_list

    def claim_drop(self, token: str, drop_instance_id: str) -> Dict[str, Any]:
        # Try Twitch persisted query first (matches official Drops client), fall back to raw mutation
        res: Dict[str, Any] = {}
        persisted_body = {
            "operationName": "DropsPage_ClaimDropRewards",
            "variables": {"input": {"dropInstanceID": drop_instance_id}},
            "extensions": {
                "persistedQuery": {"version": 1, "sha256Hash": CLAIM_DROP_PERSISTED_HASH}
            },
        }
        try:
            res = self.gql(body_override=persisted_body, token=token)
        except TwitchAuthError:
            raise
        except Exception:
            res = {}

        errs_str = str(res.get("errors") or "").lower()
        status = ((res.get("data") or {}).get("claimDropRewards") or {}).get("status")
        if not status and (not res or "persistedquerynotfound" in errs_str or "error" in errs_str):
            res = self.gql(
                CLAIM_DROP_MUTATION,
                {"input": {"dropInstanceID": drop_instance_id}},
                token=token,
            )
            status = ((res.get("data") or {}).get("claimDropRewards") or {}).get("status")

        if status == "ELIGIBLE_FOR_ALL":
            return {"ok": True, "status": status, "message": "드롭스 자동 수령 완료!"}
        if status == "DROP_INSTANCE_ALREADY_CLAIMED":
            return {
                "ok": True,
                "alreadyClaimed": True,
                "status": status,
                "message": "이미 수령된 보상입니다.",
            }
        errs = res.get("errors")
        err_msg = status or (str(errs)[:160] if errs else "알 수 없는 응답")
        permanent = status in ("NOT_ELIGIBLE", "DROP_INSTANCE_EXPIRED", "INVALID_DROP_INSTANCE")
        return {
            "ok": False,
            "status": status,
            "permanent": permanent,
            "message": f"수령 실패: {err_msg}",
        }

    def fetch_current_drop_session(
        self, token: str, channel_id: str
    ) -> Optional[Dict[str, Any]]:
        if not token or not channel_id:
            return None
        res = self.gql(DROP_CURRENT_SESSION_QUERY, {"channelID": str(channel_id)}, token=token)
        session_data = ((res.get("data") or {}).get("currentUser") or {}).get("dropCurrentSession")
        if not isinstance(session_data, dict):
            return None
        drop_id = session_data.get("dropID")
        if not drop_id:
            return None
        ch_obj = session_data.get("channel") if isinstance(session_data.get("channel"), dict) else {}
        return {
            "dropID": str(drop_id),
            "currentMinutesWatched": _safe_int(session_data.get("currentMinutesWatched"), 0),
            "channelID": str(ch_obj.get("id") or channel_id),
        }

    def invalidate_beacon_cache(self) -> None:
        with self._beacon_lock:
            self._beacon_cache_ts = 0.0
            self._beacon_cache_ttl = 0.0
            self._beacon_consecutive_failures = 0

    def discover_beacon_urls(self, login: str, force: bool = False) -> List[str]:
        with self._beacon_lock:
            if (
                not force
                and self._beacon_cache_urls
                and self._beacon_cache_ttl > 0
                and (time.time() - self._beacon_cache_ts < self._beacon_cache_ttl)
            ):
                return list(self._beacon_cache_urls)

        urls: List[str] = []
        found_live = False
        try:
            st, html = self._http(
                f"https://www.twitch.tv/{urllib.parse.quote(login)}",
                timeout=10.0,
                truncate=True,
            )
            if st == 200:
                m = re.search(
                    r"https://(?:static\.twitchcdn\.net|assets\.twitch\.tv)/config/settings\.[0-9a-f]+\.js",
                    html,
                )
                if m:
                    st2, s_js = self._http(m.group(0), timeout=10.0, truncate=True)
                    if st2 == 200:
                        for key in ("spade_url", "beacon_url"):
                            for bm in re.finditer(
                                rf'"{key}"\s*:\s*"(https://[^"]+)"', s_js
                            ):
                                cand = bm.group(1)
                                if "spade.twitch.tv" not in cand and cand not in urls:
                                    urls.append(cand)
                                    found_live = True
        except Exception:
            pass

        for fallback in DEFAULT_BEACON_URLS:
            if fallback not in urls:
                urls.append(fallback)
        with self._beacon_lock:
            self._beacon_cache_urls = urls
            self._beacon_cache_ts = time.time()
            self._beacon_cache_ttl = (
                BEACON_CACHE_OK_TTL_SEC if found_live else BEACON_CACHE_FALLBACK_TTL_SEC
            )
            return list(urls)

    def fetch_hls_variant_url(self, login: str, token: Optional[str]) -> Optional[str]:
        res = self.gql(PLAYBACK_TOKEN_QUERY, {"channelName": login.lower()}, token=token)
        pat = (res.get("data") or {}).get("streamPlaybackAccessToken")
        if not pat or not pat.get("value") or not pat.get("signature"):
            return None
        # Do NOT pass allow_audio_only=true: selecting 160p30 video segments ensures Twitch counts Drops watch time
        params = urllib.parse.urlencode(
            {
                "sig": pat["signature"],
                "token": pat["value"],
            }
        )
        usher_url = f"https://usher.ttvnw.net/api/channel/hls/{urllib.parse.quote(login.lower())}.m3u8?{params}"
        status, master = self._http(usher_url, timeout=10.0)
        if status != 200:
            return None
        try:
            err_json = json.loads(master)
        except json.JSONDecodeError:
            err_json = None
        if err_json is not None:
            return None
        return parse_hls_lowest_variant(master, base_url=usher_url)

    def send_hls_head_heartbeat(self, variant_url: str) -> Tuple[bool, int, int, int]:
        st, media = self._http(variant_url, headers={"Connection": "close"}, timeout=10.0)
        if st != 200:
            return False, st, 0, 0
        # Handle Twitch JSON error wrapped inside playlist response
        cleaned = re.sub(r'"url": ?".+}",', "", media)
        try:
            err_json = json.loads(cleaned)
        except json.JSONDecodeError:
            err_json = None
        if err_json is not None:
            return False, 0, 0, 0

        chunks = parse_hls_all_segments(media, base_url=variant_url)
        if not chunks:
            return False, 0, 0, 0

        # Reuse keep-alive HTTPSConnection per host to HEAD all ~15 chunks rapidly with 0 video bytes downloaded
        conns: Dict[Tuple[str, str, int], http.client.HTTPConnection] = {}
        ok_count = 0
        last_status = 0
        try:
            for seg_url in chunks:
                parsed = urllib.parse.urlparse(seg_url)
                scheme = parsed.scheme.lower()
                host = parsed.hostname
                if scheme not in ("http", "https") or not host:
                    continue
                port = parsed.port or (443 if scheme == "https" else 80)
                path = parsed.path or "/"
                if parsed.query:
                    path = f"{path}?{parsed.query}"
                key = (scheme, host, port)
                req_headers = {"User-Agent": BROWSER_UA, "Connection": "keep-alive"}

                for attempt in range(2):
                    conn = conns.get(key)
                    if conn is None:
                        if scheme == "https":
                            conn = http.client.HTTPSConnection(host, port, timeout=8.0, context=self.ssl_ctx)
                        else:
                            conn = http.client.HTTPConnection(host, port, timeout=8.0)
                        conns[key] = conn
                    try:
                        conn.request("HEAD", path, headers=req_headers)
                        resp = conn.getresponse()
                        resp.read()
                        hst = int(resp.status)
                        last_status = hst
                        if 200 <= hst < 300:
                            ok_count += 1
                        break
                    except (http.client.HTTPException, OSError):
                        try:
                            conn.close()
                        except Exception:
                            pass
                        conns.pop(key, None)
                        if attempt == 1:
                            last_status = 0
        finally:
            for conn in conns.values():
                try:
                    conn.close()
                except Exception:
                    pass

        total = len(chunks)
        return (total > 0 and ok_count == total), last_status, ok_count, total

    def send_minute_watched_beacon(
        self,
        login: str,
        stream_id: str,
        broadcaster_id: str,
        user_id: str,
        game_name: str = "",
        game_id: str = "",
        token: Optional[str] = None,
    ) -> Tuple[bool, int, str]:
        if not (login and stream_id and broadcaster_id and user_id):
            return False, 0, ""
        uid_val: Any = int(user_id) if str(user_id).isdigit() else str(user_id)
        payload = [
            {
                "event": "minute-watched",
                "properties": {
                    "broadcast_id": str(stream_id),
                    "channel_id": str(broadcaster_id),
                    "channel": str(login).lower(),
                    "client_time": now_iso(),
                    "game": str(game_name or ""),
                    "game_id": str(game_id or ""),
                    "hidden": False,
                    "is_live": True,
                    "live": True,
                    "location": "channel",
                    "logged_in": True,
                    "minutes_logged": 1,
                    "muted": False,
                    "player": "site",
                    "user_id": uid_val,
                },
            }
        ]
        minified = json.dumps(payload, separators=(",", ":")).encode("utf-8")

        gql_ok = False
        gql_status = 0
        if token and gzip is not None:
            try:
                g64 = base64.b64encode(gzip.compress(minified)).decode("ascii")
                g_res = self.gql(
                    SEND_SPADE_EVENTS_MUTATION,
                    {"input": {"data": g64}},
                    token=token,
                )
                sc = _safe_int(
                    ((g_res.get("data") or {}).get("sendSpadeEvents") or {}).get("statusCode"), 0
                )
                gql_status = sc
                if sc == 204:
                    gql_ok = True
            except TwitchAuthError:
                raise
            except Exception:
                gql_status = 0

        b64 = base64.b64encode(minified).decode("ascii")
        body = urllib.parse.urlencode({"data": b64}).encode("utf-8")

        urls = self.discover_beacon_urls(login)
        beacon_ok = False
        beacon_status = 0
        last_url = urls[0] if urls else DEFAULT_BEACON_URLS[0]
        for url in urls:
            last_url = url
            try:
                st, _ = self._http(
                    url,
                    method="POST",
                    data=body,
                    headers={"Content-Type": "application/x-www-form-urlencoded"},
                    timeout=8.0,
                )
                beacon_status = st
                if 200 <= st < 300:
                    beacon_ok = True
                    with self._beacon_lock:
                        self._beacon_consecutive_failures = 0
                    break
            except Exception:
                continue

        if not beacon_ok:
            with self._beacon_lock:
                self._beacon_consecutive_failures += 1
                if self._beacon_consecutive_failures >= 3:
                    self._beacon_cache_ts = 0.0
                    self._beacon_cache_ttl = 0.0
                    self._beacon_consecutive_failures = 0

        if gql_ok and beacon_ok:
            return True, 204, f"gql:{gql_status}+beacon:{beacon_status}"
        if gql_ok:
            return True, gql_status, f"gql:{gql_status}"
        host_short = urllib.parse.urlparse(last_url).hostname or "beacon"
        return beacon_ok, beacon_status, f"{host_short}:{beacon_status}"


# ---------------------------------------------------------------------------
# Router System Metrics (Cross-platform safe)
# ---------------------------------------------------------------------------

def get_router_metrics(data_dir: Optional[str] = None) -> Dict[str, Any]:
    mem_total_mb: Optional[float] = None
    mem_avail_mb: Optional[float] = None
    uptime_sec = 0
    overlay_free_mb: Optional[float] = None

    if os.path.exists("/proc/meminfo"):
        try:
            with open("/proc/meminfo", "r", encoding="utf-8") as f:
                info = {}
                for line in f:
                    parts = line.split()
                    if len(parts) >= 2:
                        info[parts[0].rstrip(":")] = int(parts[1])
                if "MemTotal" in info:
                    mem_total_mb = round(info["MemTotal"] / 1024.0, 1)
                if "MemAvailable" in info or "MemFree" in info:
                    mem_avail_mb = round(info.get("MemAvailable", info.get("MemFree", 0)) / 1024.0, 1)
        except Exception:
            pass

    if os.path.exists("/proc/uptime"):
        try:
            with open("/proc/uptime", "r", encoding="utf-8") as f:
                uptime_sec = int(float(f.read().split()[0]))
        except Exception:
            pass

    if hasattr(os, "statvfs"):
        for path_cand in ("/overlay", data_dir):
            if not path_cand or not os.path.exists(path_cand):
                continue
            try:
                sv = os.statvfs(path_cand)
                overlay_free_mb = round((sv.f_bavail * sv.f_frsize) / (1024.0 * 1024.0), 1)
                break
            except Exception:
                continue

    return {
        "memTotalMb": mem_total_mb,
        "memAvailMb": mem_avail_mb,
        "uptimeSec": uptime_sec,
        "overlayFreeMb": overlay_free_mb,
    }


# ---------------------------------------------------------------------------
# 24/7 Background Daemon Controller
# ---------------------------------------------------------------------------

class RouterMinerDaemon:
    def __init__(self, data_dir: str, skip_boot_network: bool = False):
        self.storage = RouterStorage(data_dir)
        self.client = TwitchHeadlessClient()
        self.skip_boot_network = skip_boot_network

        persisted = self.storage.load()
        self.lock = threading.RLock()
        self._persist_lock = threading.Lock()
        self._refresh_lock = threading.Lock()

        self.access_token: Optional[str] = persisted["auth"].get("accessToken")
        self.refresh_token: Optional[str] = persisted["auth"].get("refreshToken")
        self.token_expires_at: Optional[float] = persisted["auth"].get("tokenExpiresAt")
        self.user: Optional[Dict[str, Any]] = persisted["auth"].get("user")
        self.settings: Dict[str, Any] = persisted["settings"]
        self.claim_history: List[Dict[str, Any]] = persisted["claimHistory"]

        self.campaigns: List[Dict[str, Any]] = []
        self.public_raw_campaigns: List[Dict[str, Any]] = []
        self.game_event_drops: List[Dict[str, Any]] = []
        self.tarkov_live_channels: List[Dict[str, Any]] = []
        self.logs: List[Dict[str, str]] = []
        self.cooldowns: Dict[str, float] = {}
        self._claim_failures: Dict[str, Dict[str, Any]] = {}
        self._observed_drop_minutes: Dict[str, int] = {}
        self._probe_cooldowns: Dict[str, float] = {}
        self._probe_game: Optional[str] = None
        self._probe_started_at: float = 0.0
        self.is_syncing = False

        self.device_auth: Dict[str, Any] = {
            "status": "idle",  # idle | pending | success | expired | error
            "userCode": None,
            "verificationUri": None,
            "expiresAt": None,
            "message": "",
        }
        self._device_cancel = threading.Event()

        self.miner: Dict[str, Any] = {
            "running": False,
            "phase": "idle",
            "statusText": "대기 중 — 24시간 자동 드롭스 시작 버튼을 눌러 주세요.",
            "currentCampaignId": None,
            "currentDropId": None,
            "activeChannel": None,
            "lastSyncAt": None,
            "nextSyncAt": None,
            "hlsHeartbeatAt": None,
            "hlsStatus": None,
            "beaconHeartbeatAt": None,
            "beaconStatus": None,
            "stalledCycles": 0,
        }

        self._stop_event = threading.Event()
        self._mining_stop = threading.Event()
        self._mining_thread: Optional[threading.Thread] = None

    def _persist(self) -> None:
        with self.lock:
            snapshot = {
                "auth": {
                    "accessToken": self.access_token,
                    "refreshToken": self.refresh_token,
                    "tokenExpiresAt": self.token_expires_at,
                    "user": dict(self.user) if isinstance(self.user, dict) else self.user,
                },
                "settings": _clone_settings(self.settings),
                "claimHistory": list(self.claim_history[:300]),
            }
        with self._persist_lock:
            self.storage.save(snapshot)

    def add_log(self, level: str, message: str) -> None:
        entry = {
            "id": f"{int(time.time() * 1000)}-{random.randint(100, 999)}",
            "timestamp": now_iso(),
            "level": level,
            "message": message,
        }
        with self.lock:
            self.logs.insert(0, entry)
            if len(self.logs) > 200:
                self.logs = self.logs[:200]

    def clear_logs(self) -> None:
        with self.lock:
            self.logs = []

    def _prune_cooldowns(self, now_ts: Optional[float] = None) -> None:
        ts = time.time() if now_ts is None else now_ts
        with self.lock:
            expired = [k for k, v in self.cooldowns.items() if v <= ts]
            for k in expired:
                del self.cooldowns[k]

    def get_snapshot(self) -> Dict[str, Any]:
        with self.lock:
            return {
                "user": dict(self.user) if isinstance(self.user, dict) else None,
                "isLoggedIn": bool(self.access_token),
                "isSyncing": self.is_syncing,
                "deviceAuth": dict(self.device_auth),
                "campaigns": list(self.campaigns),
                "gameEventDrops": list(self.game_event_drops),
                "claimHistory": list(self.claim_history),
                "miner": dict(self.miner),
                "settings": _clone_settings(self.settings),
                "logs": list(self.logs),
                "tarkovLiveChannels": list(self.tarkov_live_channels),
                "routerMetrics": get_router_metrics(self.storage.data_dir),
            }

    def boot(self) -> None:
        self.add_log("info", "AutoDrops OpenWrt 라우터 데몬이 시작되었습니다. (24시간 무중단 · 타르코프 우선)")
        if self.skip_boot_network:
            return
        threading.Thread(target=self._boot_async, daemon=True).start()

    def _boot_async(self) -> None:
        backoff = 5.0
        preview_ok = False
        while not self._stop_event.is_set():
            if not preview_ok:
                preview_ok = self.refresh_public_tarkov_preview()

            with self.lock:
                has_token = bool(self.access_token)
                auto_start = bool(self.settings.get("autoStartOnBoot", True))
                user_disp = self.user.get("displayName") if isinstance(self.user, dict) else None

            if not has_token:
                if preview_ok or backoff >= 60.0:
                    return
                self._stop_event.wait(backoff)
                backoff = min(60.0, backoff * 2)
                continue

            try:
                ok = self._ensure_valid_token()
            except (urllib.error.URLError, OSError, ssl.SSLError, RuntimeError) as e:
                self.add_log("warn", f"부팅 네트워크/DNS 준비 대기 중 ({e}) — {int(backoff)}초 후 재시도")
                self._stop_event.wait(backoff)
                backoff = min(60.0, backoff * 2)
                continue

            if ok:
                with self.lock:
                    user_disp = self.user.get("displayName") if isinstance(self.user, dict) else None
                self.add_log("success", f"저장된 Twitch 세션 확인: {user_disp or '연결됨'}")
                self.sync_now(quick=False, claim_after=True)
                if auto_start and not self._stop_event.is_set():
                    self.start_mining()
                return

            self.add_log("warn", "저장된 Twitch 토큰이 만료되었습니다. 다시 로그인해 주세요.")
            return

    def _refresh_token_if_needed(
        self,
        force: bool = False,
        failed_token: Optional[str] = None,
        raise_transient: bool = False,
    ) -> bool:
        with self._refresh_lock:
            with self.lock:
                token = self.access_token
                refresh_tok = self.refresh_token
                expires_at = self.token_expires_at
            if not token:
                return False
            if force and failed_token and token != failed_token:
                # Another thread already refreshed while we waited for _refresh_lock
                return True
            if not force:
                if expires_at is None or time.time() < (expires_at - TOKEN_REFRESH_MARGIN_SEC):
                    return True
            if not refresh_tok:
                return False
            try:
                refreshed = self.client.refresh_oauth_token(refresh_tok)
            except (urllib.error.URLError, OSError, ssl.SSLError, RuntimeError) as e:
                self.add_log("warn", f"OAuth 토큰 갱신 일시 오류 (다음 주기 재시도): {e}")
                if raise_transient:
                    raise
                return False

            if refreshed and refreshed.get("access_token"):
                exp_in = refreshed.get("expires_in")
                new_exp = (
                    time.time() + max(60, _safe_int(exp_in, 0))
                    if exp_in is not None and _safe_int(exp_in, 0) > 0
                    else None
                )
                with self.lock:
                    self.access_token = str(refreshed["access_token"])
                    if refreshed.get("refresh_token"):
                        self.refresh_token = str(refreshed["refresh_token"])
                    self.token_expires_at = new_exp
                self._persist()
                self.add_log("info", "Twitch OAuth 토큰을 자동 갱신했습니다.")
                return True
            self.add_log("warn", "Twitch OAuth 토큰 갱신이 거부되었습니다. 다시 로그인해 주세요.")
            return False

    def _ensure_valid_token(self) -> bool:
        with self.lock:
            token = self.access_token
            refresh_tok = self.refresh_token
        if not token:
            return False
        info = self.client.validate_token(token)
        if info:
            exp_in = _safe_int(info.get("expires_in"), 0)
            changed = False
            with self.lock:
                if exp_in > 0:
                    self.token_expires_at = time.time() + exp_in
                    changed = True
                if not self.user and info.get("user_id") and info.get("login"):
                    self.user = {
                        "id": str(info["user_id"]),
                        "login": str(info["login"]),
                        "displayName": str(info["login"]),
                        "avatarUrl": "",
                    }
                    changed = True
            if changed:
                self._persist()
            if exp_in > 0 and exp_in <= TOKEN_REFRESH_MARGIN_SEC and refresh_tok:
                return self._refresh_token_if_needed(force=True, failed_token=token, raise_transient=True)
            return True
        return self._refresh_token_if_needed(force=True, failed_token=token, raise_transient=True)

    def _get_token(self) -> Optional[str]:
        with self.lock:
            return self.access_token

    def refresh_public_tarkov_preview(self) -> bool:
        try:
            with self.lock:
                watched = get_watched_games(self.settings)
                auth_token = self.access_token
            scan_games = list(watched)
            if not any(is_tarkov_game(g) for g in scan_games):
                scan_games.insert(0, "Escape from Tarkov")

            merged_raw: List[Dict[str, Any]] = []
            seen_ids: Set[str] = set()
            tarkov_streams: List[Dict[str, Any]] = []
            total_streams = 0
            any_ok = False
            last_err: Optional[Exception] = None

            for g in scan_games:
                try:
                    limit = 20 if is_tarkov_game(g) else 10
                    if is_tarkov_game(g):
                        camps, streams = self.client.fetch_public_tarkov_preview(token=auth_token)
                    else:
                        camps, streams = self.client.fetch_game_preview(
                            g, token=auth_token, limit=limit
                        )
                    any_ok = True
                    total_streams += len(streams)
                    if is_tarkov_game(g):
                        tarkov_streams = streams
                    g_norm = normalize_game_name(g)
                    for c in camps:
                        if not isinstance(c, dict) or not c.get("id"):
                            continue
                        g_obj = c.get("game")
                        if not isinstance(g_obj, dict):
                            continue
                        c_gnorm = normalize_game_name(g_obj.get("name") or g_obj.get("displayName"))
                        if not c_gnorm or c_gnorm != g_norm:
                            continue
                        cid = str(c["id"])
                        if cid not in seen_ids:
                            seen_ids.add(cid)
                            merged_raw.append(c)
                except Exception as ge:
                    last_err = ge

            if not any_ok:
                raise last_err or RuntimeError("관심 게임 공개 조회 실패")

            with self.lock:
                self.public_raw_campaigns = merged_raw
                self.tarkov_live_channels = tarkov_streams
                if not self.access_token:
                    self.campaigns = merge_campaigns(
                        [], [], [], merged_raw, self.settings.get("campaignPriorityOrder", [])
                    )
            self.add_log(
                "info",
                f"실시간 관심 게임 공개 조회 ({', '.join(scan_games)}): 캠페인 {len(merged_raw)}개 / Drops 방송 {total_streams}개",
            )
            return True
        except Exception as e:
            self.add_log("warn", f"관심 게임 공개 드롭스 조회 실패: {e}")
            return False

    def start_device_auth(self) -> Dict[str, Any]:
        info = self.client.start_device_auth()
        cancel_ev = threading.Event()
        with self.lock:
            prev_cancel = self._device_cancel
            self._device_cancel = cancel_ev
            self.device_auth = {
                "status": "pending",
                "userCode": info["user_code"],
                "verificationUri": info["verification_uri"],
                "expiresAt": info["expires_at"],
                "message": "twitch.tv/activate 에서 위 코드를 입력하고 승인해 주세요.",
            }
            snapshot = dict(self.device_auth)
        prev_cancel.set()
        self.add_log("info", f"Twitch 기기 로그인 코드 발급: {info['user_code']}")
        threading.Thread(
            target=self._poll_device_auth_loop,
            args=(info["device_code"], info["interval"], info["expires_at"], cancel_ev),
            daemon=True,
        ).start()
        return snapshot

    def cancel_device_auth(self) -> None:
        with self.lock:
            prev_cancel = self._device_cancel
            self._device_cancel = threading.Event()
            self.device_auth = {
                "status": "idle",
                "userCode": None,
                "verificationUri": None,
                "expiresAt": None,
                "message": "",
            }
        prev_cancel.set()

    def _poll_device_auth_loop(
        self,
        device_code: str,
        interval: int,
        expires_at: float,
        cancel_ev: threading.Event,
    ) -> None:
        wait_sec = interval
        transient_errors = 0
        pending_msg = "twitch.tv/activate 에서 위 코드를 입력하고 승인해 주세요."
        while not cancel_ev.is_set() and not self._stop_event.is_set():
            if time.time() >= expires_at:
                with self.lock:
                    if not cancel_ev.is_set() and self._device_cancel is cancel_ev:
                        self.device_auth["status"] = "expired"
                        self.device_auth["message"] = "코드 유효 시간이 만료되었습니다. 다시 시도해 주세요."
                self.add_log("warn", "Twitch 기기 로그인 코드가 만료되었습니다.")
                return
            cancel_ev.wait(wait_sec)
            if cancel_ev.is_set() or self._stop_event.is_set():
                return
            try:
                res = self.client.poll_device_auth(device_code)
                if cancel_ev.is_set():
                    return
                if res == "pending":
                    wait_sec = interval
                    if transient_errors > 0:
                        transient_errors = 0
                        with self.lock:
                            if not cancel_ev.is_set() and self._device_cancel is cancel_ev:
                                self.device_auth["message"] = pending_msg
                    continue
                if res == "slow_down":
                    wait_sec = min(20, wait_sec + 2)
                    continue
                if res == "expired":
                    with self.lock:
                        if not cancel_ev.is_set() and self._device_cancel is cancel_ev:
                            self.device_auth["status"] = "expired"
                            self.device_auth["message"] = "코드가 만료되었습니다."
                    return
                if isinstance(res, dict) and res.get("access_token"):
                    self._complete_login(
                        str(res["access_token"]),
                        res.get("refresh_token"),
                        expires_in=res.get("expires_in"),
                    )
                    return
            except DevicePollFatalError as e:
                with self.lock:
                    if not cancel_ev.is_set() and self._device_cancel is cancel_ev:
                        self.device_auth["status"] = "error"
                        self.device_auth["message"] = str(e)
                self.add_log("error", f"기기 로그인 실패: {e}")
                return
            except Exception as e:
                transient_errors += 1
                wait_sec = min(15, wait_sec + 2)
                if transient_errors == 1 or transient_errors % 5 == 0:
                    self.add_log("warn", f"기기 로그인 확인 일시 네트워크 오류 — 자동 재시도 중: {e}")
                with self.lock:
                    if not cancel_ev.is_set() and self._device_cancel is cancel_ev:
                        self.device_auth["message"] = "네트워크 일시 중단 — 자동 재시도 중입니다."

    def login_with_token(self, token: str) -> Dict[str, Any]:
        clean = token.strip()
        if clean.lower().startswith("oauth "):
            clean = clean[6:].strip()
        if not clean:
            return {"ok": False, "message": "토큰이 비어 있습니다."}
        try:
            info = self.client.validate_token(clean)
        except Exception as e:
            return {"ok": False, "message": f"토큰 검증 네트워크 오류: {e}"}
        if not info:
            return {"ok": False, "message": "유효하지 않은 Twitch OAuth 토큰입니다."}
        self._complete_login(clean, None, info, expires_in=info.get("expires_in"))
        return {"ok": True}

    def _complete_login(
        self,
        access_token: str,
        refresh_token: Optional[str],
        validated_info: Optional[Dict[str, Any]] = None,
        expires_in: Any = None,
    ) -> None:
        info = validated_info
        if info is None:
            try:
                info = self.client.validate_token(access_token) or {}
            except Exception:
                info = {}
        user = None
        if info.get("user_id") and info.get("login"):
            user = {
                "id": str(info["user_id"]),
                "login": str(info["login"]),
                "displayName": str(info["login"]),
                "avatarUrl": "",
            }
        exp_val = _safe_int(expires_in if expires_in is not None else info.get("expires_in"), 0)
        token_expires_at = (time.time() + exp_val) if exp_val > 0 else None
        with self.lock:
            self.access_token = access_token
            self.refresh_token = str(refresh_token) if refresh_token else None
            self.token_expires_at = token_expires_at
            self.user = user
            self.device_auth = {
                "status": "success",
                "userCode": None,
                "verificationUri": None,
                "expiresAt": None,
                "message": "로그인 완료!",
            }
        self._persist()
        self.add_log("success", f"Twitch 계정 로그인 완료: {user.get('login') if user else 'connected'}")
        self.sync_now(quick=False, claim_after=True)

    def logout(self) -> None:
        self.stop_mining()
        self.cancel_device_auth()
        with self.lock:
            self.access_token = None
            self.refresh_token = None
            self.token_expires_at = None
            self.user = None
            self.game_event_drops = []
            self._observed_drop_minutes.clear()
            self._claim_failures.clear()
            self.campaigns = merge_campaigns(
                [], [], [], self.public_raw_campaigns, self.settings.get("campaignPriorityOrder", [])
            )
            self._probe_cooldowns.clear()
        self._persist()
        self.add_log("info", "Twitch 계정에서 로그아웃되었습니다.")

    def trigger_sync_async(self) -> Dict[str, Any]:
        with self.lock:
            if self.is_syncing:
                return {"ok": True, "alreadySyncing": True}
            self.is_syncing = True

        def _bg() -> None:
            res = self._run_sync_internal(quick=False)
            if res.get("ok"):
                self._claim_ready_drops()

        try:
            threading.Thread(target=_bg, daemon=True).start()
        except Exception:
            with self.lock:
                self.is_syncing = False
            raise
        return {"ok": True}

    def sync_now(self, quick: bool = False, claim_after: bool = False) -> Dict[str, Any]:
        with self.lock:
            if self.is_syncing:
                return {"ok": True, "alreadySyncing": True, "message": "이미 동기화 중입니다."}
            self.is_syncing = True
        res = self._run_sync_internal(quick=quick)
        if claim_after and res.get("ok"):
            self._claim_ready_drops()
        return res

    def _run_sync_internal(self, quick: bool = False) -> Dict[str, Any]:
        with self.lock:
            token = self.access_token
            prio = list(self.settings.get("campaignPriorityOrder", []))
            pub = list(self.public_raw_campaigns)
            eff_settings = _clone_settings(self.settings)

        try:
            if not quick:
                self.refresh_public_tarkov_preview()
                with self.lock:
                    pub = list(self.public_raw_campaigns)
            if not token:
                return {"ok": False, "message": "로그인이 필요합니다."}

            self._refresh_token_if_needed(force=False)
            token = self._get_token()
            if not token:
                return {"ok": False, "message": "로그인이 필요합니다."}

            for attempt in range(2):
                try:
                    if quick:
                        user, inv_in_prog, ged_list = self.client.fetch_inventory_only(token)
                        with self.lock:
                            if user:
                                self.user = user
                            if ged_list:
                                self.game_event_drops = ged_list
                            existing_raw = [self._campaign_to_raw(c) for c in self.campaigns]
                            self.campaigns = merge_campaigns(
                                [],
                                inv_in_prog,
                                [],
                                pub,
                                prio,
                                existing_raw=existing_raw,
                            )
                            self._apply_observed_drop_minutes(self.campaigns)
                            self.miner["lastSyncAt"] = now_iso()
                    else:
                        user, merged, ged_list = self.client.fetch_full_account_data(
                            token, prio, pub, settings=eff_settings
                        )
                        with self.lock:
                            if user:
                                self.user = user
                            self._apply_observed_drop_minutes(merged)
                            self.campaigns = merged
                            self.game_event_drops = ged_list
                            self.miner["lastSyncAt"] = now_iso()
                        t_cnt = sum(1 for c in merged if is_tarkov_game(c["game"]["name"]))
                        self.add_log("info", f"동기화 완료: 전체 {len(merged)}개 캠페인 (타르코프 {t_cnt}개)")
                    return {"ok": True}
                except TwitchAuthError:
                    if attempt == 0 and self._refresh_token_if_needed(force=True, failed_token=token):
                        token = self._get_token()
                        if token:
                            continue
                    raise
            return {"ok": False, "message": "토큰 갱신 실패"}
        except Exception as e:
            self.add_log("error", f"동기화 오류: {e}")
            return {"ok": False, "message": str(e)}
        finally:
            with self.lock:
                self.is_syncing = False

    def _apply_observed_drop_minutes(self, campaigns: List[Dict[str, Any]]) -> None:
        if not self._observed_drop_minutes:
            return
        for c in campaigns:
            for d in c.get("drops", []):
                did = d.get("id")
                obs = self._observed_drop_minutes.get(did, 0) if did else 0
                cur = _safe_int(d.get("currentMinutesWatched"), 0)
                if obs > cur:
                    d["currentMinutesWatched"] = obs
                    req_m = _safe_int(d.get("requiredMinutesWatched"), 0)
                    d["isClaimable"] = (
                        bool(d.get("dropInstanceID"))
                        and not bool(d.get("isClaimed"))
                        and bool(d.get("isWatchable"))
                        and req_m > 0
                        and obs >= req_m
                    )

    def _campaign_to_raw(self, c: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "id": c["id"],
            "name": c["name"],
            "description": c.get("description", ""),
            "status": c["status"],
            "startAt": c.get("startAt"),
            "endAt": c.get("endAt"),
            "detailsURL": c.get("detailsURL", ""),
            "accountLinkURL": c.get("accountLinkURL", ""),
            "owner": {"name": c.get("ownerName", "")},
            "game": dict(c["game"]),
            "self": {"isAccountConnected": c.get("isAccountConnected", False)},
            "_isPublicPreview": bool(c.get("isPublicPreview", False)),
            "allow": {
                "isEnabled": c.get("allowIsEnabled", False),
                "channels": [
                    {"id": ch["id"], "name": ch["login"], "displayName": ch["displayName"]}
                    for ch in c.get("allowedChannels", [])
                ],
            },
            "timeBasedDrops": [
                {
                    "id": d["id"],
                    "name": d["name"],
                    "startAt": d.get("startAt"),
                    "endAt": d.get("endAt"),
                    "requiredMinutesWatched": d["requiredMinutesWatched"],
                    "requiredSubs": d["requiredSubs"],
                    "preconditionDrops": [{"id": pid} for pid in d.get("preconditionDropIds", [])],
                    "benefitEdges": [
                        {"benefit": {"id": b["id"], "name": b["name"], "imageAssetURL": b["imageUrl"]}}
                        for b in d.get("benefits", [])
                    ],
                    "self": {
                        "currentMinutesWatched": d["currentMinutesWatched"],
                        "dropInstanceID": d["dropInstanceID"],
                        "isClaimed": d["isClaimed"],
                        "hasPreconditionsMet": d["hasPreconditionsMet"],
                    },
                }
                for d in c.get("drops", [])
            ],
        }

    def start_mining(self) -> Dict[str, Any]:
        with self.lock:
            if not self.access_token:
                return {"ok": False, "message": "먼저 Twitch 기기 로그인을 완료해 주세요."}
            if (
                self._mining_thread
                and self._mining_thread.is_alive()
                and not self._mining_stop.is_set()
            ):
                return {"ok": True, "message": "이미 실행 중입니다."}

            stop_ev = threading.Event()
            self._mining_stop = stop_ev
            self.miner["running"] = True
            self.miner["phase"] = "syncing"
            self.miner["statusText"] = "24시간 라우터 파밍 엔진을 시작하는 중..."
            self.miner["stalledCycles"] = 0

            self.add_log("info", "24시간 무중단 라우터 파밍 엔진을 시작합니다.")
            t = threading.Thread(target=self._mining_loop, args=(stop_ev,), daemon=True)
            self._mining_thread = t
            t.start()
        return {"ok": True}

    def stop_mining(self) -> None:
        with self.lock:
            self._mining_stop.set()
            self.miner["running"] = False
            self.miner["phase"] = "idle"
            self.miner["statusText"] = "중지됨 — 언제든 다시 시작할 수 있습니다."
            self.miner["currentCampaignId"] = None
            self.miner["currentDropId"] = None
            self.miner["activeChannel"] = None
            self.miner["nextSyncAt"] = None
            self.miner["stalledCycles"] = 0
            self._probe_game = None
            self._probe_started_at = 0.0
        self.add_log("info", "자동 드롭스 파밍을 중지했습니다.")

    def _claim_with_refresh(self, drop_instance_id: str) -> Dict[str, Any]:
        self._refresh_token_if_needed(force=False)
        token = self._get_token()
        if not token:
            return {"ok": False, "message": "로그인이 필요합니다."}
        for attempt in range(2):
            try:
                return self.client.claim_drop(token, drop_instance_id)
            except TwitchAuthError:
                if attempt == 0 and self._refresh_token_if_needed(force=True, failed_token=token):
                    token = self._get_token()
                    if token:
                        continue
                raise
        return {"ok": False, "message": "토큰 갱신 실패"}

    def _claim_ready_drops(self, stop_ev: Optional[threading.Event] = None) -> None:
        with self.lock:
            if not self.settings.get("autoClaim", True) or not self.access_token:
                return
            if stop_ev is not None and (stop_ev.is_set() or self._mining_stop is not stop_ev):
                return
            claimable = get_claimable_drops(self.campaigns)
            # Prune old failure tracking for non-claimable IDs
            active_ids = {d.get("dropInstanceID") for _, d in claimable if d.get("dropInstanceID")}
            now_ts = time.time()
            stale = [
                fid
                for fid, info in self._claim_failures.items()
                if fid not in active_ids and (now_ts - float(info.get("lastAt", 0.0))) > 86400
            ]
            for fid in stale:
                del self._claim_failures[fid]

            to_attempt: List[Tuple[Dict[str, Any], Dict[str, Any]]] = []
            for camp, drop in claimable:
                inst_id = drop.get("dropInstanceID")
                if not inst_id:
                    continue
                fail_info = self._claim_failures.get(inst_id)
                if fail_info:
                    if fail_info.get("permanent") or fail_info.get("count", 0) >= MAX_CLAIM_RETRIES:
                        continue
                    if now_ts < float(fail_info.get("nextRetryAt", 0.0)):
                        continue
                to_attempt.append((camp, drop))

            if not to_attempt:
                return
            prev_phase = self.miner["phase"]
            self.miner["phase"] = "claiming"
            self.miner["statusText"] = f"수령 가능 보상 {len(to_attempt)}개 자동 수령 중..."

        for camp, drop in to_attempt:
            if stop_ev is not None and (stop_ev.is_set() or self._mining_stop is not stop_ev):
                return
            inst_id = drop.get("dropInstanceID")
            if not inst_id:
                continue
            self.add_log("info", f"[자동 수령] {camp['game']['displayName']} — {drop['name']}")
            try:
                res = self._claim_with_refresh(inst_id)
            except Exception as e:
                self._record_claim_failure(inst_id, permanent=False)
                self.add_log("error", f"자동 수령 오류 ({drop['name']}): {e}")
                continue
            if res.get("ok"):
                with self.lock:
                    self._claim_failures.pop(inst_id, None)
                self._mark_claimed(camp["id"], drop["id"], inst_id, "auto", camp, drop)
                self.add_log("success", f"수령 완료: {camp['game']['displayName']} — {drop['name']}")
            else:
                self._record_claim_failure(inst_id, permanent=bool(res.get("permanent")))
                self.add_log("error", f"자동 수령 실패 ({drop['name']}): {res.get('message')}")

        with self.lock:
            if (
                self.miner["running"]
                and (stop_ev is None or (not stop_ev.is_set() and self._mining_stop is stop_ev))
            ):
                self.miner["phase"] = prev_phase

    def _record_claim_failure(self, drop_instance_id: str, permanent: bool = False) -> None:
        now_ts = time.time()
        with self.lock:
            prev = self._claim_failures.get(drop_instance_id) or {"count": 0}
            count = int(prev.get("count", 0)) + 1
            delay = min(3600, 60 * (3 ** max(0, count - 1)))
            self._claim_failures[drop_instance_id] = {
                "count": count,
                "permanent": permanent or count >= MAX_CLAIM_RETRIES,
                "lastAt": now_ts,
                "nextRetryAt": now_ts + delay,
            }

    def claim_drop_manual(self, drop_instance_id: str) -> Dict[str, Any]:
        if not self._get_token():
            return {"ok": False, "message": "로그인이 필요합니다."}
        try:
            res = self._claim_with_refresh(drop_instance_id)
        except Exception as e:
            self.add_log("error", f"수령 오류: {e}")
            return {"ok": False, "message": str(e)}
        if res.get("ok"):
            with self.lock:
                self._claim_failures.pop(drop_instance_id, None)
                target_camp = None
                target_drop = None
                for c in self.campaigns:
                    for d in c.get("drops", []):
                        if d.get("dropInstanceID") == drop_instance_id:
                            target_camp = c
                            target_drop = d
                            break
                    if target_drop:
                        break
            if target_camp and target_drop:
                self._mark_claimed(
                    target_camp["id"], target_drop["id"], drop_instance_id, "manual", target_camp, target_drop
                )
                self.add_log(
                    "success",
                    f"수동 수령 완료: {target_camp['game']['displayName']} — {target_drop['name']}",
                )
        else:
            self.add_log("error", f"수령 실패: {res.get('message')}")
        return res

    def _mark_claimed(
        self,
        campaign_id: str,
        drop_id: str,
        drop_instance_id: str,
        source: str,
        fallback_camp: Optional[Dict[str, Any]] = None,
        fallback_drop: Optional[Dict[str, Any]] = None,
    ) -> None:
        changed = False
        with self.lock:
            live_camp = next((c for c in self.campaigns if c["id"] == campaign_id), None)
            live_drop = None
            if live_camp:
                live_drop = next(
                    (
                        d
                        for d in live_camp.get("drops", [])
                        if d.get("id") == drop_id or (drop_instance_id and d.get("dropInstanceID") == drop_instance_id)
                    ),
                    None,
                )
            if live_drop is not None:
                live_drop["isClaimed"] = True
                live_drop["isClaimable"] = False
            if live_camp is not None:
                claimed_ids = {d["id"] for d in live_camp.get("drops", []) if d.get("isClaimed")}
                for d in live_camp.get("drops", []):
                    pre_ids = d.get("preconditionDropIds") or []
                    if pre_ids and all(pid in claimed_ids for pid in pre_ids):
                        d["hasPreconditionsMet"] = True

            camp_ref = live_camp or fallback_camp
            drop_ref = live_drop or fallback_drop
            if camp_ref and drop_ref:
                hid = f"{camp_ref['id']}:{drop_ref['id']}"
                if not any(h["id"] == hid for h in self.claim_history):
                    benefit = (drop_ref.get("benefits") or [{}])[0]
                    self.claim_history.insert(
                        0,
                        {
                            "id": hid,
                            "dropId": drop_ref["id"],
                            "dropName": drop_ref["name"],
                            "campaignId": camp_ref["id"],
                            "campaignName": camp_ref["name"],
                            "gameName": camp_ref["game"]["displayName"],
                            "benefitName": benefit.get("name") or drop_ref["name"],
                            "imageUrl": benefit.get("imageUrl") or camp_ref["game"].get("boxArtURL", ""),
                            "claimedAt": now_iso(),
                            "source": source,
                        },
                    )
                    self.claim_history = self.claim_history[:300]
                    changed = True
        if changed:
            self._persist()

    def _pick_channel_for_target(
        self, keep_current: bool = False, stop_ev: Optional[threading.Event] = None
    ) -> Tuple[bool, bool]:
        """Return (has_target_channel, target_changed)."""
        now_ts = time.time()
        with self.lock:
            if stop_ev is not None and (stop_ev.is_set() or self._mining_stop is not stop_ev):
                return False, False
            target = select_next_target_campaign(self.campaigns, self.settings, now_ts)
            active_ch = self.miner.get("activeChannel")
            cur_phase = self.miner.get("phase")
            cur_camp_id = self.miner.get("currentCampaignId")
            probe_game = self._probe_game
            probe_started_at = self._probe_started_at
            settings_snap = _clone_settings(self.settings)
            cooldowns_snap = dict(self.cooldowns)
            probe_cd_snap = dict(self._probe_cooldowns)

        if not target:
            if (
                keep_current
                and cur_phase == "probing"
                and active_ch
                and probe_game
                and (now_ts - probe_started_at) < PROBE_DURATION_SEC
            ):
                return True, False

            if probe_game and (now_ts - probe_started_at) >= PROBE_DURATION_SEC:
                with self.lock:
                    self._probe_cooldowns[normalize_game_name(probe_game)] = now_ts + PROBE_COOLDOWN_SEC
                    probe_cd_snap = dict(self._probe_cooldowns)
                    self._probe_game = None
                    self._probe_started_at = 0.0
                self.add_log("info", f"[{probe_game}] 신규 드롭스 미감지 — {PROBE_COOLDOWN_SEC // 60}분 후 재탐색")

            auth_token = self._get_token()
            blocked = {
                c.strip().lower()
                for c in settings_snap.get("blockedChannels", [])
                if c and c.strip()
            }
            pref_order = [
                c.strip().lower()
                for c in settings_snap.get("preferredChannels", [])
                if c and c.strip()
            ]
            pref_index = {login: idx for idx, login in enumerate(pref_order)}

            for g in get_watched_games(settings_snap):
                if stop_ev is not None and (stop_ev.is_set() or self._mining_stop is not stop_ev):
                    return False, False
                g_norm = normalize_game_name(g)
                if probe_cd_snap.get(g_norm, 0.0) > now_ts:
                    continue
                try:
                    cands = self.client.fetch_game_drops_streams(g, 10)
                except Exception:
                    continue
                eligible = [
                    ch
                    for ch in cands
                    if str(ch.get("login") or "").lower()
                    and str(ch.get("login") or "").lower() not in blocked
                    and cooldowns_snap.get(str(ch.get("login") or "").lower(), 0.0) <= now_ts
                ]
                eligible.sort(
                    key=lambda ch: (
                        pref_index.get(str(ch.get("login") or "").lower(), 10**9),
                        -_safe_int(ch.get("viewersCount"), 0),
                    )
                )
                for cand in eligible[:4]:
                    if stop_ev is not None and (stop_ev.is_set() or self._mining_stop is not stop_ev):
                        return False, False
                    try:
                        live, _ = self.client.fetch_channel_live_and_campaigns(
                            cand["login"], token=auth_token
                        )
                        if not live:
                            continue
                        if cand.get("fromDropsDirectory"):
                            live["fromDropsDirectory"] = True
                        live_gnorm = normalize_game_name(live.get("gameName"))
                        if live_gnorm and live_gnorm != g_norm:
                            continue
                        with self.lock:
                            if stop_ev is not None and (stop_ev.is_set() or self._mining_stop is not stop_ev):
                                return False, False
                            self._probe_game = g
                            self._probe_started_at = time.time()
                            self.miner["phase"] = "probing"
                            self.miner["currentCampaignId"] = None
                            self.miner["currentDropId"] = None
                            self.miner["activeChannel"] = live
                            self.miner["statusText"] = f"[{g}] 신규 드롭스 자동 탐색 중 ({live['displayName']})"
                            self.miner["stalledCycles"] = 0
                        self.add_log("info", f"[{g}] 신규 드롭스 자동 탐색 시작: {live['displayName']}")
                        return True, True
                    except Exception:
                        continue

            with self.lock:
                if stop_ev is not None and (stop_ev.is_set() or self._mining_stop is not stop_ev):
                    return False, False
                self._probe_game = None
                self._probe_started_at = 0.0
                self.miner["phase"] = "waiting_for_campaign"
                self.miner["currentCampaignId"] = None
                self.miner["currentDropId"] = None
                self.miner["activeChannel"] = None
                self.miner["statusText"] = "진행 가능한 무료 시청 드롭스 없음 — 관심 게임 주기 탐색 중"
            return False, True

        camp, drop = target
        with self.lock:
            self._probe_game = None
            self._probe_started_at = 0.0
        if keep_current and active_ch and cur_phase == "watching" and cur_camp_id == camp["id"]:
            with self.lock:
                if stop_ev is not None and (stop_ev.is_set() or self._mining_stop is not stop_ev):
                    return False, False
                self.miner["currentDropId"] = drop["id"]
                self.miner["statusText"] = (
                    f"{active_ch['displayName']} 시청 중 · {drop['name']} "
                    f"({drop['currentMinutesWatched']}/{drop['requiredMinutesWatched']}분)"
                )
            return True, False

        with self.lock:
            if stop_ev is not None and (stop_ev.is_set() or self._mining_stop is not stop_ev):
                return False, False
            self.miner["phase"] = "searching"
            self.miner["currentCampaignId"] = camp["id"]
            self.miner["currentDropId"] = drop["id"]
            self.miner["statusText"] = f"[{camp['game']['displayName']}] {drop['name']} 채널 탐색 중..."

        candidates: List[Dict[str, Any]] = []
        try:
            if camp.get("allowIsEnabled") and camp.get("allowedChannels"):
                ids = [ch["id"] for ch in camp["allowedChannels"] if ch.get("id")]
                candidates = self.client.fetch_users_live_status(ids)
            else:
                candidates = self.client.fetch_game_drops_streams(camp["game"]["name"], 25)
        except Exception as e:
            self.add_log("warn", f"라이브 채널 조회 실패 ({camp['game']['name']}): {e}")

        ranked = rank_eligible_channels(candidates, camp, settings_snap, cooldowns_snap, time.time())
        auth_token = self._get_token()
        chosen: Optional[Dict[str, Any]] = None
        fallback_verified: Optional[Dict[str, Any]] = None
        for cand in ranked[:6]:
            if stop_ev is not None and (stop_ev.is_set() or self._mining_stop is not stop_ev):
                return False, False
            try:
                live, raw_camps = self.client.fetch_channel_live_and_campaigns(
                    cand["login"], token=auth_token
                )
                if live:
                    if cand.get("fromDropsDirectory"):
                        live["fromDropsDirectory"] = True
                    if is_watchdog_channel_valid(live, camp, settings_snap):
                        if any(str(rc.get("id")) == camp["id"] for rc in raw_camps):
                            chosen = live
                            break
                        if fallback_verified is None:
                            fallback_verified = live
            except Exception:
                continue

        if chosen is None:
            chosen = fallback_verified

        if not chosen:
            with self.lock:
                if stop_ev is not None and (stop_ev.is_set() or self._mining_stop is not stop_ev):
                    return False, False
                self.miner["phase"] = "waiting_for_campaign"
                self.miner["activeChannel"] = None
                self.miner["statusText"] = f"[{camp['game']['displayName']}] 현재 검증된 Drops 활성 방송이 없습니다."
            return False, True

        with self.lock:
            if stop_ev is not None and (stop_ev.is_set() or self._mining_stop is not stop_ev):
                return False, False
            self.miner["phase"] = "watching"
            self.miner["activeChannel"] = chosen
            self.miner["statusText"] = (
                f"{chosen['displayName']} 시청 중 · {drop['name']} "
                f"({drop['currentMinutesWatched']}/{drop['requiredMinutesWatched']}분)"
            )
            self.miner["stalledCycles"] = 0

        self.add_log(
            "success",
            f"채널 연결: {chosen['displayName']} ({camp['game']['displayName']} · 시청자 {chosen['viewersCount']:,}명) → {drop['name']}",
        )
        return True, True

    def _fetch_hls_variant_with_refresh(self, login: str) -> Optional[str]:
        self._refresh_token_if_needed(force=False)
        token = self._get_token()
        for attempt in range(2):
            try:
                return self.client.fetch_hls_variant_url(login, token)
            except TwitchAuthError:
                if attempt == 0 and self._refresh_token_if_needed(force=True, failed_token=token):
                    token = self._get_token()
                    continue
                raise
        return None

    def _mining_loop(self, stop_ev: threading.Event) -> None:
        variant_url: Optional[str] = None
        variant_fetched_at = 0.0
        last_hls_ts = 0.0
        last_beacon_ts = 0.0
        last_session_ts = 0.0
        last_watchdog_ts = 0.0
        last_sync_ts = 0.0
        sync_cycle = 0
        last_progress_key: Optional[str] = None
        last_progress_min = -1
        last_progress_ts = time.time()
        err_backoff = 5.0

        def _is_active() -> bool:
            return (not stop_ev.is_set()) and (not self._stop_event.is_set()) and (self._mining_stop is stop_ev)

        try:
            # Initial full sync & target pick
            try:
                self.sync_now(quick=False)
                self._claim_ready_drops(stop_ev)
                _, changed = self._pick_channel_for_target(keep_current=False, stop_ev=stop_ev)
                if changed:
                    variant_url = None
                    variant_fetched_at = 0.0
                    last_hls_ts = 0.0
                    last_beacon_ts = 0.0
                    last_progress_key = None
                    last_progress_min = -1
                    last_progress_ts = time.time()
            except Exception as e:
                self.add_log("warn", f"초기 동기화 오류 (자동 재시도): {e}")
            last_sync_ts = time.time()

            while _is_active():
                try:
                    now = time.time()
                    with self.lock:
                        sync_interval = max(30, _safe_int(self.settings.get("syncIntervalSec"), 60))
                        phase = self.miner["phase"]
                        ch = dict(self.miner["activeChannel"]) if self.miner.get("activeChannel") else None
                        cur_camp_id = self.miner.get("currentCampaignId")
                        cur_drop_id = self.miner.get("currentDropId")
                        user_id = str(self.user.get("id") or "") if isinstance(self.user, dict) else ""
                        settings_snap = _clone_settings(self.settings)

                    # 1) Periodic Inventory Sync & Auto-Claim
                    effective_wait = 300 if phase == "waiting_for_campaign" else sync_interval
                    if now - last_sync_ts >= effective_wait:
                        self._prune_cooldowns(now)
                        sync_cycle += 1
                        is_full = (phase == "waiting_for_campaign") or (
                            phase != "probing" and sync_cycle % 5 == 0
                        )
                        sync_res = self.sync_now(quick=not is_full)
                        last_sync_ts = time.time()
                        sync_ok = bool(sync_res.get("ok")) and not sync_res.get("alreadySyncing")

                        with self.lock:
                            if _is_active():
                                nxt = dt.datetime.fromtimestamp(
                                    last_sync_ts + (300 if self.miner["phase"] == "waiting_for_campaign" else sync_interval),
                                    tz=dt.timezone.utc,
                                ).isoformat().replace("+00:00", "Z")
                                self.miner["nextSyncAt"] = nxt

                        self._claim_ready_drops(stop_ev)
                        if not _is_active():
                            break

                        # Stall detection (only after successful sync and >= 6 min elapsed)
                        if sync_ok and phase == "watching" and cur_camp_id and cur_drop_id and ch:
                            with self.lock:
                                camp = next((c for c in self.campaigns if c["id"] == cur_camp_id), None)
                                drop = next((d for d in (camp or {}).get("drops", []) if d["id"] == cur_drop_id), None)
                            if drop:
                                pk = f"{cur_camp_id}:{cur_drop_id}"
                                cur_min = _safe_int(drop.get("currentMinutesWatched"), 0)
                                if last_progress_key == pk:
                                    if cur_min > last_progress_min:
                                        last_progress_min = cur_min
                                        last_progress_ts = time.time()
                                        with self.lock:
                                            if _is_active():
                                                self.miner["stalledCycles"] = 0
                                    else:
                                        with self.lock:
                                            if _is_active():
                                                self.miner["stalledCycles"] += 1
                                                stalled = self.miner["stalledCycles"]
                                            else:
                                                stalled = 0
                                        elapsed = time.time() - last_progress_ts
                                        if stalled >= 5 and elapsed >= MIN_STALL_ELAPSED_SEC:
                                            with self.lock:
                                                self.cooldowns[ch["login"]] = time.time() + 15 * 60
                                            self.add_log(
                                                "warn",
                                                f"{ch['login']} {int(elapsed // 60)}분({stalled}회) 진행도 미증가 — 15분 쿨다운 후 채널 전환",
                                            )
                                            _, changed = self._pick_channel_for_target(keep_current=False, stop_ev=stop_ev)
                                            if changed:
                                                variant_url = None
                                                variant_fetched_at = 0.0
                                                last_hls_ts = 0.0
                                                last_beacon_ts = 0.0
                                                last_progress_ts = time.time()
                                            stop_ev.wait(2.0)
                                            continue
                                else:
                                    last_progress_key = pk
                                    last_progress_min = cur_min
                                    last_progress_ts = time.time()
                                    with self.lock:
                                        if _is_active():
                                            self.miner["stalledCycles"] = 0

                        _, changed = self._pick_channel_for_target(keep_current=True, stop_ev=stop_ev)
                        if changed:
                            variant_url = None
                            variant_fetched_at = 0.0
                            last_hls_ts = 0.0
                            last_beacon_ts = 0.0
                            last_progress_key = None
                            last_progress_min = -1
                            last_progress_ts = time.time()
                        with self.lock:
                            phase = self.miner["phase"]
                            ch = dict(self.miner["activeChannel"]) if self.miner.get("activeChannel") else None
                            cur_camp_id = self.miner.get("currentCampaignId")

                    if not _is_active():
                        break

                    # 2) While watching or probing: Channel Watchdog (30s)
                    if phase in ("watching", "probing") and ch and (now - last_watchdog_ts >= 30):
                        last_watchdog_ts = now
                        try:
                            if phase == "probing":
                                with self.lock:
                                    p_game = self._probe_game
                                    p_started = self._probe_started_at
                                if not p_game or (time.time() - p_started) >= PROBE_DURATION_SEC:
                                    _, changed = self._pick_channel_for_target(keep_current=False, stop_ev=stop_ev)
                                    if changed:
                                        variant_url = None
                                        variant_fetched_at = 0.0
                                        last_hls_ts = 0.0
                                        last_beacon_ts = 0.0
                                        last_session_ts = 0.0
                                        last_progress_ts = time.time()
                                    continue
                                auth_token = self._get_token()
                                live, _ = self.client.fetch_channel_live_and_campaigns(
                                    ch["login"], token=auth_token
                                )
                                blocked = {
                                    c.strip().lower()
                                    for c in settings_snap.get("blockedChannels", [])
                                    if c and c.strip()
                                }
                                valid_probe = (
                                    live is not None
                                    and str(live.get("login") or "").lower() not in blocked
                                    and normalize_game_name(live.get("gameName")) == normalize_game_name(p_game)
                                )
                                if not valid_probe:
                                    with self.lock:
                                        self.cooldowns[ch["login"]] = time.time() + 10 * 60
                                    _, changed = self._pick_channel_for_target(keep_current=False, stop_ev=stop_ev)
                                    if changed:
                                        variant_url = None
                                        variant_fetched_at = 0.0
                                        last_hls_ts = 0.0
                                        last_beacon_ts = 0.0
                                        last_session_ts = 0.0
                                        last_progress_ts = time.time()
                                    continue
                                if ch.get("fromDropsDirectory"):
                                    live["fromDropsDirectory"] = True
                                with self.lock:
                                    if _is_active():
                                        self.miner["activeChannel"] = live
                                ch = live
                            else:
                                auth_token = self._get_token()
                                live, _ = self.client.fetch_channel_live_and_campaigns(
                                    ch["login"], token=auth_token
                                )
                                if live and ch.get("fromDropsDirectory"):
                                    live["fromDropsDirectory"] = True
                                with self.lock:
                                    camp = next((c for c in self.campaigns if c["id"] == cur_camp_id), None)
                                if not is_watchdog_channel_valid(live, camp, settings_snap):
                                    with self.lock:
                                        self.cooldowns[ch["login"]] = time.time() + 10 * 60
                                    self.add_log("warn", f"{ch['login']} 오프라인/게임 변경/Drops 비활성 감지 — 새 채널로 전환합니다.")
                                    _, changed = self._pick_channel_for_target(keep_current=False, stop_ev=stop_ev)
                                    if changed:
                                        variant_url = None
                                        variant_fetched_at = 0.0
                                        last_hls_ts = 0.0
                                        last_beacon_ts = 0.0
                                        last_session_ts = 0.0
                                        last_progress_ts = time.time()
                                    continue
                                with self.lock:
                                    if _is_active():
                                        self.miner["activeChannel"] = live
                                ch = live
                        except Exception:
                            pass

                    if not _is_active():
                        break

                    # 3) Multi-chunk 160p30 HLS HEAD Heartbeat (every 20s)
                    if phase in ("watching", "probing") and ch and (now - last_hls_ts >= 20):
                        last_hls_ts = now
                        try:
                            if not variant_url or (now - variant_fetched_at >= 15 * 60):
                                v_url = self._fetch_hls_variant_with_refresh(ch["login"])
                                if v_url:
                                    variant_url = v_url
                                    variant_fetched_at = now
                                else:
                                    variant_url = None
                                    with self.lock:
                                        if _is_active():
                                            self.miner["hlsStatus"] = "NO_STREAM"
                                    self.add_log("warn", f"HLS 재생목록을 가져오지 못했습니다 ({ch['login']})")
                            if variant_url:
                                ok, hst, ok_cnt, tot_cnt = self.client.send_hls_head_heartbeat(variant_url)
                                if not ok:
                                    v_url = self._fetch_hls_variant_with_refresh(ch["login"])
                                    if v_url:
                                        variant_url = v_url
                                        variant_fetched_at = now
                                        ok, hst, ok_cnt, tot_cnt = self.client.send_hls_head_heartbeat(variant_url)
                                    else:
                                        variant_url = None
                                with self.lock:
                                    if _is_active():
                                        if ok:
                                            self.miner["hlsHeartbeatAt"] = now_iso()
                                        if tot_cnt > 0:
                                            self.miner["hlsStatus"] = f"HTTP {hst or 0} ({ok_cnt}/{tot_cnt})"
                                        else:
                                            self.miner["hlsStatus"] = f"HTTP {hst}" if hst else "FAIL"
                        except Exception as e:
                            variant_url = None
                            with self.lock:
                                if _is_active():
                                    self.miner["hlsStatus"] = "ERR"
                            self.add_log("warn", f"HLS HEAD 하트비트 오류: {e}")

                    if not _is_active():
                        break

                    # 4) Minute-Watched GQL sendSpadeEvents + Beacon (every 59s)
                    if phase in ("watching", "probing") and ch and (now - last_beacon_ts >= 59):
                        last_beacon_ts = now
                        stream_id = str(ch.get("streamId") or "")
                        broadcaster_id = str(ch.get("id") or "")
                        if not (user_id and stream_id and broadcaster_id):
                            with self.lock:
                                if _is_active():
                                    self.miner["beaconStatus"] = "NO_IDS"
                            self.add_log("warn", f"Beacon 전송 생략: 필수 ID 누락 ({ch.get('login')})")
                        else:
                            try:
                                self._refresh_token_if_needed(force=False)
                                auth_token = self._get_token()
                                ok, bst, label = self.client.send_minute_watched_beacon(
                                    ch["login"],
                                    stream_id,
                                    broadcaster_id,
                                    user_id,
                                    game_name=str(ch.get("gameName") or ""),
                                    game_id=str(ch.get("gameId") or ""),
                                    token=auth_token,
                                )
                                with self.lock:
                                    if _is_active():
                                        if ok:
                                            self.miner["beaconHeartbeatAt"] = now_iso()
                                        self.miner["beaconStatus"] = label or f"HTTP {bst}"
                                if not ok:
                                    self.add_log("warn", f"Beacon 전송 응답 비정상: {label} (HTTP {bst})")
                            except Exception as e:
                                with self.lock:
                                    if _is_active():
                                        self.miner["beaconStatus"] = "ERR"
                                self.add_log("warn", f"Beacon 하트비트 오류: {e}")

                    if not _is_active():
                        break

                    # 5) Real-time dropCurrentSession progress poll (every 30s)
                    if phase in ("watching", "probing") and ch and (now - last_session_ts >= 30):
                        last_session_ts = now
                        try:
                            auth_token = self._get_token()
                            if auth_token and ch.get("id"):
                                sess = self.client.fetch_current_drop_session(auth_token, str(ch["id"]))
                                if sess:
                                    s_drop_id = sess["dropID"]
                                    s_min = sess["currentMinutesWatched"]
                                    trigger_sync = False
                                    logged_msg: Optional[str] = None
                                    matched_any = False
                                    with self.lock:
                                        if _is_active():
                                            prev_obs = self._observed_drop_minutes.get(s_drop_id, 0)
                                            if s_min > prev_obs:
                                                self._observed_drop_minutes[s_drop_id] = s_min
                                            active_drop_id = self.miner.get("currentDropId")
                                            for c in self.campaigns:
                                                if c.get("status") != "ACTIVE":
                                                    continue
                                                for d in c.get("drops", []):
                                                    if d.get("id") == s_drop_id:
                                                        matched_any = True
                                                        prev_m = _safe_int(d.get("currentMinutesWatched"), 0)
                                                        if s_min > prev_m:
                                                            d["currentMinutesWatched"] = s_min
                                                            req_m = _safe_int(d.get("requiredMinutesWatched"), 0)
                                                            d["isClaimable"] = (
                                                                bool(d.get("dropInstanceID"))
                                                                and not bool(d.get("isClaimed"))
                                                                and bool(d.get("isWatchable"))
                                                                and req_m > 0
                                                                and s_min >= req_m
                                                            )
                                                            self.miner["stalledCycles"] = 0
                                                            last_progress_min = s_min
                                                            last_progress_key = f"{c['id']}:{d['id']}"
                                                            last_progress_ts = time.time()
                                                            if d.get("id") == active_drop_id:
                                                                self.miner["statusText"] = (
                                                                    f"{ch['displayName']} 시청 중 · {d['name']} ({s_min}/{req_m}분)"
                                                                )
                                                            if prev_m < req_m or d.get("id") == active_drop_id:
                                                                logged_msg = f"실시간 진행도 상승: {d['name']} ({s_min}/{req_m}분)"
                                                            if req_m > 0 and prev_m < req_m <= s_min:
                                                                trigger_sync = True
                                                        break
                                            if not matched_any:
                                                trigger_sync = True
                                                logged_msg = "신규 드롭스 세션 감지 — 인벤토리 즉시 동기화"
                                    if logged_msg:
                                        self.add_log("success", logged_msg)
                                    if trigger_sync:
                                        last_sync_ts = 0.0
                        except TwitchAuthError:
                            self._refresh_token_if_needed(force=True, failed_token=self._get_token())
                        except Exception:
                            pass

                    err_backoff = 5.0
                    stop_ev.wait(2.0)
                except Exception as loop_err:
                    self.add_log("error", f"파밍 루프 예외 ({int(err_backoff)}초 후 복구): {loop_err}")
                    stop_ev.wait(err_backoff)
                    err_backoff = min(30.0, err_backoff * 2)
        finally:
            with self.lock:
                if self._mining_stop is stop_ev:
                    self.miner["running"] = False
                    if self.miner["phase"] != "idle":
                        self.miner["phase"] = "idle"
                        if not self._stop_event.is_set() and not stop_ev.is_set():
                            self.miner["statusText"] = "예기치 않은 종료 — 다시 시작해 주세요."

    def update_settings(self, partial: Dict[str, Any]) -> Dict[str, Any]:
        with self.lock:
            prev_games = {normalize_game_name(g) for g in get_watched_games(self.settings)}
            candidate = validate_settings(partial, self.settings)
            changed = candidate != self.settings
            if changed:
                self.settings = candidate
                new_games = {normalize_game_name(g) for g in get_watched_games(candidate)}
                for added in new_games - prev_games:
                    self._probe_cooldowns.pop(added, None)
            out = _clone_settings(self.settings)
        if changed:
            self._persist()
        return out

    def toggle_campaign(self, campaign_id: str, enabled: bool) -> Dict[str, Any]:
        if not campaign_id:
            raise ValueError("campaignId is required")
        changed = False
        with self.lock:
            en = set(self.settings.get("enabledCampaignIds", []))
            dis = set(self.settings.get("disabledCampaignIds", []))
            if enabled:
                en.add(campaign_id)
                dis.discard(campaign_id)
            else:
                en.discard(campaign_id)
                dis.add(campaign_id)
            new_en = sorted(en)
            new_dis = sorted(dis)
            if new_en != self.settings.get("enabledCampaignIds") or new_dis != self.settings.get("disabledCampaignIds"):
                self.settings["enabledCampaignIds"] = new_en
                self.settings["disabledCampaignIds"] = new_dis
                changed = True
            out = _clone_settings(self.settings)
        if changed:
            self._persist()
        return out

    def move_campaign_priority(
        self,
        campaign_id: str,
        direction: str,
        swap_with_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        changed = False
        with self.lock:
            order = list(self.settings.get("campaignPriorityOrder", []))
            if not order:
                order = [c["id"] for c in self.campaigns]
            for c in self.campaigns:
                if c["id"] not in order:
                    order.append(c["id"])
            if campaign_id not in order:
                return _clone_settings(self.settings)
            idx = order.index(campaign_id)
            if swap_with_id and swap_with_id in order and swap_with_id != campaign_id:
                t_idx = order.index(swap_with_id)
                order[idx], order[t_idx] = order[t_idx], order[idx]
                changed = True
            else:
                target_idx = idx - 1 if direction == "up" else idx + 1
                if 0 <= target_idx < len(order):
                    order.pop(idx)
                    order.insert(target_idx, campaign_id)
                    changed = True
            if changed:
                self.settings["campaignPriorityOrder"] = order
                self.campaigns = sort_campaigns(self.campaigns, order)
            out = _clone_settings(self.settings)
        if changed:
            self._persist()
        return out

    def prioritize_tarkov_only(self) -> Dict[str, Any]:
        with self.lock:
            tarkov_ids = [c["id"] for c in self.campaigns if is_tarkov_game(c["game"]["name"])]
            other_ids = [c["id"] for c in self.campaigns if not is_tarkov_game(c["game"]["name"])]
            candidate = _clone_settings(self.settings)
            candidate.update(
                {
                    "tarkovWatchlistAutoStart": True,
                    "enabledGameNames": ["Escape from Tarkov"],
                    "enabledCampaignIds": tarkov_ids,
                    "disabledCampaignIds": other_ids,
                    "campaignPriorityOrder": tarkov_ids + other_ids,
                }
            )
            changed = candidate != self.settings
            if changed:
                self.settings = candidate
            self.campaigns = sort_campaigns(self.campaigns, self.settings["campaignPriorityOrder"])
            out = _clone_settings(self.settings)
        if changed:
            self._persist()
        self.add_log("success", "Escape from Tarkov 드롭스만 우선 파밍하도록 정렬했습니다.")
        return out

    def shutdown(self) -> None:
        self._stop_event.set()
        with self.lock:
            self._mining_stop.set()
            self._device_cancel.set()


# ---------------------------------------------------------------------------
# HTTP REST API & Static UI Server (CSRF & DNS-Rebinding Hardened)
# ---------------------------------------------------------------------------

def _split_host_header(raw_host: str) -> Optional[Tuple[str, Optional[int]]]:
    s = raw_host.strip().lower()
    if not s or any(ch in s for ch in (" ", "\t", "/", "\\", "@", "?", "#")):
        return None
    if s.startswith("["):
        end = s.find("]")
        if end < 0:
            return None
        host = s[1:end]
        rest = s[end + 1 :]
        if not rest:
            return host, None
        if not rest.startswith(":") or not rest[1:].isdigit():
            return None
        return host, int(rest[1:])
    if ":" in s:
        if s.count(":") > 1:
            return None
        host, port_str = s.split(":", 1)
        if not host or not port_str.isdigit():
            return None
        return host, int(port_str)
    return s, None


def _parse_allowed_hosts(extra_hosts_csv: str) -> Tuple[Set[str], Set[Tuple[str, int]]]:
    host_only: Set[str] = set()
    host_port: Set[Tuple[str, int]] = set()
    for part in (extra_hosts_csv or "").split(","):
        p = part.strip()
        if not p:
            continue
        parsed = _split_host_header(p)
        if not parsed:
            continue
        h, port = parsed
        if port is not None:
            host_port.add((h, port))
        else:
            host_only.add(h)
    return host_only, host_port


class AutoDropsHTTPServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True
    block_on_close = False

    def __init__(
        self,
        server_address: Tuple[str, int],
        RequestHandlerClass: Any,
        max_workers: int = 16,
    ):
        self._req_sem = threading.BoundedSemaphore(max_workers)
        super().__init__(server_address, RequestHandlerClass)

    def process_request(self, request: Any, client_address: Any) -> None:
        if not self._req_sem.acquire(blocking=False):
            try:
                request.sendall(
                    b"HTTP/1.1 503 Service Unavailable\r\n"
                    b"Content-Type: application/json\r\n"
                    b"Connection: close\r\n\r\n"
                    b'{"ok":false,"message":"Server busy"}'
                )
            except OSError:
                pass
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self._req_sem.release()
            raise

    def process_request_thread(self, request: Any, client_address: Any) -> None:
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._req_sem.release()


def make_handler(
    daemon: RouterMinerDaemon,
    ui_html_path: str,
    allowed_hosts: str = "",
):
    extra_hosts, extra_host_ports = _parse_allowed_hosts(allowed_hosts)
    csp_header = (
        "default-src 'self'; img-src 'self' https:; style-src 'self' 'unsafe-inline'; "
        "script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; "
        "base-uri 'none'; object-src 'none'; form-action 'self'"
    )

    class AutoDropsHandler(http.server.BaseHTTPRequestHandler):
        timeout = 15

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return  # Keep stdout clean for procd

        def _send_security_headers(self, is_html: bool = False) -> None:
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Referrer-Policy", "no-referrer")
            if is_html:
                self.send_header("Content-Security-Policy", csp_header)

        def _send_json(self, obj: Any, status: int = 200) -> None:
            raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self._send_security_headers(is_html=False)
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _is_host_allowed(self) -> bool:
            host_headers = self.headers.get_all("Host") or []
            if len(host_headers) != 1:
                return False
            raw_host = host_headers[0]
            if not raw_host:
                return False
            parsed = _split_host_header(raw_host)
            if not parsed:
                return False
            req_host, req_port = parsed
            bind_host = str(self.server.server_address[0]).lower().strip("[]")
            bind_port = int(self.server.server_address[1])

            if (req_host, req_port if req_port is not None else 80) in extra_host_ports:
                return True
            if req_port is not None and req_port != bind_port:
                return False
            if req_host in ("localhost", "127.0.0.1", "::1") or req_host == bind_host:
                return True
            if req_host in extra_hosts:
                return True
            if bind_host in ("0.0.0.0", "::", ""):
                try:
                    ip = ipaddress.ip_address(req_host)
                    return ip.is_private or ip.is_loopback or ip.is_link_local
                except ValueError:
                    return False
            return False

        def _check_csrf(self) -> Optional[Tuple[int, str]]:
            ctype = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
            if ctype != "application/json":
                return 415, "Content-Type must be application/json"
            if self.headers.get("X-AutoDrops-CSRF") != "1":
                return 403, "Missing CSRF header"
            sfs = (self.headers.get("Sec-Fetch-Site") or "").strip().lower()
            if sfs and sfs not in ("same-origin", "none"):
                return 403, "Cross-site request rejected"
            raw_host = (self.headers.get("Host") or "").strip().lower()
            origin = (self.headers.get("Origin") or "").strip()
            if origin:
                parsed_o = urllib.parse.urlparse(origin)
                if parsed_o.scheme.lower() not in ("http", "https") or parsed_o.netloc.lower() != raw_host:
                    return 403, "Origin mismatch"
            else:
                referer = (self.headers.get("Referer") or "").strip()
                if referer:
                    parsed_r = urllib.parse.urlparse(referer)
                    if parsed_r.scheme.lower() not in ("http", "https") or parsed_r.netloc.lower() != raw_host:
                        return 403, "Referer mismatch"
            return None

        def _read_json(self) -> Tuple[Optional[Dict[str, Any]], Optional[Tuple[int, str]]]:
            if self.headers.get("Transfer-Encoding"):
                return None, (400, "Transfer-Encoding not supported")
            cl_headers = self.headers.get_all("Content-Length") or []
            if len(cl_headers) > 1:
                return None, (400, "Multiple Content-Length headers")
            raw_cl = cl_headers[0].strip() if cl_headers else "0"
            if not raw_cl:
                return {}, None
            if not raw_cl.isdigit():
                return None, (400, "Invalid Content-Length")
            length = int(raw_cl)
            if length < 0:
                return None, (400, "Invalid Content-Length")
            if length > MAX_POST_BYTES:
                return None, (413, "Payload too large")
            if length == 0:
                return {}, None
            raw_body = self.rfile.read(length)
            if len(raw_body) != length:
                return None, (400, "Incomplete request body")
            try:
                parsed = json.loads(raw_body.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                return None, (400, "Invalid JSON")
            if not isinstance(parsed, dict):
                return None, (400, "JSON body must be an object")
            return parsed, None

        def do_GET(self) -> None:  # noqa: N802
            if not self._is_host_allowed():
                self._send_json({"ok": False, "message": "Forbidden Host"}, 403)
                return
            path = urllib.parse.urlparse(self.path).path
            if path in ("/", "/index.html"):
                if not os.path.exists(ui_html_path):
                    self._send_json({"error": "ui.html not found"}, 404)
                    return
                with open(ui_html_path, "rb") as f:
                    data = f.read()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self._send_security_headers(is_html=True)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            if path == "/api/state":
                self._send_json(daemon.get_snapshot())
                return
            if path == "/api/health":
                self._send_json({"ok": True, "time": now_iso()})
                return
            self._send_json({"error": "Not found"}, 404)

        def do_POST(self) -> None:  # noqa: N802
            if not self._is_host_allowed():
                self._send_json({"ok": False, "message": "Forbidden Host"}, 403)
                return
            csrf_err = self._check_csrf()
            if csrf_err:
                self._send_json({"ok": False, "message": csrf_err[1]}, csrf_err[0])
                return

            path = urllib.parse.urlparse(self.path).path
            try:
                body, read_err = self._read_json()
                if read_err or body is None:
                    status, msg = read_err or (400, "Invalid request")
                    self._send_json({"ok": False, "message": msg}, status)
                    return

                if path == "/api/auth/device/start":
                    self._send_json({"ok": True, "deviceAuth": daemon.start_device_auth()})
                    return
                if path == "/api/auth/device/cancel":
                    daemon.cancel_device_auth()
                    self._send_json({"ok": True})
                    return
                if path == "/api/auth/token":
                    tok = body.get("token", "")
                    if not isinstance(tok, str):
                        self._send_json({"ok": False, "message": "token must be a string"}, 400)
                        return
                    self._send_json(daemon.login_with_token(tok))
                    return
                if path == "/api/auth/logout":
                    daemon.logout()
                    self._send_json({"ok": True})
                    return
                if path == "/api/sync":
                    self._send_json(daemon.trigger_sync_async())
                    return
                if path == "/api/start":
                    self._send_json(daemon.start_mining())
                    return
                if path == "/api/stop":
                    daemon.stop_mining()
                    self._send_json({"ok": True})
                    return
                if path == "/api/claim":
                    inst = body.get("dropInstanceID", "")
                    if not isinstance(inst, str) or not inst.strip():
                        self._send_json({"ok": False, "message": "dropInstanceID missing"}, 400)
                        return
                    self._send_json(daemon.claim_drop_manual(inst.strip()))
                    return
                if path == "/api/settings":
                    self._send_json({"ok": True, "settings": daemon.update_settings(body)})
                    return
                if path == "/api/campaign/toggle":
                    cid = body.get("campaignId", "")
                    enabled = body.get("enabled")
                    if not isinstance(cid, str) or not cid.strip() or not isinstance(enabled, bool):
                        self._send_json({"ok": False, "message": "campaignId (str) and enabled (bool) required"}, 400)
                        return
                    self._send_json({"ok": True, "settings": daemon.toggle_campaign(cid.strip(), enabled)})
                    return
                if path == "/api/campaign/priority":
                    cid = body.get("campaignId", "")
                    direction = body.get("direction", "down")
                    swap_with = body.get("swapWithId")
                    if not isinstance(cid, str) or not cid.strip():
                        self._send_json({"ok": False, "message": "campaignId required"}, 400)
                        return
                    if direction not in ("up", "down"):
                        self._send_json({"ok": False, "message": "direction must be up or down"}, 400)
                        return
                    if swap_with is not None and not isinstance(swap_with, str):
                        self._send_json({"ok": False, "message": "swapWithId must be a string"}, 400)
                        return
                    self._send_json(
                        {
                            "ok": True,
                            "settings": daemon.move_campaign_priority(
                                cid.strip(), direction, swap_with_id=swap_with.strip() if swap_with else None
                            ),
                        }
                    )
                    return
                if path == "/api/tarkov/prioritize":
                    self._send_json({"ok": True, "settings": daemon.prioritize_tarkov_only()})
                    return
                if path == "/api/logs/clear":
                    daemon.clear_logs()
                    self._send_json({"ok": True})
                    return
                self._send_json({"error": "Not found"}, 404)
            except ValueError as e:
                self._send_json({"ok": False, "message": str(e)}, 400)
            except Exception as e:
                daemon.add_log("error", f"API {path} 오류: {e}")
                self._send_json({"ok": False, "message": str(e)}, 500)

    return AutoDropsHandler


def parse_port(value: Any) -> int:
    """Validate and parse a manually configured TCP port (1..65535)."""
    if isinstance(value, bool) or value is None:
        raise ValueError("Port is required (1-65535).")
    raw = str(value).strip()
    if not raw or not raw.isdigit():
        raise ValueError(f"Invalid port: {value!r} (expected 1-65535).")
    port = int(raw)
    if port < 1 or port > 65535:
        raise ValueError(f"Port out of range: {port} (expected 1-65535).")
    return port


def main() -> int:
    parser = argparse.ArgumentParser(description="AutoDrops OpenWrt 24/7 Twitch Drops Daemon")
    parser.add_argument("--host", default="192.168.1.1", help="Bind IP (LAN-only recommended)")
    parser.add_argument(
        "--port",
        default=None,
        help="Required HTTP port (1-65535); falls back to AUTODROPS_PORT env var",
    )
    parser.add_argument("--data-dir", default="/etc/autodrops", help="Persistent state directory")
    parser.add_argument(
        "--allowed-hosts",
        default="",
        help="Optional comma-separated extra Host header allowlist (e.g. openwrt.lan,router.local:PORT)",
    )
    parser.add_argument(
        "--ui",
        default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "ui.html"),
        help="Path to ui.html",
    )
    args = parser.parse_args()

    raw_port = args.port if args.port is not None else os.environ.get("AUTODROPS_PORT")
    try:
        port = parse_port(raw_port)
    except ValueError:
        parser.error("Web port is required: pass --port <1-65535> or set AUTODROPS_PORT.")

    daemon = RouterMinerDaemon(args.data_dir)
    daemon.boot()

    handler_cls = make_handler(daemon, args.ui, allowed_hosts=args.allowed_hosts)
    server = AutoDropsHTTPServer((args.host, port), handler_cls)

    shutdown_flag = {"requested": False, "signum": 0}
    watcher_stop = threading.Event()

    def _shutdown_watcher() -> None:
        while not watcher_stop.is_set():
            if shutdown_flag["requested"]:
                daemon.add_log("info", f"종료 신호({shutdown_flag['signum']}) 수신 — 데몬을 안전하게 종료합니다.")
                daemon.shutdown()
                server.shutdown()
                return
            watcher_stop.wait(0.2)

    threading.Thread(target=_shutdown_watcher, daemon=True).start()

    def handle_sig(signum: int, _frame: Any) -> None:
        # Completely lock-free signal handler
        shutdown_flag["signum"] = signum
        shutdown_flag["requested"] = True

    signal.signal(signal.SIGTERM, handle_sig)
    signal.signal(signal.SIGINT, handle_sig)

    print(f"AutoDrops Router listening on http://{args.host}:{port}", flush=True)
    try:
        server.serve_forever()
    finally:
        watcher_stop.set()
        daemon.shutdown()
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
