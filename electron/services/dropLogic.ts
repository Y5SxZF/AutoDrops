import type {
  AllowedChannel,
  AppSettings,
  DropBenefit,
  DropCampaign,
  GameEventDrop,
  LiveChannel,
  TimeBasedDrop,
  TwitchUser,
} from '../../shared/types';

export const TWITCH_ORIGIN = 'https://www.twitch.tv';

export function isExactOrigin(urlStr: string, expectedOrigin: string): boolean {
  try {
    return new URL(urlStr).origin === expectedOrigin;
  } catch {
    return false;
  }
}

export function isAllowedTwitchNavigationUrl(urlStr: string): boolean {
  if (urlStr === 'about:blank') return true;
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'twitch.tv' || host.endsWith('.twitch.tv');
  } catch {
    return false;
  }
}

export function isTwitchGqlUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname.toLowerCase() === 'gql.twitch.tv' &&
      parsed.pathname === '/gql'
    );
  } catch {
    return false;
  }
}

function pickNonEmptyString(...values: unknown[]): string {
  for (const val of values) {
    if (typeof val === 'string' && val.trim().length > 0) {
      return val;
    }
  }
  return '';
}

function toNonNegativeFinite(value: unknown, fallback = 0): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return num;
}

export function normalizeGameName(name: string | null | undefined): string {
  return (name ?? '').trim().toLowerCase();
}

export function isTarkovGame(gameName: string | null | undefined): boolean {
  const n = normalizeGameName(gameName);
  return n === 'escape from tarkov' || n.startsWith('escape from tarkov:');
}

export function getWatchedGames(
  settings: Pick<AppSettings, 'tarkovWatchlistAutoStart' | 'enabledGameNames'>,
): string[] {
  const games: string[] = [];
  const seen = new Set<string>();
  const add = (name: unknown) => {
    if (typeof name !== 'string') return;
    const cleaned = name.trim();
    const norm = normalizeGameName(cleaned);
    if (cleaned && !seen.has(norm)) {
      seen.add(norm);
      games.push(cleaned);
    }
  };
  if (settings.tarkovWatchlistAutoStart) {
    add('Escape from Tarkov');
  }
  for (const g of settings.enabledGameNames ?? []) {
    add(g);
  }
  return games;
}

export function normalizeDrop(
  rawDrop: any,
  existing?: Partial<TimeBasedDrop>,
): TimeBasedDrop {
  const requiredMinutesWatched = toNonNegativeFinite(
    rawDrop?.requiredMinutesWatched ?? existing?.requiredMinutesWatched ?? 0,
    toNonNegativeFinite(existing?.requiredMinutesWatched, 0),
  );
  const requiredSubs = toNonNegativeFinite(
    rawDrop?.requiredSubs ?? existing?.requiredSubs ?? 0,
    toNonNegativeFinite(existing?.requiredSubs, 0),
  );
  const rawCurrent = toNonNegativeFinite(rawDrop?.self?.currentMinutesWatched, 0);
  const prevCurrent = toNonNegativeFinite(existing?.currentMinutesWatched, 0);
  const currentMinutesWatched = Math.max(rawCurrent, prevCurrent);

  const dropInstanceID: string | null =
    rawDrop?.self?.dropInstanceID ?? existing?.dropInstanceID ?? null;
  const isClaimed = Boolean(rawDrop?.self?.isClaimed || existing?.isClaimed);

  const preconditionDropIds: string[] = Array.isArray(rawDrop?.preconditionDrops)
    ? rawDrop.preconditionDrops
        .map((p: any) => (typeof p === 'string' ? p : p?.id))
        .filter((id: any): id is string => typeof id === 'string' && id.length > 0)
    : existing?.preconditionDropIds ?? [];

  const hasPreconditionsMet =
    typeof rawDrop?.self?.hasPreconditionsMet === 'boolean'
      ? rawDrop.self.hasPreconditionsMet
      : existing?.hasPreconditionsMet ?? preconditionDropIds.length === 0;

  let benefits: DropBenefit[] = existing?.benefits ?? [];
  if (Array.isArray(rawDrop?.benefitEdges) && rawDrop.benefitEdges.length > 0) {
    benefits = rawDrop.benefitEdges
      .map((edge: any) => edge?.benefit)
      .filter(Boolean)
      .map((b: any) => ({
        id: String(b.id ?? ''),
        name: pickNonEmptyString(b.name) || 'Reward',
        imageUrl: pickNonEmptyString(b.imageAssetURL, b.imageUrl),
      }));
  }

  const isSubOnly = requiredSubs > 0 && requiredMinutesWatched <= 0;
  const isWatchable = requiredMinutesWatched > 0 && requiredSubs <= 0;
  const isClaimable =
    Boolean(dropInstanceID) &&
    !isClaimed &&
    isWatchable &&
    currentMinutesWatched >= requiredMinutesWatched;

  return {
    id: String(rawDrop?.id ?? existing?.id ?? ''),
    name: pickNonEmptyString(rawDrop?.name, existing?.name) || 'Drop Reward',
    startAt: rawDrop?.startAt ?? existing?.startAt ?? null,
    endAt: rawDrop?.endAt ?? existing?.endAt ?? null,
    requiredMinutesWatched,
    requiredSubs,
    currentMinutesWatched,
    dropInstanceID,
    isClaimed,
    hasPreconditionsMet,
    preconditionDropIds,
    benefits,
    isSubOnly,
    isWatchable,
    isClaimable,
  };
}

