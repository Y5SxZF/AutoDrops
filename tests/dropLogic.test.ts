import { describe, expect, it } from 'vitest';
import type { AppSettings, ClaimedHistoryItem, GameEventDrop, LiveChannel } from '../shared/types';
import {
  applyClaimedOverrides,
  extractGqlResponsesFromPayload,
  getClaimableDrops,
  getNextFarmableDrop,
  getWatchedGames,
  isAllowedTwitchNavigationUrl,
  isExactOrigin,
  isTarkovGame,
  isTwitchGqlUrl,
  isWatchdogChannelValid,
  mergeCampaignSources,
  normalizeDrop,
  parseHlsAllSegments,
  parseHlsLastSegment,
  parseHlsLowestVariant,
  prunePriorityOrder,
  rankEligibleChannels,
  selectCampaignsNeedingDetails,
  selectNextTargetCampaign,
  TWITCH_ORIGIN,
} from '../electron/services/dropLogic';
import {
  sanitizeFullSettings,
  sanitizeSettingsPartial,
} from '../electron/services/storage';
import { computeUniqueAwardedDrops } from '../src/utils/format';

const baseSettings: AppSettings = {
  minimizeToTray: true,
  autoStartWithWindows: false,
  notifyOnClaim: true,
  syncIntervalSec: 60,
  autoClaim: true,
  hideSubOnlyDrops: false,
  tarkovWatchlistAutoStart: true,
  preferredChannels: ['pestily', 'lvndmark'],
  blockedChannels: ['blockedguy'],
  enabledCampaignIds: [],
  disabledCampaignIds: [],
  campaignPriorityOrder: [],
  enabledGameNames: ['Escape from Tarkov'],
};

const tarkovLiveMixedCampaign = {
  id: 'a4acf14d-9ecc-4689-abee-b3eb9601c99e',
  name: 'Winter 26/27 Sub Reward',
  status: 'ACTIVE',
  startAt: '2026-12-27T15:00:00Z',
  endAt: '2027-01-05T14:59:59.999Z',
  detailsURL: 'https://www.escapefromtarkov.com/support/knowledge/516',
  accountLinkURL: 'https://www.escapefromtarkov.com/profile',
  game: {
    id: '491931',
    name: 'Escape from Tarkov',
    displayName: 'Escape from Tarkov',
    boxArtURL: 'https://static-cdn.jtvnw.net/ttv-boxart/491931_IGDB-144x192.jpg',
  },
  allow: { isEnabled: false, channels: null },
  timeBasedDrops: [
    {
      id: 'acd0378d-0079-11f2-8961-0a58a9feac02',
      name: 'Subscription Drops',
      requiredMinutesWatched: 0,
      requiredSubs: 5,
      preconditionDrops: null,
      benefitEdges: [
        { benefit: { id: 'sub-1', name: 'Sub Drops', imageAssetURL: 'https://img/sub.png' } },
      ],
    },
    {
      id: 'e131d67b-0109-11f2-a274-0a58a9feac02',
      name: 'Quest Drops',
      requiredMinutesWatched: 15,
      requiredSubs: 0,
      preconditionDrops: null,
      benefitEdges: [
        { benefit: { id: 'free-1', name: 'Quest Drops', imageAssetURL: 'https://img/free.png' } },
      ],
    },
  ],
};

