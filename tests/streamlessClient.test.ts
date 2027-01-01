import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  CLAIM_DROP_PERSISTED_HASH,
  DevicePollFatalError,
  TWITCH_TV_CLIENT_ID,
  TwitchAuthError,
  TwitchHeadlessClient,
} from '../electron/services/twitchHeadlessClient';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('TwitchHeadlessClient', () => {
  it('omits allow_audio_only and HEADs every segment in the 160p30 playlist', async () => {
    const requestedUrls: string[] = [];
    const headCalls: string[] = [];

    const client = new TwitchHeadlessClient({
      fetchImpl: async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('gql.twitch.tv')) {
          return jsonResponse({
            data: { streamPlaybackAccessToken: { value: 'tokval', signature: 'sigval' } },
          });
        }
        if (url.includes('usher.ttvnw.net')) {
          return new Response(
            [
              '#EXTM3U',
              '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080',
              'https://playlist.ttvnw.net/1080p.m3u8',
              '#EXT-X-STREAM-INF:BANDWIDTH=216000,RESOLUTION=284x160',
              'https://playlist.ttvnw.net/160p30.m3u8',
            ].join('\n'),
            { status: 200 },
          );
        }
        return new Response(
          [
            '#EXTM3U',
            '#EXTINF:2.0,',
            'https://cdn.example.net/seg-1.ts',
            '#EXTINF:2.0,',
            'https://cdn.example.net/seg-2.ts',
            '#EXTINF:2.0,',
            'https://cdn.example.net/seg-3.ts',
          ].join('\n'),
          { status: 200 },
        );
      },
      headFn: async (url) => {
        headCalls.push(url);
        return 200;
      },
    });

    try {
      const variant = await client.fetchHlsVariantUrl('pestily', 'my-token');
      expect(variant).toBe('https://playlist.ttvnw.net/160p30.m3u8');
      const usherUrl = requestedUrls.find((u) => u.includes('usher.ttvnw.net'))!;
      expect(usherUrl).not.toContain('allow_audio_only');

      const hb = await client.sendHlsHeadHeartbeat(variant!);
      expect(hb).toEqual({ ok: true, status: 200, okCount: 3, totalCount: 3 });
      expect(headCalls).toEqual([
        'https://cdn.example.net/seg-1.ts',
        'https://cdn.example.net/seg-2.ts',
        'https://cdn.example.net/seg-3.ts',
      ]);
    } finally {
      client.destroy();
    }
  });

  it('sends gzip+base64 sendSpadeEvents GQL mutation and beacon POST with full properties', async () => {
    let gqlBody: any = null;
    let beaconData = '';

    const client = new TwitchHeadlessClient({
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.includes('gql.twitch.tv')) {
          gqlBody = JSON.parse(String(init?.body ?? '{}'));
          expect((init?.headers as Record<string, string>)['Client-Id']).toBe(TWITCH_TV_CLIENT_ID);
          expect((init?.headers as Record<string, string>).Authorization).toBe('OAuth tok123');
          return jsonResponse({ data: { sendSpadeEvents: { statusCode: 204 } } });
        }
        if (url.startsWith('https://www.twitch.tv/')) {
          return new Response('<html></html>', { status: 200 });
        }
        if (url.includes('beacon.twitch.tv')) {
          beaconData = String(init?.body ?? '');
          return new Response(null, { status: 204 });
        }
        return new Response('', { status: 404 });
      },
    });

    try {
      const res = await client.sendMinuteWatchedBeacon({
        login: 'Pestily',
        streamId: '999',
        broadcasterId: '123',
        userId: '456',
        gameName: 'Escape from Tarkov',
        gameId: '491931',
        token: 'tok123',
      });
      expect(res).toEqual({ ok: true, status: 204, label: 'gql:204+beacon:204' });

      const compressed = Buffer.from(gqlBody.variables.input.data, 'base64');
      const parsed = JSON.parse(zlib.gunzipSync(compressed).toString('utf8'));
      expect(parsed[0].event).toBe('minute-watched');
      expect(parsed[0].properties.channel).toBe('pestily');
      expect(parsed[0].properties.broadcast_id).toBe('999');
      expect(parsed[0].properties.channel_id).toBe('123');
      expect(parsed[0].properties.user_id).toBe(456);
      expect(parsed[0].properties.game).toBe('Escape from Tarkov');
      expect(parsed[0].properties.player).toBe('site');

      const decodedBeacon = JSON.parse(
        Buffer.from(new URLSearchParams(beaconData).get('data') ?? '', 'base64').toString('utf8'),
      );
      expect(decodedBeacon[0].event).toBe('minute-watched');
    } finally {
      client.destroy();
    }
  });

  it('claims drops via persisted query first and falls back to raw mutation', async () => {
    const seenBodies: any[] = [];
    const client = new TwitchHeadlessClient({
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        seenBodies.push(body);
        if (seenBodies.length === 1) {
          return jsonResponse({ errors: [{ message: 'PersistedQueryNotFound' }] });
        }
        return jsonResponse({ data: { claimDropRewards: { status: 'ELIGIBLE_FOR_ALL' } } });
      },
    });

    try {
      const res = await client.claimDrop('tok', 'inst-1');
      expect(res.ok).toBe(true);
      expect(seenBodies[0].extensions.persistedQuery.sha256Hash).toBe(CLAIM_DROP_PERSISTED_HASH);
      expect(seenBodies[1].query).toContain('claimDropRewards');
    } finally {
      client.destroy();
    }
  });

  it('parses dropCurrentSession and throws TwitchAuthError on 401', async () => {
    let callCount = 0;
    const client = new TwitchHeadlessClient({
      fetchImpl: async () => {
        callCount += 1;
        if (callCount === 1) {
          return jsonResponse({
            data: {
              currentUser: {
                dropCurrentSession: {
                  dropID: 'drop-abc',
                  currentMinutesWatched: 198,
                  channel: { id: '321' },
                },
              },
            },
          });
        }
        return jsonResponse({ error: 'Unauthorized' }, 401);
      },
    });

    try {
      const sess = await client.fetchCurrentDropSession('tok', '321');
      expect(sess).toEqual({
        dropID: 'drop-abc',
        currentMinutesWatched: 198,
        channelID: '321',
      });
      await expect(client.fetchCurrentDropSession('bad', '321')).rejects.toBeInstanceOf(
        TwitchAuthError,
      );
    } finally {
      client.destroy();
    }
  });

  it('filters null-game badge drops and mismatched games in fetchGamePreview while passing auth token', async () => {
    const seenHeaders: Array<string | undefined> = [];
    const seenQueries: string[] = [];

    const client = new TwitchHeadlessClient({
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const headers = init?.headers as Record<string, string>;
        seenHeaders.push(headers.Authorization);
        seenQueries.push(String(body.query ?? ''));
        if (String(body.query).includes('GameDropsStreams')) {
          return jsonResponse({
            data: {
              game: {
                id: '66366',
                name: 'War Thunder',
                displayName: 'War Thunder',
                streams: {
                  edges: [
                    {
                      node: {
                        id: 's1',
                        title: 'WT Drops',
                        viewersCount: 100,
                        broadcaster: { id: 'b1', login: 'wt_ch', displayName: 'WT_CH' },
                        freeformTags: [{ name: 'DropsEnabled' }],
                      },
                    },
                  ],
                },
              },
            },
          });
        }
        return jsonResponse({
          data: {
            user: {
              id: 'b1',
              login: 'wt_ch',
              displayName: 'WT_CH',
              stream: {
                id: 's1',
                title: 'WT Drops',
                viewersCount: 100,
                game: { id: '66366', name: 'War Thunder', displayName: 'War Thunder' },
                freeformTags: [{ name: 'DropsEnabled' }],
              },
            },
            channel: {
              id: 'b1',
              name: 'wt_ch',
              viewerDropCampaigns: [
                { id: 'badge-only', name: 'AztecEagles1', game: null },
                {
                  id: 'real-wt',
                  name: 'WT Event',
                  self: { isAccountConnected: true },
                  game: { id: '66366', name: 'War Thunder', displayName: 'War Thunder' },
                },
                {
                  id: 'other-game',
                  name: 'Rust Event',
                  game: { id: '263490', name: 'Rust', displayName: 'Rust' },
                },
              ],
            },
          },
        });
      },
    });

    try {
      const { rawCampaigns, streams } = await client.fetchGamePreview('War Thunder', 'tok-xyz', 10);
      expect(streams).toHaveLength(1);
      expect(rawCampaigns.map((c: any) => c.id)).toEqual(['real-wt']);
      expect(seenHeaders[1]).toBe('OAuth tok-xyz');
      expect(seenQueries[1]).toContain('isAccountConnected');
    } finally {
      client.destroy();
    }
  });

  it('distinguishes slow_down, fatal, and transient pollDeviceAuth errors', async () => {
    const responses = [
      new Response('{"message":"rate limited"}', { status: 429 }),
      new Response('{"message":"access_denied"}', { status: 400 }),
      new Response('{"message":"service unavailable"}', { status: 503 }),
    ];
    let idx = 0;
    const client = new TwitchHeadlessClient({
      fetchImpl: async () => responses[idx++]!,
    });
    try {
      expect(await client.pollDeviceAuth('dev-1')).toBe('slow_down');
      await expect(client.pollDeviceAuth('dev-2')).rejects.toBeInstanceOf(DevicePollFatalError);
      try {
        await client.pollDeviceAuth('dev-3');
        throw new Error('Expected transient error');
      } catch (err) {
        expect(err).not.toBeInstanceOf(DevicePollFatalError);
        expect(String(err)).toContain('HTTP 503');
      }
    } finally {
      client.destroy();
    }
  });

  it('omits self field without token and falls back on viewerDropCampaigns null error', async () => {
    const seen: Array<{ auth?: string; query: string }> = [];
    const responses = [
      jsonResponse({
        data: {
          user: { id: 'b1', login: 'pestily', displayName: 'Pestily', stream: null },
          channel: { id: 'b1', name: 'pestily', viewerDropCampaigns: [{ id: 'c1', name: 'Sub Reward' }] },
        },
      }),
      jsonResponse({
        errors: [{ message: 'service error' }],
        data: {
          user: { id: 'b1', login: 'pestily', displayName: 'Pestily', stream: null },
          channel: { id: 'b1', name: 'pestily', viewerDropCampaigns: null },
        },
      }),
      jsonResponse({
        data: {
          user: { id: 'b1', login: 'pestily', displayName: 'Pestily', stream: null },
          channel: { id: 'b1', name: 'pestily', viewerDropCampaigns: [{ id: 'c1', name: 'Sub Reward' }] },
        },
      }),
    ];
    let idx = 0;
    const client = new TwitchHeadlessClient({
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const headers = init?.headers as Record<string, string>;
        seen.push({ auth: headers.Authorization, query: String(body.query ?? '') });
        return responses[idx++]!;
      },
    });
    try {
      const r1 = await client.fetchChannelLiveAndCampaigns('pestily', null);
      expect(r1.campaigns).toHaveLength(1);
      expect(seen[0]?.auth).toBeUndefined();
      expect(seen[0]?.query).not.toContain('isAccountConnected');

      const r2 = await client.fetchChannelLiveAndCampaigns('pestily', 'tok-abc');
      expect(r2.campaigns).toHaveLength(1);
      expect(seen[1]?.auth).toBe('OAuth tok-abc');
      expect(seen[1]?.query).toContain('isAccountConnected');
      expect(seen[2]?.auth).toBeUndefined();
      expect(seen[2]?.query).not.toContain('isAccountConnected');
    } finally {
      client.destroy();
    }
  });
});