function normalizeAllowedChannels(rawChannels: any): AllowedChannel[] {
  if (!Array.isArray(rawChannels)) return [];
  return rawChannels
    .filter(Boolean)
    .map((ch: any) => ({
      id: String(ch.id ?? ''),
      login: String(ch.name ?? ch.login ?? '').toLowerCase(),
      displayName: pickNonEmptyString(ch.displayName, ch.name, ch.login),
    }))
    .filter((ch) => ch.id.length > 0 || ch.login.length > 0);
}

function mergeRawCampaign(
  existing: DropCampaign | undefined,
  raw: any,
  sourceType: 'dashboard' | 'inventory' | 'detail' | 'public',
): DropCampaign {
  const id = String(raw?.id ?? existing?.id ?? '');
  const gameRaw = raw?.game;
  const game = {
    id: pickNonEmptyString(gameRaw?.id, existing?.game.id),
    name: pickNonEmptyString(gameRaw?.name, gameRaw?.displayName, existing?.game.name),
    displayName: pickNonEmptyString(
      gameRaw?.displayName,
      gameRaw?.name,
      existing?.game.displayName,
    ),
    boxArtURL: pickNonEmptyString(gameRaw?.boxArtURL, existing?.game.boxArtURL),
  };

  // Preserve existing allow ACL when partial objects omit `allow.channels`
  let allowIsEnabled = existing?.allowIsEnabled ?? false;
  let allowedChannels = existing?.allowedChannels ?? [];
  if (raw?.allow && typeof raw.allow === 'object') {
    if (Array.isArray(raw.allow.channels)) {
      const channels = normalizeAllowedChannels(raw.allow.channels);
      allowIsEnabled = raw.allow.isEnabled !== false && channels.length > 0;
      allowedChannels = channels;
    } else if (raw.allow.channels === null && raw.allow.isEnabled === false) {
      allowIsEnabled = false;
      allowedChannels = [];
    }
  }

  // Merge drops by id
  const dropMap = new Map<string, TimeBasedDrop>();
  for (const prev of existing?.drops ?? []) {
    dropMap.set(prev.id, prev);
  }
  if (Array.isArray(raw?.timeBasedDrops)) {
    for (const rawDrop of raw.timeBasedDrops) {
      const dropId = String(rawDrop?.id ?? '');
      if (!dropId) continue;
      dropMap.set(dropId, normalizeDrop(rawDrop, dropMap.get(dropId)));
    }
  }

  const drops = Array.from(dropMap.values()).sort((a, b) => {
    if (a.isSubOnly !== b.isSubOnly) return a.isSubOnly ? 1 : -1;
    if (a.requiredMinutesWatched !== b.requiredMinutesWatched) {
      return a.requiredMinutesWatched - b.requiredMinutesWatched;
    }
    return a.name.localeCompare(b.name);
  });

  // Re-evaluate precondition awareness across sibling drops
  const claimedIds = new Set(drops.filter((d) => d.isClaimed).map((d) => d.id));
  const finalDrops = drops.map((d) => {
    if (d.preconditionDropIds.length === 0) return d;
    const allMet = d.preconditionDropIds.every((pid) => claimedIds.has(pid));
    return {
      ...d,
      hasPreconditionsMet: allMet ? true : d.hasPreconditionsMet,
    };
  });

  const isAccountConnected =
    typeof raw?.self?.isAccountConnected === 'boolean'
      ? raw.self.isAccountConnected
      : existing?.isAccountConnected ?? false;

  const isPublicPreview =
    sourceType === 'public'
      ? existing
        ? existing.isPublicPreview
        : true
      : false;

  const rawStatus = pickNonEmptyString(raw?.status).toUpperCase();
  const prevStatus = existing?.status ? existing.status.toUpperCase() : '';
  let status = rawStatus || prevStatus || 'ACTIVE';
  // Never downgrade an already-EXPIRED campaign back to ACTIVE from stale/secondary data
  if (prevStatus === 'EXPIRED' && status === 'ACTIVE') {
    status = 'EXPIRED';
  }

  return {
    id,
    name: pickNonEmptyString(raw?.name, existing?.name) || 'Campaign',
    description: pickNonEmptyString(raw?.description, existing?.description),
    status,
    startAt: raw?.startAt ?? existing?.startAt ?? null,
    endAt: raw?.endAt ?? existing?.endAt ?? null,
    detailsURL: pickNonEmptyString(raw?.detailsURL, existing?.detailsURL),
    accountLinkURL: pickNonEmptyString(raw?.accountLinkURL, existing?.accountLinkURL),
    ownerName: pickNonEmptyString(raw?.owner?.name, existing?.ownerName),
    game,
    isAccountConnected,
    allowIsEnabled,
    allowedChannels,
    drops: finalDrops,
    isPublicPreview,
  };
}

