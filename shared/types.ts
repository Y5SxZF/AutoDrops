export interface TwitchUser {
  id: string;
  login: string;
  displayName: string;
  avatarUrl: string;
}

export interface DropBenefit {
  id: string;
  name: string;
  imageUrl: string;
}

export interface TimeBasedDrop {
  id: string;
  name: string;
  startAt: string | null;
  endAt: string | null;
  requiredMinutesWatched: number;
  requiredSubs: number;
  currentMinutesWatched: number;
  dropInstanceID: string | null;
  isClaimed: boolean;
  hasPreconditionsMet: boolean;
  preconditionDropIds: string[];
  benefits: DropBenefit[];
  isSubOnly: boolean;
  isWatchable: boolean;
  isClaimable: boolean;
}

export interface AllowedChannel {
  id: string;
  login: string;
  displayName: string;
}

export interface DropCampaign {
  id: string;
  name: string;
  description: string;
  status: 'ACTIVE' | 'UPCOMING' | 'EXPIRED' | string;
  startAt: string | null;
  endAt: string | null;
  detailsURL: string;
  accountLinkURL: string;
  ownerName: string;
  game: {
    id: string;
    name: string;
    displayName: string;
    boxArtURL: string;
  };
  isAccountConnected: boolean;
  allowIsEnabled: boolean;
  allowedChannels: AllowedChannel[];
  drops: TimeBasedDrop[];
  isPublicPreview?: boolean;
}

export interface GameEventDrop {
  id: string;
  name: string;
  imageUrl: string;
  lastAwardedAt: string | null;
  totalCount: number;
  gameName: string;
}

export interface ClaimedHistoryItem {
  id: string;
  dropId: string;
  dropName: string;
  campaignId: string;
  campaignName: string;
  gameName: string;
  benefitName: string;
  imageUrl: string;
  claimedAt: string;
  source: 'auto' | 'manual' | 'twitch';
}

export interface LiveChannel {
  id: string;
  login: string;
  displayName: string;
  title: string;
  viewersCount: number;
  gameId: string;
  gameName: string;
  dropsEnabled: boolean;
  verifiedCampaignIds?: string[];
}

export interface WatcherStatus {
  active: boolean;
  channelLogin: string | null;
  channelDisplayName: string | null;
  streamTitle: string | null;
  viewersCount: number;
  gameName: string | null;
  previewVisible: boolean;
  videoPlaying: boolean;
  videoQuality: string | null;
  startedAt: string | null;
}

export type MinerPhase =
  | 'idle'
  | 'syncing'
  | 'searching'
  | 'watching'
  | 'claiming'
  | 'waiting_for_campaign'
  | 'error';

export interface MinerState {
  running: boolean;
  phase: MinerPhase;
  statusText: string;
  currentCampaignId: string | null;
  currentDropId: string | null;
  watcher: WatcherStatus;
  lastSyncAt: string | null;
  nextSyncAt: string | null;
  stalledCycles: number;
}

export interface AppSettings {
  minimizeToTray: boolean;
  autoStartWithWindows: boolean;
  notifyOnClaim: boolean;
  syncIntervalSec: number;
  autoClaim: boolean;
  hideSubOnlyDrops: boolean;
  tarkovWatchlistAutoStart: boolean;
  preferredChannels: string[];
  blockedChannels: string[];
  enabledCampaignIds: string[];
  disabledCampaignIds: string[];
  campaignPriorityOrder: string[];
  enabledGameNames: string[];
}

export interface ActivityLogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'success' | 'warn' | 'error';
  message: string;
}

export interface AppSnapshot {
  user: TwitchUser | null;
  isLoggedIn: boolean;
  isSyncing: boolean;
  campaigns: DropCampaign[];
  gameEventDrops: GameEventDrop[];
  claimHistory: ClaimedHistoryItem[];
  miner: MinerState;
  settings: AppSettings;
  logs: ActivityLogEntry[];
  tarkovLiveChannels: LiveChannel[];
}

export interface ClaimResult {
  ok: boolean;
  alreadyClaimed?: boolean;
  status?: string;
  message: string;
}

export interface AutoDropsAPI {
  getSnapshot: () => Promise<AppSnapshot>;
  login: () => Promise<{ ok: boolean; message?: string }>;
  logout: () => Promise<{ ok: boolean }>;
  syncNow: () => Promise<{ ok: boolean; message?: string }>;
  startMining: () => Promise<{ ok: boolean; message?: string }>;
  stopMining: () => Promise<{ ok: boolean }>;
  togglePreview: (visible?: boolean) => Promise<{ ok: boolean; visible: boolean }>;
  claimDrop: (dropInstanceID: string) => Promise<ClaimResult>;
  updateSettings: (partial: Partial<AppSettings>) => Promise<AppSettings>;
  toggleCampaign: (campaignId: string, enabled: boolean) => Promise<AppSettings>;
  moveCampaignPriority: (
    campaignId: string,
    direction: 'up' | 'down',
    targetCampaignId?: string,
  ) => Promise<AppSettings>;
  ensureCampaignDetails: (campaignId: string) => Promise<{ ok: boolean; message?: string }>;
  prioritizeTarkovOnly: () => Promise<AppSettings>;
  openExternal: (url: string) => Promise<boolean>;
  clearLogs: () => Promise<void>;
  onStateUpdate: (callback: (snapshot: AppSnapshot) => void) => () => void;
}
