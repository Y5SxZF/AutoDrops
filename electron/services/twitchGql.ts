import type { LiveChannel } from '../../shared/types';
import { mergeCampaignSources } from './dropLogic';
import type { DropCampaign } from '../../shared/types';

export const TWITCH_GQL_ENDPOINT = 'https://gql.twitch.tv/gql';
export const TWITCH_PUBLIC_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';

export const INVENTORY_QUERY = `query AutoDropsInventory {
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

export const DASHBOARD_QUERY = `query AutoDropsDashboard {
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

async function postPublicGql<T = any>(
  query: string,
  variables?: Record<string, unknown>,
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(TWITCH_GQL_ENDPOINT, {
      method: 'POST',
      headers: {
        'Client-Id': TWITCH_PUBLIC_CLIENT_ID,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query, variables }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Twitch GQL HTTP ${res.status}`);
    }
    const json = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
    if (!json.data && json.errors?.length) {
      throw new Error(json.errors.map((e) => e.message).join('; '));
    }
    return (json.data ?? {}) as T;
  } finally {
    clearTimeout(timeout);
  }
}

function hasDropsEnabledTag(tags: Array<{ name?: string }> | null | undefined): boolean {
  if (!Array.isArray(tags)) return false;
  return tags.some((t) => (t?.name ?? '').toLowerCase() === 'dropsenabled');
}

export async function fetchGameDropsStreams(
  gameName: string,
  limit = 25,
): Promise<LiveChannel[]> {
  const query = `query GameDropsStreams($name: String!, $first: Int!) {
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

  const data = await postPublicGql<any>(query, { name: gameName, first: limit });
  const game = data?.game;
  if (!game?.streams?.edges) return [];

  return game.streams.edges
    .map((edge: any) => edge?.node)
    .filter((node: any) => node?.broadcaster?.login)
    .map((node: any): LiveChannel => ({
      id: String(node.broadcaster.id ?? ''),
      login: String(node.broadcaster.login).toLowerCase(),
      displayName: String(node.broadcaster.displayName ?? node.broadcaster.login),
      title: String(node.title ?? ''),
      viewersCount: Number(node.viewersCount ?? 0),
      gameId: String(game.id ?? ''),
      gameName: String(game.displayName ?? game.name ?? gameName),
      dropsEnabled: true,
    }));
}

export async function fetchUsersLiveStatus(userIds: string[]): Promise<LiveChannel[]> {
  const cleanIds = Array.from(new Set(userIds.filter(Boolean)));
  if (cleanIds.length === 0) return [];

  const query = `query UsersLiveStatus($ids: [ID!]!) {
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

  const results: LiveChannel[] = [];
  for (let i = 0; i < cleanIds.length; i += 50) {
    const chunk = cleanIds.slice(i, i + 50);
    const data = await postPublicGql<any>(query, { ids: chunk });
    const users = Array.isArray(data?.users) ? data.users : [];
    for (const u of users) {
      if (!u?.stream || !u?.login) continue;
      results.push({
        id: String(u.id ?? ''),
        login: String(u.login).toLowerCase(),
        displayName: String(u.displayName ?? u.login),
        title: String(u.stream.title ?? ''),
        viewersCount: Number(u.stream.viewersCount ?? 0),
        gameId: String(u.stream.game?.id ?? ''),
        gameName: String(u.stream.game?.displayName ?? u.stream.game?.name ?? ''),
        dropsEnabled: hasDropsEnabledTag(u.stream.freeformTags),
      });
    }
  }

  return results;
}

export interface ChannelLiveAndCampaigns {
  channel: LiveChannel | null;
  campaigns: any[];
}

export async function fetchChannelLiveAndCampaigns(
  login: string,
): Promise<ChannelLiveAndCampaigns> {
  const query = `query ChannelLiveAndDrops($login: String!) {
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

  const data = await postPublicGql<any>(query, { login: login.toLowerCase() });
  const u = data?.user;
  const liveChannel: LiveChannel | null =
    u?.stream && u?.login
      ? {
          id: String(u.id ?? ''),
          login: String(u.login).toLowerCase(),
          displayName: String(u.displayName ?? u.login),
          title: String(u.stream.title ?? ''),
          viewersCount: Number(u.stream.viewersCount ?? 0),
          gameId: String(u.stream.game?.id ?? ''),
          gameName: String(u.stream.game?.displayName ?? u.stream.game?.name ?? ''),
          dropsEnabled: hasDropsEnabledTag(u.stream.freeformTags),
          verifiedCampaignIds: Array.isArray(data?.channel?.viewerDropCampaigns)
            ? data.channel.viewerDropCampaigns.map((c: any) => String(c.id))
            : [],
        }
      : null;

  const campaigns = Array.isArray(data?.channel?.viewerDropCampaigns)
    ? data.channel.viewerDropCampaigns
    : [];

  return { channel: liveChannel, campaigns };
}

export async function fetchPublicTarkovPreview(): Promise<{
  campaigns: DropCampaign[];
  streams: LiveChannel[];
}> {
  const streams = await fetchGameDropsStreams('Escape from Tarkov', 20);
  const sampleLogins = streams.slice(0, 3).map((s) => s.login);
  const rawCampaigns: any[] = [];

  const results = await Promise.allSettled(
    sampleLogins.map((login) => fetchChannelLiveAndCampaigns(login)),
  );
  for (const res of results) {
    if (res.status === 'fulfilled') {
      rawCampaigns.push(...res.value.campaigns);
    }
  }

  const campaigns = mergeCampaignSources([], [], [], rawCampaigns);
  return { campaigns, streams };
}