export function sortCampaigns(
  campaigns: DropCampaign[],
  priorityOrder: string[] = [],
): DropCampaign[] {
  const rankMap = new Map<string, number>();
  priorityOrder.forEach((id, idx) => rankMap.set(id, idx));

  const statusWeight = (status: string) => {
    if (status === 'ACTIVE') return 0;
    if (status === 'UPCOMING') return 1;
    return 2;
  };

  return [...campaigns].sort((a, b) => {
    const aTarkov = isTarkovGame(a.game.name);
    const bTarkov = isTarkovGame(b.game.name);

    const aRank = rankMap.has(a.id) ? rankMap.get(a.id)! : Number.MAX_SAFE_INTEGER;
    const bRank = rankMap.has(b.id) ? rankMap.get(b.id)! : Number.MAX_SAFE_INTEGER;
    if (aRank !== bRank) return aRank - bRank;

    if (aTarkov !== bTarkov) return aTarkov ? -1 : 1;

    const sw = statusWeight(a.status) - statusWeight(b.status);
    if (sw !== 0) return sw;

    const aEnd = a.endAt ? Date.parse(a.endAt) : Number.MAX_SAFE_INTEGER;
    const bEnd = b.endAt ? Date.parse(b.endAt) : Number.MAX_SAFE_INTEGER;
    if (aEnd !== bEnd) return aEnd - bEnd;

    return a.name.localeCompare(b.name);
  });
}

export function mergeCampaignSources(
  dashboardCampaigns: any[] = [],
  inventoryInProgress: any[] = [],
  detailCampaigns: any[] = [],
  publicCampaigns: any[] = [],
  priorityOrder: string[] = [],
): DropCampaign[] {
  const map = new Map<string, DropCampaign>();

  // Order from least to most authoritative for campaign status & progress:
  // public -> detail (may be cached) -> dashboard (authoritative status) -> inventory (live progress)
  for (const raw of publicCampaigns) {
    if (!raw?.id) continue;
    const id = String(raw.id);
    map.set(id, mergeRawCampaign(map.get(id), raw, 'public'));
  }
  for (const raw of detailCampaigns) {
    if (!raw?.id) continue;
    const id = String(raw.id);
    map.set(id, mergeRawCampaign(map.get(id), raw, 'detail'));
  }
  for (const raw of dashboardCampaigns) {
    if (!raw?.id) continue;
    const id = String(raw.id);
    map.set(id, mergeRawCampaign(map.get(id), raw, 'dashboard'));
  }
  for (const raw of inventoryInProgress) {
    if (!raw?.id) continue;
    const id = String(raw.id);
    map.set(id, mergeRawCampaign(map.get(id), raw, 'inventory'));
  }

  return sortCampaigns(Array.from(map.values()), priorityOrder);
}

