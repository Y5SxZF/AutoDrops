import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import type {
  ClaimResult,
  GameEventDrop,
  LiveChannel,
  TwitchUser,
} from '../../shared/types';
import {
  normalizeGameName,
  parseHlsAllSegments,
  parseHlsLowestVariant,
} from './dropLogic';

export const TWITCH_TV_CLIENT_ID = 'ue6666qo983tsx6so1t0vnawi233wa';
export const TWITCH_TV_ORIGIN = 'https://android.tv.twitch.tv';
export const CLAIM_DROP_PERSISTED_HASH =
  'a455deea71bdc9015b78eb49f4acfbce8baa7ccbedd28e549bb025bd0f751930';
export const TWITCH_GQL_URL = 'https://gql.twitch.tv/gql';
export const TWITCH_DEVICE_URL = 'https://id.twitch.tv/oauth2/device';
export const TWITCH_TOKEN_URL = 'https://id.twitch.tv/oauth2/token';
export const TWITCH_VALIDATE_URL = 'https://id.twitch.tv/oauth2/validate';
export const DEFAULT_BEACON_URLS = [
  'https://beacon.twitch.tv/track',
  'https://trowel.twitch.tv/track',
];

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';
const BEACON_CACHE_OK_TTL_MS = 6 * 3600 * 1000;
const BEACON_CACHE_FALLBACK_TTL_MS = 300 * 1000;

export const ACCOUNT_FULL_QUERY = `query AutoDropsAccountFull {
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
}`;

export const INVENTORY_ONLY_QUERY = `query AutoDropsInventoryOnly {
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
}`;

export const CAMPAIGN_DETAILS_QUERY = `query AutoDropsCampaignDetails($login: String!, $campaignId: ID!) {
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
}`;

export const CLAIM_DROP_MUTATION = `mutation ClaimDrop($input: ClaimDropRewardsInput!) {
  claimDropRewards(input: $input) {
    status
  }
}`;

export const SEND_SPADE_EVENTS_MUTATION = `mutation SendEvents($input: SendSpadeEventsInput!) {
  sendSpadeEvents(input: $input) {
    statusCode
  }
}`;

export const DROP_CURRENT_SESSION_QUERY = `query DropCurrentSession($channelID: ID!) {
  currentUser {
    dropCurrentSession(channelID: $channelID) {
      currentMinutesWatched
      dropID
      channel { id }
    }
  }
}`;

export const GAME_DROPS_STREAMS_QUERY = `query GameDropsStreams($name: String!, $first: Int!) {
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
}`;

export const USERS_LIVE_STATUS_QUERY = `query UsersLiveStatus($ids: [ID!]!) {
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
}`;

export const CHANNEL_LIVE_AND_DROPS_PUBLIC_QUERY = `query ChannelLiveAndDrops($login: String!) {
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
}`;

export const CHANNEL_LIVE_AND_DROPS_QUERY = `query ChannelLiveAndDrops($login: String!) {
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
}`;

export const PLAYBACK_TOKEN_QUERY = `query PlaybackToken($channelName: String!) {
  streamPlaybackAccessToken(
    channelName: $channelName,
    params: { platform: "web", playerBackend: "mediaplayer", playerType: "site" }
  ) {
    value
    signature
  }
}`;

export class TwitchAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TwitchAuthError';
  }
}

export interface DeviceAuthStartResult {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  intervalSec: number;
  expiresAtMs: number;
}

export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}

export interface TokenValidationInfo {
  user_id?: string;
  login?: string;
  expires_in?: number;
}

export interface DropSessionInfo {
  dropID: string;
  currentMinutesWatched: number;
  channelID: string;
}

export interface AccountRawData {
  user: TwitchUser;
  dashboard: any[];
  inventoryInProgress: any[];
  gameEventDrops: GameEventDrop[];
}

export interface HlsHeartbeatResult {
  ok: boolean;
  status: number;
  okCount: number;
  totalCount: number;
}

export interface BeaconHeartbeatResult {
  ok: boolean;
  status: number;
  label: string;
}

export interface ChannelLiveAndCampaigns {
  channel: LiveChannel | null;
  campaigns: any[];
}

function hasDropsEnabledTag(tags: unknown): boolean {
  if (!Array.isArray(tags)) return false;
  return tags.some(
    (t) => typeof t === 'object' && t !== null && String((t as any).name ?? '').toLowerCase() === 'dropsenabled',
  );
}