describe('dropLogic', () => {
  it('detects Escape from Tarkov games accurately', () => {
    expect(isTarkovGame('Escape from Tarkov')).toBe(true);
    expect(isTarkovGame('escape from tarkov')).toBe(true);
    expect(isTarkovGame('Escape from Tarkov: Arena')).toBe(true);
    expect(isTarkovGame('Rust')).toBe(false);
  });

  it('distinguishes sub-only vs free watchable drops in mixed Tarkov campaign', () => {
    const subDrop = normalizeDrop(tarkovLiveMixedCampaign.timeBasedDrops[0]);
    const freeDrop = normalizeDrop(tarkovLiveMixedCampaign.timeBasedDrops[1]);

    expect(subDrop.isSubOnly).toBe(true);
    expect(subDrop.isWatchable).toBe(false);
    expect(subDrop.isClaimable).toBe(false);

    expect(freeDrop.isSubOnly).toBe(false);
    expect(freeDrop.isWatchable).toBe(true);
    expect(freeDrop.requiredMinutesWatched).toBe(15);
  });

  it('never picks sub-only drop as next farmable drop and selects free Quest Drops', () => {
    const campaigns = mergeCampaignSources([], [], [], [tarkovLiveMixedCampaign]);
    expect(campaigns).toHaveLength(1);

    const nextDrop = getNextFarmableDrop(campaigns[0], Date.parse('2026-12-28T09:00:00Z'));
    expect(nextDrop?.id).toBe('e131d67b-0109-11f2-a274-0a58a9feac02');
    expect(nextDrop?.name).toBe('Quest Drops');
  });

  it('merges dashboard, detail, and inventory progress sources and keeps Tarkov first', () => {
    const otherGame = {
      id: 'rust-1',
      name: 'Rust Drops',
      status: 'ACTIVE',
      startAt: '2026-12-20T00:00:00Z',
      endAt: '2026-12-30T00:00:00Z',
      game: { id: '263490', name: 'Rust', displayName: 'Rust', boxArtURL: '' },
      allow: { isEnabled: true, channels: [{ id: '999', name: 'ruststreamer', displayName: 'RustStreamer' }] },
      timeBasedDrops: [
        { id: 'r-drop-1', name: 'Rust Skin', requiredMinutesWatched: 60, requiredSubs: 0 },
      ],
    };

    const inventoryProgress = {
      ...tarkovLiveMixedCampaign,
      self: { isAccountConnected: true },
      timeBasedDrops: [
        {
          id: 'e131d67b-0109-11f2-a274-0a58a9feac02',
          name: 'Quest Drops',
          requiredMinutesWatched: 15,
          requiredSubs: 0,
          self: {
            currentMinutesWatched: 15,
            dropInstanceID: 'instance-abc',
            isClaimed: false,
            hasPreconditionsMet: true,
          },
        },
      ],
    };

    const merged = mergeCampaignSources(
      [otherGame, { id: tarkovLiveMixedCampaign.id, name: tarkovLiveMixedCampaign.name, status: 'ACTIVE', game: tarkovLiveMixedCampaign.game }],
      [inventoryProgress],
      [tarkovLiveMixedCampaign],
      [],
    );

    expect(merged[0].game.name).toBe('Escape from Tarkov');
    expect(merged[0].isAccountConnected).toBe(true);
    expect(merged[0].isPublicPreview).toBe(false);

    const claimable = getClaimableDrops(merged);
    expect(claimable).toHaveLength(1);
    expect(claimable[0].drop.dropInstanceID).toBe('instance-abc');
  });

  it('respects precondition chains before advancing', () => {
    const campaign = mergeCampaignSources([], [], [], [
      {
        id: 'chain-1',
        name: 'Sequential Drops',
        status: 'ACTIVE',
        startAt: '2026-12-20T00:00:00Z',
        endAt: '2027-01-10T00:00:00Z',
        game: { id: '491931', name: 'Escape from Tarkov', displayName: 'Escape from Tarkov', boxArtURL: '' },
        allow: { isEnabled: false, channels: null },
        timeBasedDrops: [
          {
            id: 'd1',
            name: 'Drop 1',
            requiredMinutesWatched: 30,
            requiredSubs: 0,
            self: { currentMinutesWatched: 30, dropInstanceID: 'i1', isClaimed: false, hasPreconditionsMet: true },
          },
          {
            id: 'd2',
            name: 'Drop 2',
            requiredMinutesWatched: 60,
            requiredSubs: 0,
            preconditionDrops: [{ id: 'd1' }],
            self: { currentMinutesWatched: 0, isClaimed: false, hasPreconditionsMet: false },
          },
        ],
      },
    ])[0];

    // d1 finished but unclaimed, d2 precondition unmet
    expect(getNextFarmableDrop(campaign, Date.parse('2026-12-28T09:00:00Z'))).toBeNull();

    // Once d1 is claimed, d2 unlocks
    campaign.drops[0].isClaimed = true;
    expect(getNextFarmableDrop(campaign, Date.parse('2026-12-28T09:00:00Z'))?.id).toBe('d2');
  });

  it('respects disabledCampaignIds and picks next enabled campaign', () => {
    const tarkov = { ...tarkovLiveMixedCampaign };
    const rust = {
      id: 'rust-2',
      name: 'Rust Campaign',
      status: 'ACTIVE',
      startAt: '2026-12-20T00:00:00Z',
      endAt: '2027-01-02T00:00:00Z',
      game: { id: '263490', name: 'Rust', displayName: 'Rust', boxArtURL: '' },
      allow: { isEnabled: false, channels: null },
      timeBasedDrops: [{ id: 'rd-1', name: 'AK Skin', requiredMinutesWatched: 60, requiredSubs: 0 }],
    };

    const campaigns = mergeCampaignSources([tarkov, rust]);
    const now = Date.parse('2026-12-28T09:00:00Z');

    // Tarkov auto-selected by default
    expect(selectNextTargetCampaign(campaigns, baseSettings, now)?.campaign.id).toBe(tarkov.id);

    // Disable Tarkov explicitly and enable Rust
    const customSettings: AppSettings = {
      ...baseSettings,
      disabledCampaignIds: [tarkov.id],
      enabledCampaignIds: [rust.id],
    };
    expect(selectNextTargetCampaign(campaigns, customSettings, now)?.campaign.id).toBe(rust.id);
  });

  it('filters ACL, blocked, cooldown channels and ranks preferred streamers first', () => {
    const channels: LiveChannel[] = [
      { id: '1', login: 'bigstreamer', displayName: 'Big', title: '', viewersCount: 50000, gameId: '491931', gameName: 'Escape from Tarkov', dropsEnabled: true },
      { id: '2', login: 'lvndmark', displayName: 'LVNDMARK', title: '', viewersCount: 20000, gameId: '491931', gameName: 'Escape from Tarkov', dropsEnabled: true },
      { id: '3', login: 'pestily', displayName: 'Pestily', title: '', viewersCount: 12000, gameId: '491931', gameName: 'Escape from Tarkov', dropsEnabled: true },
      { id: '4', login: 'blockedguy', displayName: 'Blocked', title: '', viewersCount: 99999, gameId: '491931', gameName: 'Escape from Tarkov', dropsEnabled: true },
      { id: '5', login: 'othergame', displayName: 'Other', title: '', viewersCount: 80000, gameId: '111', gameName: 'Other', dropsEnabled: true },
    ];

    const openCampaign = mergeCampaignSources([tarkovLiveMixedCampaign])[0];
    const rankedOpen = rankEligibleChannels(channels, openCampaign, baseSettings, new Map(), 1000);
    expect(rankedOpen.map((c) => c.login)).toEqual(['pestily', 'lvndmark', 'bigstreamer']);

    const cooldown = new Map([['pestily', 5000]]);
    const rankedCooldown = rankEligibleChannels(channels, openCampaign, baseSettings, cooldown, 1000);
    expect(rankedCooldown.map((c) => c.login)).toEqual(['lvndmark', 'bigstreamer']);

    const aclCampaign = mergeCampaignSources([
      {
        ...tarkovLiveMixedCampaign,
        allow: {
          isEnabled: true,
          channels: [{ id: '1', name: 'bigstreamer', displayName: 'Big' }],
        },
      },
    ])[0];
    const rankedAcl = rankEligibleChannels(channels, aclCampaign, baseSettings, new Map(), 1000);
    expect(rankedAcl.map((c) => c.login)).toEqual(['bigstreamer']);
  });

  it('extracts GQL payloads from both single object and batched array responses', () => {
    const batched = [
      {
        data: {
          currentUser: {
            id: '42',
            login: 'tester',
            displayName: 'Tester',
            dropCampaigns: [{ id: 'c1' }],
          },
        },
      },
      {
        data: {
          currentUser: {
            inventory: {
              dropCampaignsInProgress: [{ id: 'c1' }],
              gameEventDrops: [{ id: 'g1', name: 'Badge', totalCount: 2, game: { displayName: 'Escape from Tarkov' } }],
            },
          },
        },
      },
      {
        data: {
          user: {
            dropCampaign: { id: 'c2' },
          },
        },
      },
    ];

    const extracted = extractGqlResponsesFromPayload(batched);
    expect(extracted.user?.login).toBe('tester');
    expect(extracted.hasDashboard).toBe(true);
    expect(extracted.hasInventory).toBe(true);
    expect(extracted.hasGameEventDrops).toBe(true);
    expect(extracted.dashboardCampaigns).toHaveLength(1);
    expect(extracted.inventoryInProgress).toHaveLength(1);
    expect(extracted.gameEventDrops).toHaveLength(1);
    expect(extracted.detailCampaigns).toHaveLength(1);
  });

  it('tracks field presence separately for gameEventDrops-only vs empty inventory payloads', () => {
    const gedOnly = extractGqlResponsesFromPayload({
      data: {
        currentUser: {
          id: '42',
          login: 'tester',
          inventory: {
            gameEventDrops: [{ id: 'g1', name: 'Badge', totalCount: 1 }],
          },
        },
      },
    });
    expect(gedOnly.hasDashboard).toBe(false);
    expect(gedOnly.hasInventory).toBe(false);
    expect(gedOnly.hasGameEventDrops).toBe(true);

    const emptyInv = extractGqlResponsesFromPayload({
      data: {
        currentUser: {
          id: '42',
          login: 'tester',
          inventory: {
            dropCampaignsInProgress: [],
          },
        },
      },
    });
    expect(emptyInv.hasDashboard).toBe(false);
    expect(emptyInv.hasInventory).toBe(true);
    expect(emptyInv.inventoryInProgress).toEqual([]);
    expect(emptyInv.hasGameEventDrops).toBe(false);
  });

  it('preserves existing ACL on partial allow objects and non-empty strings on blank overwrites', () => {
    const detail = {
      id: 'acl-camp',
      name: 'ACL Campaign',
      description: 'Full description',
      status: 'ACTIVE',
      detailsURL: 'https://example.com/details',
      accountLinkURL: 'https://example.com/link',
      game: {
        id: '100',
        name: 'Rust',
        displayName: 'Rust',
        boxArtURL: 'https://img/box.jpg',
      },
      allow: {
        isEnabled: true,
        channels: [{ id: 'ch-1', name: 'alice', displayName: 'Alice' }],
      },
      timeBasedDrops: [
        { id: 'd1', name: 'Skin', requiredMinutesWatched: 30, requiredSubs: 0 },
      ],
    };

    const partialUpdate = {
      id: 'acl-camp',
      name: '',
      description: '',
      detailsURL: '',
      accountLinkURL: '',
      game: { id: '100', name: '', displayName: '', boxArtURL: '' },
      // Missing `channels` property should NOT clear existing ACL
      allow: { isEnabled: true },
    };

    const merged = mergeCampaignSources([partialUpdate], [], [detail]);
    expect(merged[0].allowIsEnabled).toBe(true);
    expect(merged[0].allowedChannels).toEqual([
      { id: 'ch-1', login: 'alice', displayName: 'Alice' },
    ]);
    expect(merged[0].name).toBe('ACL Campaign');
    expect(merged[0].description).toBe('Full description');
    expect(merged[0].detailsURL).toBe('https://example.com/details');
    expect(merged[0].accountLinkURL).toBe('https://example.com/link');
    expect(merged[0].game.boxArtURL).toBe('https://img/box.jpg');

    const cleared = mergeCampaignSources(
      [{ id: 'acl-camp', allow: { isEnabled: false, channels: null } }],
      [],
      [detail],
    );
    expect(cleared[0].allowIsEnabled).toBe(false);
    expect(cleared[0].allowedChannels).toEqual([]);
  });

  it('never downgrades EXPIRED dashboard status back to ACTIVE from stale detail or inventory', () => {
    const staleDetail = {
      id: 'exp-1',
      name: 'Old Event',
      status: 'ACTIVE',
      game: { id: '491931', name: 'Escape from Tarkov', displayName: 'Escape from Tarkov' },
      timeBasedDrops: [
        { id: 'd1', name: 'Reward', requiredMinutesWatched: 30, requiredSubs: 0 },
      ],
    };
    const freshDashboard = {
      id: 'exp-1',
      name: 'Old Event',
      status: 'EXPIRED',
      game: { id: '491931', name: 'Escape from Tarkov', displayName: 'Escape from Tarkov' },
    };
    const lingeringInventory = {
      id: 'exp-1',
      name: 'Old Event',
      status: 'ACTIVE',
      game: { id: '491931', name: 'Escape from Tarkov', displayName: 'Escape from Tarkov' },
      timeBasedDrops: [
        {
          id: 'd1',
          name: 'Reward',
          requiredMinutesWatched: 30,
          requiredSubs: 0,
          self: { currentMinutesWatched: 30, dropInstanceID: 'inst-exp', isClaimed: false },
        },
      ],
    };

    const merged = mergeCampaignSources([freshDashboard], [lingeringInventory], [staleDetail]);
    expect(merged[0].status).toBe('EXPIRED');
    expect(getNextFarmableDrop(merged[0])).toBeNull();
    // Claimable reward earned before expiry remains claimable
    expect(getClaimableDrops(merged)).toHaveLength(1);
  });

  it('applies claimed overrides to prevent stale cache resurrection and unlock preconditions', () => {
    const merged = mergeCampaignSources([], [], [
      {
        id: 'c-resurrect',
        name: 'Resurrection Test',
        status: 'ACTIVE',
        game: { id: '1', name: 'Test', displayName: 'Test' },
        timeBasedDrops: [
          {
            id: 'd1',
            name: 'Drop 1',
            requiredMinutesWatched: 15,
            requiredSubs: 0,
            self: { currentMinutesWatched: 15, dropInstanceID: 'inst-1', isClaimed: false },
          },
          {
            id: 'd2',
            name: 'Drop 2',
            requiredMinutesWatched: 30,
            requiredSubs: 0,
            preconditionDrops: [{ id: 'd1' }],
            self: { currentMinutesWatched: 0, isClaimed: false, hasPreconditionsMet: false },
          },
        ],
      },
    ]);

    const overridden = applyClaimedOverrides(
      merged,
      new Set(['c-resurrect:d1']),
      new Set(),
    );
    expect(overridden[0].drops[0].isClaimed).toBe(true);
    expect(overridden[0].drops[0].isClaimable).toBe(false);
    expect(overridden[0].drops[1].hasPreconditionsMet).toBe(true);
    expect(getClaimableDrops(overridden)).toHaveLength(0);
    expect(getNextFarmableDrop(overridden[0])?.id).toBe('d2');
  });

  it('prioritizes enabled non-Tarkov campaigns ranked #13+ when selecting details to fetch', () => {
    const raw = Array.from({ length: 16 }, (_, idx) => ({
      id: `camp-${idx + 1}`,
      name: `Campaign ${String(idx + 1).padStart(2, '0')}`,
      status: 'ACTIVE',
      game: {
        id: `game-${idx + 1}`,
        name: idx < 5 ? 'Escape from Tarkov' : `OtherGame ${idx + 1}`,
        displayName: idx < 5 ? 'Escape from Tarkov' : `OtherGame ${idx + 1}`,
      },
      timeBasedDrops: [],
    }));
    const campaigns = mergeCampaignSources(raw);
    const customSettings: AppSettings = {
      ...baseSettings,
      tarkovWatchlistAutoStart: false,
      enabledGameNames: [],
      enabledCampaignIds: ['camp-15'],
      campaignPriorityOrder: ['camp-15'],
    };

    const selected = selectCampaignsNeedingDetails(campaigns, new Set(), customSettings, 12);
    expect(selected[0].id).toBe('camp-15');
    expect(selected.length).toBe(12);
  });

  it('prunes stale IDs from priority order and rejects empty-game channel matches', () => {
    expect(prunePriorityOrder(['old', 'a', 'a', 'b', 'gone'], ['a', 'b', 'c'])).toEqual(['a', 'b']);

    const emptyGameCamp = mergeCampaignSources([
      {
        id: 'empty-game',
        name: 'No Game Info',
        status: 'ACTIVE',
        game: { id: '', name: '', displayName: '' },
        allow: { isEnabled: false, channels: null },
      },
    ])[0];
    const channels: LiveChannel[] = [
      { id: '1', login: 'rand', displayName: 'Rand', title: '', viewersCount: 10, gameId: '', gameName: '', dropsEnabled: true },
    ];
    expect(rankEligibleChannels(channels, emptyGameCamp, baseSettings, new Map(), 1000)).toEqual([]);
  });

  it('validates Twitch URLs strictly against origin prefix bypass and spoofed GQL paths', () => {
    expect(isExactOrigin('https://www.twitch.tv/drops/inventory', TWITCH_ORIGIN)).toBe(true);
    expect(isExactOrigin('https://www.twitch.tv.evil.com/drops/inventory', TWITCH_ORIGIN)).toBe(false);
    expect(isExactOrigin('http://www.twitch.tv/drops/inventory', TWITCH_ORIGIN)).toBe(false);

    expect(isAllowedTwitchNavigationUrl('about:blank')).toBe(true);
    expect(isAllowedTwitchNavigationUrl('https://passport.twitch.tv/sessions')).toBe(true);
    expect(isAllowedTwitchNavigationUrl('https://www.twitch.tv.evil.com/login')).toBe(false);
    expect(isAllowedTwitchNavigationUrl('javascript:alert(1)')).toBe(false);

    expect(isTwitchGqlUrl('https://gql.twitch.tv/gql')).toBe(true);
    expect(isTwitchGqlUrl('https://evil.example/?next=gql.twitch.tv/gql')).toBe(false);
    expect(isTwitchGqlUrl('https://gql.twitch.tv/other')).toBe(false);
  });

  it('sanitizes malformed settings and clamps syncIntervalSec safely', () => {
    expect(
      sanitizeSettingsPartial({
        syncIntervalSec: Number.NaN,
        autoClaim: 'yes',
        preferredChannels: [' Pestily ', 'pestily', 123, ''],
      }),
    ).toEqual({
      preferredChannels: ['pestily'],
    });

    const full = sanitizeFullSettings({
      syncIntervalSec: 1,
      blockedChannels: [' Foo ', 'foo', 'BAR'],
    });
    expect(full.syncIntervalSec).toBe(30);
    expect(full.blockedChannels).toEqual(['foo', 'bar']);

    const capped = sanitizeFullSettings({ syncIntervalSec: 99999 });
    expect(capped.syncIntervalSec).toBe(3600);
  });

  it('deduplicates AutoDrops claimHistory against Twitch gameEventDrops', () => {
    const history: ClaimedHistoryItem[] = [
      {
        id: 'c1:d1',
        dropId: 'd1',
        dropName: 'Quest Drops',
        campaignId: 'c1',
        campaignName: 'Winter Drops',
        gameName: 'Escape from Tarkov',
        benefitName: 'Tarkov Crate',
        imageUrl: '',
        claimedAt: '2026-12-28T00:00:00Z',
        source: 'auto',
      },
    ];
    const twitchDrops: GameEventDrop[] = [
      {
        id: 'ged-1',
        name: 'Tarkov Crate',
        imageUrl: '',
        lastAwardedAt: '2026-12-28T00:01:00Z',
        totalCount: 1,
        gameName: 'Escape from Tarkov',
      },
      {
        id: 'ged-2',
        name: 'Older Badge',
        imageUrl: '',
        lastAwardedAt: '2026-12-01T00:00:00Z',
        totalCount: 1,
        gameName: 'Rust',
      },
    ];

    const res = computeUniqueAwardedDrops(history, twitchDrops);
    expect(res.totalUnique).toBe(2);
    expect(res.uniqueGameEventDrops.map((g) => g.id)).toEqual(['ged-2']);
  });

  it('parses HLS lowest variant, all segments, and last segment including relative URIs', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080',
      'https://playlist.ttvnw.net/1080p.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=216000,RESOLUTION=284x160',
      'https://playlist.ttvnw.net/160p30.m3u8',
    ].join('\n');
    expect(parseHlsLowestVariant(master)).toBe('https://playlist.ttvnw.net/160p30.m3u8');

    const relMaster = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\nhigh/i.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=100000\nlow/i.m3u8\n';
    expect(parseHlsLowestVariant(relMaster, 'https://usher.ttvnw.net/api/channel/hls/test.m3u8')).toBe(
      'https://usher.ttvnw.net/api/channel/hls/low/i.m3u8',
    );

    const media = '#EXTM3U\n#EXTINF:2.0,\nseg-1.ts\n#EXTINF:2.0,\nchunks/seg-2.ts\n';
    expect(parseHlsAllSegments(media, 'https://cdn.hls.ttvnw.net/live/index.m3u8')).toEqual([
      'https://cdn.hls.ttvnw.net/live/seg-1.ts',
      'https://cdn.hls.ttvnw.net/live/chunks/seg-2.ts',
    ]);
    expect(parseHlsLastSegment(media, 'https://cdn.hls.ttvnw.net/live/index.m3u8')).toBe(
      'https://cdn.hls.ttvnw.net/live/chunks/seg-2.ts',
    );
  });

  it('accepts fromDropsDirectory channels lacking freeform DropsEnabled tag in ranking and watchdog', () => {
    const camp = mergeCampaignSources([tarkovLiveMixedCampaign])[0];
    const jpChannel: LiveChannel = {
      id: '77',
      login: 'fps_shaka',
      displayName: 'fps_shaka',
      title: 'Tarkov stream',
      viewersCount: 15000,
      gameId: '491931',
      gameName: 'Escape from Tarkov',
      dropsEnabled: false,
      fromDropsDirectory: true,
    };

    const ranked = rankEligibleChannels([jpChannel], camp, baseSettings, new Map(), 1000);
    expect(ranked.map((c) => c.login)).toEqual(['fps_shaka']);
    expect(isWatchdogChannelValid(jpChannel, camp, baseSettings)).toBe(true);
    expect(
      isWatchdogChannelValid({ ...jpChannel, fromDropsDirectory: false }, camp, baseSettings),
    ).toBe(false);
    expect(
      isWatchdogChannelValid(jpChannel, camp, { blockedChannels: ['fps_shaka'] }),
    ).toBe(false);
  });

  it('deduplicates watched games with Escape from Tarkov first when watchlist enabled', () => {
    expect(
      getWatchedGames({
        tarkovWatchlistAutoStart: true,
        enabledGameNames: ['War Thunder', 'escape from tarkov', '  war thunder  ', ''],
      }),
    ).toEqual(['Escape from Tarkov', 'War Thunder']);
  });
});