export function applyClaimedOverrides(
  campaigns: DropCampaign[],
  claimedDropIds: ReadonlySet<string>,
  claimedInstanceIds: ReadonlySet<string>,
): DropCampaign[] {
  if (claimedDropIds.size === 0 && claimedInstanceIds.size === 0) {
    return campaigns;
  }

  return campaigns.map((campaign) => {
    let changed = false;
    const updatedDrops = campaign.drops.map((drop) => {
      const matched =
        claimedDropIds.has(`${campaign.id}:${drop.id}`) ||
        claimedDropIds.has(drop.id) ||
        (drop.dropInstanceID !== null && claimedInstanceIds.has(drop.dropInstanceID));
      if (!matched || (drop.isClaimed && !drop.isClaimable)) return drop;
      changed = true;
      return {
        ...drop,
        isClaimed: true,
        isClaimable: false,
      };
    });

    if (!changed) return campaign;

    const claimedIds = new Set(
      updatedDrops.filter((d) => d.isClaimed).map((d) => d.id),
    );
    const finalDrops = updatedDrops.map((d) => {
      if (d.preconditionDropIds.length === 0) return d;
      const allMet = d.preconditionDropIds.every((pid) => claimedIds.has(pid));
      return allMet && !d.hasPreconditionsMet
        ? { ...d, hasPreconditionsMet: true }
        : d;
    });

    return {
      ...campaign,
      drops: finalDrops,
    };
  });
}

export function prunePriorityOrder(
  priorityOrder: string[],
  validCampaignIds: Iterable<string>,
): string[] {
  const validSet = validCampaignIds instanceof Set
    ? validCampaignIds
    : new Set(validCampaignIds);
  const seen = new Set<string>();
  const pruned: string[] = [];
  for (const id of priorityOrder) {
    if (validSet.has(id) && !seen.has(id)) {
      seen.add(id);
      pruned.push(id);
    }
  }
  return pruned;
}

export function selectCampaignsNeedingDetails(
  campaigns: DropCampaign[],
  cachedDetailIds: ReadonlySet<string>,
  settings?: Pick<
    AppSettings,
    | 'enabledCampaignIds'
    | 'disabledCampaignIds'
    | 'campaignPriorityOrder'
    | 'enabledGameNames'
    | 'tarkovWatchlistAutoStart'
  >,
  limit = 12,
): DropCampaign[] {
  const priorityRank = new Map<string, number>();
  (settings?.campaignPriorityOrder ?? []).forEach((id, idx) =>
    priorityRank.set(id, idx),
  );

  const isEnabled = (c: DropCampaign): boolean => {
    if (!settings) return isTarkovGame(c.game.name);
    if (settings.disabledCampaignIds.includes(c.id)) return false;
    if (settings.enabledCampaignIds.includes(c.id)) return true;
    if (settings.tarkovWatchlistAutoStart && isTarkovGame(c.game.name)) return true;
    const gameNorm = normalizeGameName(c.game.name);
    return settings.enabledGameNames.some(
      (g) => normalizeGameName(g) === gameNorm,
    );
  };

  const candidates = campaigns.filter(
    (c) =>
      c.status === 'ACTIVE' &&
      (c.drops.length === 0 || isTarkovGame(c.game.name) || !cachedDetailIds.has(c.id)),
  );

  candidates.sort((a, b) => {
    const aEnabled = isEnabled(a) ? 0 : 1;
    const bEnabled = isEnabled(b) ? 0 : 1;
    if (aEnabled !== bEnabled) return aEnabled - bEnabled;

    const aMissing = a.drops.length === 0 ? 0 : 1;
    const bMissing = b.drops.length === 0 ? 0 : 1;
    if (aMissing !== bMissing) return aMissing - bMissing;

    const aRank = priorityRank.has(a.id)
      ? priorityRank.get(a.id)!
      : Number.MAX_SAFE_INTEGER;
    const bRank = priorityRank.has(b.id)
      ? priorityRank.get(b.id)!
      : Number.MAX_SAFE_INTEGER;
    if (aRank !== bRank) return aRank - bRank;

    const aTarkov = isTarkovGame(a.game.name) ? 0 : 1;
    const bTarkov = isTarkovGame(b.game.name) ? 0 : 1;
    if (aTarkov !== bTarkov) return aTarkov - bTarkov;

    return a.name.localeCompare(b.name);
  });

  const enabledMissingCount = candidates.filter(
    (c) => isEnabled(c) && c.drops.length === 0,
  ).length;
  const effectiveLimit = Math.min(24, Math.max(limit, enabledMissingCount));
  return candidates.slice(0, effectiveLimit);
}