function mapGameEventDrops(rawGed: unknown): GameEventDrop[] {
  if (!Array.isArray(rawGed)) return [];
  const out: GameEventDrop[] = [];
  for (const g of rawGed) {
    if (!g || typeof g !== 'object' || !(g as any).id) continue;
    const gameObj = (g as any).game ?? {};
    out.push({
      id: String((g as any).id),
      name: String((g as any).name ?? 'Reward'),
      imageUrl: String((g as any).imageURL ?? ''),
      lastAwardedAt: (g as any).lastAwardedAt ?? null,
      totalCount: Number((g as any).totalCount ?? 1),
      gameName: String(gameObj.displayName ?? gameObj.name ?? ''),
    });
  }
  return out;
}

export type HeadRequestFn = (
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
) => Promise<number>;

export class DevicePollFatalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DevicePollFatalError';
  }
}

export class TwitchHeadlessClient {
  private readonly clientSessionId: string;
  private readonly deviceId: string;
  private readonly httpsAgent: https.Agent;
  private readonly httpAgent: http.Agent;
  private readonly customHead?: HeadRequestFn;
  private readonly fetchImpl: typeof fetch;

  private beaconCacheUrls: string[] = [...DEFAULT_BEACON_URLS];
  private beaconCacheAt = 0;
  private beaconCacheTtlMs = 0;
  private beaconConsecutiveFailures = 0;