export function isTimeWindowActive(
  startAt: string | null,
  endAt: string | null,
  nowMs: number,
): boolean {
  if (startAt) {
    const startMs = Date.parse(startAt);
    if (Number.isFinite(startMs) && nowMs < startMs) return false;
  }
  if (endAt) {
    const endMs = Date.parse(endAt);
    if (Number.isFinite(endMs) && nowMs > endMs) return false;
  }
  return true;
}

export function getNextFarmableDrop(
  campaign: DropCampaign,
  nowMs: number = Date.now(),
): TimeBasedDrop | null {
  if (campaign.status !== 'ACTIVE') return null;
  if (!isTimeWindowActive(campaign.startAt, campaign.endAt, nowMs)) return null;

  const claimedIds = new Set(
    campaign.drops.filter((d) => d.isClaimed).map((d) => d.id),
  );

  const candidates = campaign.drops.filter((drop) => {
    if (!drop.isWatchable) return false;
    if (drop.isClaimed) return false;
    if (drop.currentMinutesWatched >= drop.requiredMinutesWatched) return false;
    if (!isTimeWindowActive(drop.startAt, drop.endAt, nowMs)) return false;

    if (drop.preconditionDropIds.length > 0) {
      const allMet = drop.preconditionDropIds.every((pid) => claimedIds.has(pid));
      if (!allMet && !drop.hasPreconditionsMet) return false;
    } else if (!drop.hasPreconditionsMet) {
      return false;
    }

    return true;
  });

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    const aStarted = a.currentMinutesWatched > 0 ? 0 : 1;
    const bStarted = b.currentMinutesWatched > 0 ? 0 : 1;
    if (aStarted !== bStarted) return aStarted - bStarted;

    const aRem = a.requiredMinutesWatched - a.currentMinutesWatched;
    const bRem = b.requiredMinutesWatched - b.currentMinutesWatched;
    if (aRem !== bRem) return aRem - bRem;

    return a.requiredMinutesWatched - b.requiredMinutesWatched;
  });

  return candidates[0];
}

export function getClaimableDrops(
  campaigns: DropCampaign[],
): Array<{ campaign: DropCampaign; drop: TimeBasedDrop }> {
  const result: Array<{ campaign: DropCampaign; drop: TimeBasedDrop }> = [];
  for (const campaign of campaigns) {
    for (const drop of campaign.drops) {
      if (drop.isClaimable) {
        result.push({ campaign, drop });
      }
    }
  }
  return result;
}

export function isCampaignEnabled(
  campaign: DropCampaign,
  settings: AppSettings,
): boolean {
  if (settings.disabledCampaignIds.includes(campaign.id)) return false;
  if (settings.enabledCampaignIds.includes(campaign.id)) return true;
  if (settings.tarkovWatchlistAutoStart && isTarkovGame(campaign.game.name)) {
    return true;
  }
  const gameNorm = normalizeGameName(campaign.game.name);
  if (
    settings.enabledGameNames.some((g) => normalizeGameName(g) === gameNorm)
  ) {
    return true;
  }
  return false;
}

export function selectNextTargetCampaign(
  campaigns: DropCampaign[],
  settings: AppSettings,
  nowMs: number = Date.now(),
): { campaign: DropCampaign; drop: TimeBasedDrop } | null {
  const ordered = sortCampaigns(campaigns, settings.campaignPriorityOrder);

  for (const campaign of ordered) {
    if (!isCampaignEnabled(campaign, settings)) continue;
    if (campaign.status !== 'ACTIVE') continue;
    const drop = getNextFarmableDrop(campaign, nowMs);
    if (drop) {
      return { campaign, drop };
    }
  }
  return null;
}

export function rankEligibleChannels(
  channels: LiveChannel[],
  campaign: DropCampaign,
  settings: AppSettings,
  failedCooldownMap: Map<string, number>,
  nowMs: number = Date.now(),
): LiveChannel[] {
  const blocked = new Set(
    settings.blockedChannels.map((c) => c.trim().toLowerCase()).filter(Boolean),
  );
  const preferredOrder = settings.preferredChannels
    .map((c) => c.trim().toLowerCase())
    .filter(Boolean);
  const preferredIndex = new Map<string, number>();
  preferredOrder.forEach((login, idx) => preferredIndex.set(login, idx));

  const targetGameNorm = normalizeGameName(campaign.game.name);
  const targetGameId = campaign.game.id;

  const hasAcl = campaign.allowIsEnabled && campaign.allowedChannels.length > 0;
  const aclIds = new Set(campaign.allowedChannels.map((c) => c.id).filter(Boolean));
  const aclLogins = new Set(
    campaign.allowedChannels.map((c) => c.login.toLowerCase()).filter(Boolean),
  );

  const eligible = channels.filter((ch) => {
    const login = ch.login.toLowerCase();
    if (blocked.has(login)) return false;

    const cooldownUntil = failedCooldownMap.get(login) ?? 0;
    if (cooldownUntil > nowMs) return false;

    const gameMatches =
      (Boolean(targetGameId) && Boolean(ch.gameId) && ch.gameId === targetGameId) ||
      (Boolean(targetGameNorm) && normalizeGameName(ch.gameName) === targetGameNorm);
    if (!gameMatches) return false;

    if (hasAcl) {
      if (!aclIds.has(ch.id) && !aclLogins.has(login)) return false;
    } else if (!ch.dropsEnabled && !ch.fromDropsDirectory) {
      return false;
    }

    return true;
  });

  return eligible.sort((a, b) => {
    const aPref = preferredIndex.has(a.login.toLowerCase())
      ? preferredIndex.get(a.login.toLowerCase())!
      : Number.MAX_SAFE_INTEGER;
    const bPref = preferredIndex.has(b.login.toLowerCase())
      ? preferredIndex.get(b.login.toLowerCase())!
      : Number.MAX_SAFE_INTEGER;
    if (aPref !== bPref) return aPref - bPref;

    return b.viewersCount - a.viewersCount;
  });
}

export function isWatchdogChannelValid(
  live: LiveChannel | null,
  campaign: DropCampaign | undefined,
  settings: Pick<AppSettings, 'blockedChannels'>,
): boolean {
  if (!live || !campaign || campaign.status !== 'ACTIVE') return false;
  const login = (live.login ?? '').toLowerCase();
  if (!login) return false;
  const blocked = new Set(
    settings.blockedChannels.map((c) => c.trim().toLowerCase()).filter(Boolean),
  );
  if (blocked.has(login)) return false;

  const targetGid = campaign.game?.id ?? '';
  const targetGnorm = normalizeGameName(campaign.game?.name);
  const liveGid = live.gameId ?? '';
  const liveGnorm = normalizeGameName(live.gameName);
  const gameMatch =
    (Boolean(targetGid) && Boolean(liveGid) && liveGid === targetGid) ||
    (Boolean(targetGnorm) && liveGnorm === targetGnorm);
  if (!gameMatch) return false;

  const hasAcl = campaign.allowIsEnabled && campaign.allowedChannels.length > 0;
  if (hasAcl) {
    const aclIds = new Set(campaign.allowedChannels.map((c) => c.id).filter(Boolean));
    const aclLogins = new Set(
      campaign.allowedChannels.map((c) => c.login.toLowerCase()).filter(Boolean),
    );
    if (!aclIds.has(live.id) && !aclLogins.has(login)) return false;
  } else if (!live.dropsEnabled && !live.fromDropsDirectory) {
    return false;
  }

  if (Array.isArray(live.verifiedCampaignIds) && live.verifiedCampaignIds.length > 0) {
    if (!live.verifiedCampaignIds.includes(campaign.id) && !live.fromDropsDirectory) {
      return false;
    }
  }
  return true;
}