  constructor(options?: {
    fetchImpl?: typeof fetch;
    headFn?: HeadRequestFn;
  }) {
    this.clientSessionId = crypto.randomBytes(8).toString('hex');
    this.deviceId = crypto.randomBytes(16).toString('hex');
    this.httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 8 });
    this.httpAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.customHead = options?.headFn;
  }

  destroy(): void {
    this.httpsAgent.destroy();
    this.httpAgent.destroy();
  }

  private async httpRequest(
    url: string,
    init: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      timeoutMs?: number;
    } = {},
  ): Promise<{ status: number; text: string }> {
    const controller = new AbortController();
    const timeoutMs = init.timeoutMs ?? 12_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        method: init.method ?? 'GET',
        headers: {
          'User-Agent': BROWSER_UA,
          ...(init.headers ?? {}),
        },
        body: init.body,
        signal: controller.signal,
      });
      const text = init.method === 'HEAD' ? '' : await res.text();
      return { status: res.status, text };
    } finally {
      clearTimeout(timer);
    }
  }

  private sendHeadKeepAlive(urlStr: string, timeoutMs = 8_000): Promise<number> {
    const headers: Record<string, string> = {
      'User-Agent': BROWSER_UA,
      Connection: 'keep-alive',
    };
    if (this.customHead) {
      return this.customHead(urlStr, headers, timeoutMs);
    }

    return new Promise<number>((resolve, reject) => {
      let parsed: URL;
      try {
        parsed = new URL(urlStr);
      } catch (err) {
        reject(err);
        return;
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        reject(new Error(`Unsupported HLS protocol: ${parsed.protocol}`));
        return;
      }
      const isHttps = parsed.protocol === 'https:';
      const mod = isHttps ? https : http;
      const req = mod.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          path: `${parsed.pathname || '/'}${parsed.search || ''}`,
          method: 'HEAD',
          headers,
          agent: isHttps ? this.httpsAgent : this.httpAgent,
          timeout: timeoutMs,
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('timeout', () => {
        req.destroy(new Error('HEAD request timed out'));
      });
      req.on('error', reject);
      req.end();
    });
  }

  async startDeviceAuth(): Promise<DeviceAuthStartResult> {
    const body = new URLSearchParams({
      client_id: TWITCH_TV_CLIENT_ID,
      scopes: '',
    }).toString();
    const { status, text } = await this.httpRequest(TWITCH_DEVICE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (status !== 200) {
      throw new Error(`Twitch device auth failed (HTTP ${status}): ${text.slice(0, 200)}`);
    }
    const data = JSON.parse(text) as {
      device_code: string;
      user_code: string;
      verification_uri?: string;
      interval?: number;
      expires_in?: number;
    };
    const expiresInSec = Number(data.expires_in) > 0 ? Number(data.expires_in) : 1800;
    return {
      deviceCode: data.device_code,
      userCode: data.user_code,
      verificationUri: data.verification_uri ?? 'https://www.twitch.tv/activate',
      intervalSec: Math.max(3, Number(data.interval) || 5),
      expiresAtMs: Date.now() + expiresInSec * 1000,
    };
  }

  async pollDeviceAuth(
    deviceCode: string,
  ): Promise<TokenResponse | 'pending' | 'slow_down' | 'expired'> {
    const body = new URLSearchParams({
      client_id: TWITCH_TV_CLIENT_ID,
      device_code: deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }).toString();
    const { status, text } = await this.httpRequest(TWITCH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (status === 200) {
      return JSON.parse(text) as TokenResponse;
    }
    if (status === 429) {
      return 'slow_down';
    }
    if (status === 400) {
      const lower = text.toLowerCase();
      if (lower.includes('authorization_pending')) return 'pending';
      if (lower.includes('slow_down')) return 'slow_down';
      if (lower.includes('expired') || lower.includes('invalid device')) return 'expired';
      if (lower.includes('access_denied')) {
        throw new DevicePollFatalError('사용자가 Twitch 기기 승인을 거부했습니다.');
      }
      throw new DevicePollFatalError(`Device poll HTTP ${status}: ${text.slice(0, 180)}`);
    }
    if (status === 401 || status === 403 || (status >= 400 && status < 500)) {
      throw new DevicePollFatalError(`Device poll HTTP ${status}: ${text.slice(0, 180)}`);
    }
    throw new Error(`Device poll HTTP ${status}: ${text.slice(0, 180)}`);
  }

  async refreshOAuthToken(refreshToken: string): Promise<TokenResponse | null> {
    const body = new URLSearchParams({
      client_id: TWITCH_TV_CLIENT_ID,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    }).toString();
    const { status, text } = await this.httpRequest(TWITCH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (status === 200) {
      return JSON.parse(text) as TokenResponse;
    }
    if (status === 400 || status === 401 || status === 403) {
      return null;
    }
    throw new Error(`OAuth refresh transient HTTP ${status}: ${text.slice(0, 160)}`);
  }

  async validateToken(token: string): Promise<TokenValidationInfo | null> {
    const { status, text } = await this.httpRequest(TWITCH_VALIDATE_URL, {
      method: 'GET',
      headers: { Authorization: `OAuth ${token}` },
    });
    if (status === 200) {
      return JSON.parse(text) as TokenValidationInfo;
    }
    if (status === 401 || status === 403) {
      return null;
    }
    throw new Error(`OAuth validate transient HTTP ${status}: ${text.slice(0, 160)}`);
  }

  async gql(
    query: string | null,
    variables?: Record<string, unknown>,
    token?: string | null,
    bodyOverride?: Record<string, unknown>,
  ): Promise<any> {
    const headers: Record<string, string> = {
      'Client-Id': TWITCH_TV_CLIENT_ID,
      'Client-Session-Id': this.clientSessionId,
      'X-Device-Id': this.deviceId,
      Origin: TWITCH_TV_ORIGIN,
      Referer: TWITCH_TV_ORIGIN,
      'Content-Type': 'application/json',
    };
    if (token) {
      headers.Authorization = `OAuth ${token}`;
    }
    const payload =
      bodyOverride ??
      (variables !== undefined ? { query, variables } : { query });

    const { status, text } = await this.httpRequest(TWITCH_GQL_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      timeoutMs: 14_000,
    });
    if (status === 401) {
      throw new TwitchAuthError(`GQL HTTP 401: ${text.slice(0, 180)}`);
    }
    if (status !== 200) {
      throw new Error(`GQL HTTP ${status}: ${text.slice(0, 180)}`);
    }
    const parsed = JSON.parse(text);
    const errs = Array.isArray(parsed?.errors) ? parsed.errors : [];
    if (token && errs.length > 0) {
      for (const err of errs) {
        const msg = String(err?.message ?? '').toLowerCase();
        if (
          msg.includes('invalid oauth token') ||
          msg.includes('unauthenticated') ||
          msg.includes('unauthorized')
        ) {
          throw new TwitchAuthError(`GQL auth error: ${msg.slice(0, 160)}`);
        }
      }
    }
    return parsed;
  }

  async fetchGameDropsStreams(gameName: string, limit = 25): Promise<LiveChannel[]> {
    const res = await this.gql(GAME_DROPS_STREAMS_QUERY, { name: gameName, first: limit });
    const game = res?.data?.game;
    const edges = game?.streams?.edges;
    if (!Array.isArray(edges)) return [];
    const out: LiveChannel[] = [];
    for (const edge of edges) {
      const node = edge?.node;
      const bc = node?.broadcaster;
      if (!bc?.login) continue;
      out.push({
        id: String(bc.id ?? ''),
        streamId: String(node.id ?? ''),
        login: String(bc.login).toLowerCase(),
        displayName: String(bc.displayName ?? bc.login),
        title: String(node.title ?? ''),
        viewersCount: Number(node.viewersCount ?? 0),
        gameId: String(game.id ?? ''),
        gameName: String(game.displayName ?? game.name ?? gameName),
        dropsEnabled: true,
        fromDropsDirectory: true,
      });
    }
    return out;
  }

  async fetchUsersLiveStatus(userIds: string[]): Promise<LiveChannel[]> {
    const clean = Array.from(new Set(userIds.filter(Boolean)));
    if (clean.length === 0) return [];
    const out: LiveChannel[] = [];
    for (let i = 0; i < clean.length; i += 50) {
      const chunk = clean.slice(i, i + 50);
      const res = await this.gql(USERS_LIVE_STATUS_QUERY, { ids: chunk });
      const users = Array.isArray(res?.data?.users) ? res.data.users : [];
      for (const u of users) {
        const st = u?.stream;
        if (!st || !u?.login) continue;
        const game = st.game ?? {};
        out.push({
          id: String(u.id ?? ''),
          streamId: String(st.id ?? ''),
          login: String(u.login).toLowerCase(),
          displayName: String(u.displayName ?? u.login),
          title: String(st.title ?? ''),
          viewersCount: Number(st.viewersCount ?? 0),
          gameId: String(game.id ?? ''),
          gameName: String(game.displayName ?? game.name ?? ''),
          dropsEnabled: hasDropsEnabledTag(st.freeformTags),
        });
      }
    }
    return out;
  }

  async fetchChannelLiveAndCampaigns(
    login: string,
    token?: string | null,
  ): Promise<ChannelLiveAndCampaigns> {
    const vars = { login: login.toLowerCase() };
    const useAuth = Boolean(token);
    let res = await this.gql(
      useAuth ? CHANNEL_LIVE_AND_DROPS_QUERY : CHANNEL_LIVE_AND_DROPS_PUBLIC_QUERY,
      vars,
      useAuth ? token : undefined,
    );
    let data = res?.data ?? {};
    if (useAuth && data.channel?.viewerDropCampaigns == null && Array.isArray(res?.errors)) {
      res = await this.gql(CHANNEL_LIVE_AND_DROPS_PUBLIC_QUERY, vars, undefined);
      data = res?.data ?? {};
    }
    const u = data.user;
    const rawCamps = Array.isArray(data.channel?.viewerDropCampaigns)
      ? data.channel.viewerDropCampaigns
      : [];
    let channel: LiveChannel | null = null;
    if (u?.stream && u?.login) {
      const st = u.stream;
      const game = st.game ?? {};
      channel = {
        id: String(u.id ?? ''),
        streamId: String(st.id ?? ''),
        login: String(u.login).toLowerCase(),
        displayName: String(u.displayName ?? u.login),
        title: String(st.title ?? ''),
        viewersCount: Number(st.viewersCount ?? 0),
        gameId: String(game.id ?? ''),
        gameName: String(game.displayName ?? game.name ?? ''),
        dropsEnabled: hasDropsEnabledTag(st.freeformTags),
        verifiedCampaignIds: rawCamps
          .filter((c: any) => c?.id)
          .map((c: any) => String(c.id)),
      };
    }
    return { channel, campaigns: rawCamps };
  }

  async fetchGamePreview(
    gameName: string,
    token?: string | null,
    limit = 20,
  ): Promise<{ rawCampaigns: any[]; streams: LiveChannel[] }> {
    const streams = await this.fetchGameDropsStreams(gameName, limit);
    const targetNorm = normalizeGameName(gameName);
    const rawCampaigns: any[] = [];
    const seenIds = new Set<string>();
    const results = await Promise.allSettled(
      streams.slice(0, 3).map((s) => this.fetchChannelLiveAndCampaigns(s.login, token)),
    );
    for (const res of results) {
      if (res.status !== 'fulfilled') continue;
      for (const c of res.value.campaigns) {
        if (!c || typeof c !== 'object' || !c.id) continue;
        const cid = String(c.id);
        if (seenIds.has(cid)) continue;
        const gObj = c.game;
        if (!gObj || typeof gObj !== 'object') continue;
        const cGnorm = normalizeGameName(gObj.name ?? gObj.displayName);
        if (!cGnorm || cGnorm !== targetNorm) continue;
        seenIds.add(cid);
        rawCampaigns.push(c);
      }
    }
    return { rawCampaigns, streams };
  }

  async fetchPublicTarkovPreview(
    token?: string | null,
  ): Promise<{
    rawCampaigns: any[];
    streams: LiveChannel[];
  }> {
    return this.fetchGamePreview('Escape from Tarkov', token, 20);
  }

  async fetchAccountFull(token: string): Promise<AccountRawData> {
    const res = await this.gql(ACCOUNT_FULL_QUERY, undefined, token);
    const cu = res?.data?.currentUser;
    if (!cu?.id || !cu?.login) {
      throw new TwitchAuthError('currentUser가 null입니다. 토큰이 만료되었을 수 있습니다.');
    }
    const inv = cu.inventory ?? {};
    return {
      user: {
        id: String(cu.id),
        login: String(cu.login),
        displayName: String(cu.displayName ?? cu.login),
        avatarUrl: String(cu.profileImageURL ?? ''),
      },
      dashboard: Array.isArray(cu.dropCampaigns) ? cu.dropCampaigns : [],
      inventoryInProgress: Array.isArray(inv.dropCampaignsInProgress)
        ? inv.dropCampaignsInProgress
        : [],
      gameEventDrops: mapGameEventDrops(inv.gameEventDrops),
    };
  }

  async fetchInventoryOnly(token: string): Promise<{
    user: TwitchUser;
    inventoryInProgress: any[];
    gameEventDrops: GameEventDrop[];
  }> {
    const res = await this.gql(INVENTORY_ONLY_QUERY, undefined, token);
    const cu = res?.data?.currentUser;
    if (!cu?.id || !cu?.login) {
      throw new TwitchAuthError('currentUser가 null입니다.');
    }
    const inv = cu.inventory ?? {};
    return {
      user: {
        id: String(cu.id),
        login: String(cu.login),
        displayName: String(cu.displayName ?? cu.login),
        avatarUrl: String(cu.profileImageURL ?? ''),
      },
      inventoryInProgress: Array.isArray(inv.dropCampaignsInProgress)
        ? inv.dropCampaignsInProgress
        : [],
      gameEventDrops: mapGameEventDrops(inv.gameEventDrops),
    };
  }

  async fetchCampaignDetail(
    token: string,
    login: string,
    campaignId: string,
  ): Promise<any | null> {
    const res = await this.gql(
      CAMPAIGN_DETAILS_QUERY,
      { login, campaignId },
      token,
    );
    const dc = res?.data?.user?.dropCampaign;
    return dc && dc.id ? dc : null;
  }

  async claimDrop(token: string, dropInstanceID: string): Promise<ClaimResult> {
    let res: any = null;
    try {
      res = await this.gql(
        null,
        undefined,
        token,
        {
          operationName: 'DropsPage_ClaimDropRewards',
          variables: { input: { dropInstanceID } },
          extensions: {
            persistedQuery: { version: 1, sha256Hash: CLAIM_DROP_PERSISTED_HASH },
          },
        },
      );
    } catch (err) {
      if (err instanceof TwitchAuthError) throw err;
      res = null;
    }

    let status: string | undefined = res?.data?.claimDropRewards?.status;
    const errsStr = JSON.stringify(res?.errors ?? '').toLowerCase();
    if (
      !status &&
      (!res || errsStr.includes('persistedquerynotfound') || errsStr.includes('error'))
    ) {
      res = await this.gql(
        CLAIM_DROP_MUTATION,
        { input: { dropInstanceID } },
        token,
      );
      status = res?.data?.claimDropRewards?.status;
    }

    if (status === 'ELIGIBLE_FOR_ALL') {
      return { ok: true, status, message: '드롭스 자동 수령 완료!' };
    }
    if (status === 'DROP_INSTANCE_ALREADY_CLAIMED') {
      return {
        ok: true,
        alreadyClaimed: true,
        status,
        message: '이미 수령된 보상입니다.',
      };
    }

    const errMsg =
      status ??
      (res?.errors ? JSON.stringify(res.errors).slice(0, 160) : '알 수 없는 응답');
    const permanent =
      status === 'NOT_ELIGIBLE' ||
      status === 'DROP_INSTANCE_EXPIRED' ||
      status === 'INVALID_DROP_INSTANCE';
    return {
      ok: false,
      status,
      permanent,
      message: `수령 실패: ${errMsg}`,
    };
  }

  async fetchCurrentDropSession(
    token: string,
    channelId: string,
  ): Promise<DropSessionInfo | null> {
    if (!token || !channelId) return null;
    const res = await this.gql(
      DROP_CURRENT_SESSION_QUERY,
      { channelID: String(channelId) },
      token,
    );
    const session = res?.data?.currentUser?.dropCurrentSession;
    if (!session || !session.dropID) return null;
    const mins = Number(session.currentMinutesWatched ?? 0);
    return {
      dropID: String(session.dropID),
      currentMinutesWatched: Number.isFinite(mins) && mins >= 0 ? Math.floor(mins) : 0,
      channelID: String(session.channel?.id ?? channelId),
    };
  }

  async fetchHlsVariantUrl(
    login: string,
    token?: string | null,
  ): Promise<string | null> {
    const res = await this.gql(
      PLAYBACK_TOKEN_QUERY,
      { channelName: login.toLowerCase() },
      token,
    );
    const pat = res?.data?.streamPlaybackAccessToken;
    if (!pat?.value || !pat?.signature) return null;
    // Do NOT pass allow_audio_only=true: selecting 160p30 video ensures Twitch counts Drops watch time
    const params = new URLSearchParams({
      sig: String(pat.signature),
      token: String(pat.value),
    }).toString();
    const usherUrl = `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(
      login.toLowerCase(),
    )}.m3u8?${params}`;
    const { status, text } = await this.httpRequest(usherUrl, { timeoutMs: 10_000 });
    if (status !== 200) return null;
    try {
      JSON.parse(text);
      return null;
    } catch {
      // Expected HLS playlist text
    }
    return parseHlsLowestVariant(text, usherUrl);
  }

  async sendHlsHeadHeartbeat(variantUrl: string): Promise<HlsHeartbeatResult> {
    const { status, text } = await this.httpRequest(variantUrl, {
      headers: { Connection: 'close' },
      timeoutMs: 10_000,
    });
    if (status !== 200) {
      return { ok: false, status, okCount: 0, totalCount: 0 };
    }
    const cleaned = text.replace(/"url": ?".+}",/g, '');
    try {
      JSON.parse(cleaned);
      return { ok: false, status: 0, okCount: 0, totalCount: 0 };
    } catch {
      // Expected HLS media playlist
    }

    const chunks = parseHlsAllSegments(text, variantUrl);
    if (chunks.length === 0) {
      return { ok: false, status: 0, okCount: 0, totalCount: 0 };
    }

    let okCount = 0;
    let lastStatus = 0;
    for (const segUrl of chunks) {
      let st = 0;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          st = await this.sendHeadKeepAlive(segUrl, 8_000);
          break;
        } catch {
          st = 0;
        }
      }
      lastStatus = st;
      if (st >= 200 && st < 300) okCount += 1;
    }

    return {
      ok: chunks.length > 0 && okCount === chunks.length,
      status: lastStatus,
      okCount,
      totalCount: chunks.length,
    };
  }

  async discoverBeaconUrls(login: string, force = false): Promise<string[]> {
    if (
      !force &&
      this.beaconCacheUrls.length > 0 &&
      this.beaconCacheTtlMs > 0 &&
      Date.now() - this.beaconCacheAt < this.beaconCacheTtlMs
    ) {
      return [...this.beaconCacheUrls];
    }

    const urls: string[] = [];
    let foundLive = false;
    try {
      const { status, text: html } = await this.httpRequest(
        `https://www.twitch.tv/${encodeURIComponent(login)}`,
        { timeoutMs: 10_000 },
      );
      if (status === 200) {
        const match =
          /https:\/\/(?:static\.twitchcdn\.net|assets\.twitch\.tv)\/config\/settings\.[0-9a-f]+\.js/.exec(
            html,
          );
        if (match) {
          const settingsRes = await this.httpRequest(match[0], { timeoutMs: 10_000 });
          if (settingsRes.status === 200) {
            for (const key of ['spade_url', 'beacon_url']) {
              const rx = new RegExp(`"${key}"\\s*:\\s*"(https://[^"]+)"`, 'g');
              let bm: RegExpExecArray | null;
              while ((bm = rx.exec(settingsRes.text)) !== null) {
                const cand = bm[1];
                if (!cand.includes('spade.twitch.tv') && !urls.includes(cand)) {
                  urls.push(cand);
                  foundLive = true;
                }
              }
            }
          }
        }
      }
    } catch {
      // Fallback to default beacon endpoints
    }

    for (const fallback of DEFAULT_BEACON_URLS) {
      if (!urls.includes(fallback)) urls.push(fallback);
    }
    this.beaconCacheUrls = urls;
    this.beaconCacheAt = Date.now();
    this.beaconCacheTtlMs = foundLive
      ? BEACON_CACHE_OK_TTL_MS
      : BEACON_CACHE_FALLBACK_TTL_MS;
    return [...urls];
  }

  async sendMinuteWatchedBeacon(params: {
    login: string;
    streamId: string;
    broadcasterId: string;
    userId: string;
    gameName?: string;
    gameId?: string;
    token?: string | null;
  }): Promise<BeaconHeartbeatResult> {
    const { login, streamId, broadcasterId, userId, gameName = '', gameId = '', token } =
      params;
    if (!login || !streamId || !broadcasterId || !userId) {
      return { ok: false, status: 0, label: '' };
    }
    const uidVal: number | string = /^\d+$/.test(userId) ? Number(userId) : userId;
    const payload = [
      {
        event: 'minute-watched',
        properties: {
          broadcast_id: String(streamId),
          channel_id: String(broadcasterId),
          channel: String(login).toLowerCase(),
          client_time: new Date().toISOString(),
          game: String(gameName),
          game_id: String(gameId),
          hidden: false,
          is_live: true,
          live: true,
          location: 'channel',
          logged_in: true,
          minutes_logged: 1,
          muted: false,
          player: 'site',
          user_id: uidVal,
        },
      },
    ];
    const minified = Buffer.from(JSON.stringify(payload), 'utf8');

    let gqlOk = false;
    let gqlStatus = 0;
    if (token) {
      try {
        const g64 = zlib.gzipSync(minified).toString('base64');
        const gRes = await this.gql(
          SEND_SPADE_EVENTS_MUTATION,
          { input: { data: g64 } },
          token,
        );
        const sc = Number(gRes?.data?.sendSpadeEvents?.statusCode ?? 0);
        gqlStatus = Number.isFinite(sc) ? sc : 0;
        if (gqlStatus === 204) gqlOk = true;
      } catch (err) {
        if (err instanceof TwitchAuthError) throw err;
        gqlStatus = 0;
      }
    }

    const body = new URLSearchParams({
      data: minified.toString('base64'),
    }).toString();

    const urls = await this.discoverBeaconUrls(login);
    let beaconOk = false;
    let beaconStatus = 0;
    let lastUrl = urls[0] ?? DEFAULT_BEACON_URLS[0];
    for (const url of urls) {
      lastUrl = url;
      try {
        const { status } = await this.httpRequest(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body,
          timeoutMs: 8_000,
        });
        beaconStatus = status;
        if (status >= 200 && status < 300) {
          beaconOk = true;
          this.beaconConsecutiveFailures = 0;
          break;
        }
      } catch {
        continue;
      }
    }

    if (!beaconOk) {
      this.beaconConsecutiveFailures += 1;
      if (this.beaconConsecutiveFailures >= 3) {
        this.beaconCacheAt = 0;
        this.beaconCacheTtlMs = 0;
        this.beaconConsecutiveFailures = 0;
      }
    }

    if (gqlOk && beaconOk) {
      return { ok: true, status: 204, label: `gql:${gqlStatus}+beacon:${beaconStatus}` };
    }
    if (gqlOk) {
      return { ok: true, status: gqlStatus, label: `gql:${gqlStatus}` };
    }
    let hostShort = 'beacon';
    try {
      hostShort = new URL(lastUrl).hostname || 'beacon';
    } catch {
      // Ignore
    }
    return {
      ok: beaconOk,
      status: beaconStatus,
      label: `${hostShort}:${beaconStatus}`,
    };
  }
}