function resolveHlsUri(line: string, baseUrl?: string): string | null {
  const uri = line.trim();
  if (!uri || uri.startsWith('#')) return null;
  if (uri.startsWith('https://') || uri.startsWith('http://')) {
    return uri;
  }
  if (baseUrl) {
    try {
      const resolved = new URL(uri, baseUrl);
      if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
        return resolved.toString();
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function parseHlsLowestVariant(
  masterM3u8: string,
  baseUrl?: string,
): string | null {
  const variants: Array<{ bw: number; url: string }> = [];
  const lines = masterM3u8
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let pendingBw: number | null = null;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const match = /BANDWIDTH=(\d+)/.exec(line);
      pendingBw = match ? Number.parseInt(match[1], 10) : 1_000_000_000;
      continue;
    }
    if (line.startsWith('#')) continue;
    const resolved = resolveHlsUri(line, baseUrl);
    if (resolved) {
      variants.push({ bw: pendingBw ?? 1_000_000_000, url: resolved });
      pendingBw = null;
    }
  }

  if (variants.length === 0) return null;
  variants.sort((a, b) => a.bw - b.bw);
  return variants[0].url;
}

export function parseHlsAllSegments(
  mediaM3u8: string,
  baseUrl?: string,
): string[] {
  const segments: string[] = [];
  for (const line of mediaM3u8.split(/\r?\n/)) {
    const resolved = resolveHlsUri(line, baseUrl);
    if (resolved) segments.push(resolved);
  }
  return segments;
}

export function parseHlsLastSegment(
  mediaM3u8: string,
  baseUrl?: string,
): string | null {
  const segments = parseHlsAllSegments(mediaM3u8, baseUrl);
  return segments.length > 0 ? segments[segments.length - 1] : null;
}

export interface ExtractedGqlPayload {
  user: TwitchUser | null;
  hasDashboard: boolean;
  hasInventory: boolean;
  hasGameEventDrops: boolean;
  dashboardCampaigns: any[];
  inventoryInProgress: any[];
  gameEventDrops: GameEventDrop[];
  detailCampaigns: any[];
}

export function extractGqlResponsesFromPayload(payload: any): ExtractedGqlPayload {
  const result: ExtractedGqlPayload = {
    user: null,
    hasDashboard: false,
    hasInventory: false,
    hasGameEventDrops: false,
    dashboardCampaigns: [],
    inventoryInProgress: [],
    gameEventDrops: [],
    detailCampaigns: [],
  };

  const items = Array.isArray(payload) ? payload : payload ? [payload] : [];
  for (const item of items) {
    const data = item?.data;
    if (!data || typeof data !== 'object') continue;

    if (data.currentUser && typeof data.currentUser === 'object') {
      const cu = data.currentUser;
      if (cu.id && cu.login) {
        result.user = {
          id: String(cu.id),
          login: String(cu.login),
          displayName: String(cu.displayName ?? cu.login),
          avatarUrl: String(cu.profileImageURL ?? ''),
        };
      }
      if (Array.isArray(cu.dropCampaigns)) {
        result.hasDashboard = true;
        result.dashboardCampaigns.push(...cu.dropCampaigns);
      }
      if (cu.inventory && typeof cu.inventory === 'object') {
        if (Array.isArray(cu.inventory.dropCampaignsInProgress)) {
          result.hasInventory = true;
          result.inventoryInProgress.push(...cu.inventory.dropCampaignsInProgress);
        }
        if (Array.isArray(cu.inventory.gameEventDrops)) {
          result.hasGameEventDrops = true;
          for (const ged of cu.inventory.gameEventDrops) {
            if (!ged?.id) continue;
            result.gameEventDrops.push({
              id: String(ged.id),
              name: String(ged.name ?? 'Reward'),
              imageUrl: String(ged.imageURL ?? ged.imageUrl ?? ''),
              lastAwardedAt: ged.lastAwardedAt ?? null,
              totalCount: Number(ged.totalCount ?? 1),
              gameName: String(ged.game?.displayName ?? ged.game?.name ?? ''),
            });
          }
        }
      }
    }

    if (data.user?.dropCampaign && typeof data.user.dropCampaign === 'object') {
      result.detailCampaigns.push(data.user.dropCampaign);
    }
  }

  return result;
}
