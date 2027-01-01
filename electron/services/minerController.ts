import { Notification } from 'electron';
import type {
  ActivityLogEntry,
  AppSettings,
  AppSnapshot,
  ClaimedHistoryItem,
  ClaimResult,
  DeviceAuthState,
  DropCampaign,
  GameEventDrop,
  LiveChannel,
  MinerState,
  TwitchUser,
  WatcherStatus,
} from '../../shared/types';
import {
  applyClaimedOverrides,
  getClaimableDrops,
  getWatchedGames,
  isTarkovGame,
  isWatchdogChannelValid,
  mergeCampaignSources,
  normalizeGameName,
  prunePriorityOrder,
  rankEligibleChannels,
  selectCampaignsNeedingDetails,
  selectNextTargetCampaign,
  sortCampaigns,
} from './dropLogic';
import {
  type PersistedAuth,
  sanitizeSettingsPartial,
  StorageService,
  type TokenCipher,
} from './storage';
import { createEmptyWatcherStatus, StreamWatcherService } from './streamWatcher';
import {
  DevicePollFatalError,
  type DropSessionInfo,
  TwitchAuthError,
  TwitchHeadlessClient,
} from './twitchHeadlessClient';

type StateListener = (snapshot: AppSnapshot) => void;

const WATCHDOG_INTERVAL_MS = 30_000;
const WAITING_RETRY_MS = 5 * 60_000;
const PUBLIC_PREVIEW_THROTTLE_MS = 5 * 60_000;
const CHANNEL_OFFLINE_COOLDOWN_MS = 10 * 60_000;
const CHANNEL_STALL_COOLDOWN_MS = 15 * 60_000;
const STALL_THRESHOLD_MS = 6 * 60_000;
const STALL_CYCLES_THRESHOLD = 5;
const TOKEN_REFRESH_MARGIN_SEC = 300;
const CLAIM_BACKOFF_BASE_MS = 60_000;
const CLAIM_BACKOFF_MAX_MS = 60 * 60_000;
const MAX_CLAIM_RETRIES = 5;
const PROBE_DURATION_MS = 180_000;
const PROBE_COOLDOWN_MS = 1_200_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createIdleDeviceAuth(): DeviceAuthState {
  return {
    status: 'idle',
    userCode: null,
    verificationUri: null,
    expiresAt: null,
    message: '',
  };
}

export class MinerController {
  private readonly storage: StorageService;
  private readonly client: TwitchHeadlessClient;
  private readonly watcher: StreamWatcherService;
  private readonly onStateUpdate: StateListener;
  private readonly onTrayUpdate: (tooltip: string, isMining: boolean) => void;

  private settings: AppSettings;
  private claimHistory: ClaimedHistoryItem[];
  private accessToken: string | null = null;
  private refreshToken: string | null = null;
  private tokenExpiresAt: number | null = null; // epoch seconds
  private user: TwitchUser | null = null;
  private deviceAuth: DeviceAuthState = createIdleDeviceAuth();
  private devicePollToken = 0;

  private isSyncing = false;
  private activeSyncPromise: Promise<{ ok: boolean; message?: string }> | null = null;
  private campaigns: DropCampaign[] = [];
  private dashboardCampaignsRaw: any[] = [];
  private inventoryInProgressRaw: any[] = [];
  private detailCampaignsRaw = new Map<string, any>();
  private publicTarkovCampaignsRaw: any[] = [];
  private claimedDropIds = new Set<string>();
  private claimedInstanceIds = new Set<string>();
  private observedDropMinutes = new Map<string, number>();
  private tarkovLiveChannels: LiveChannel[] = [];
  private gameEventDrops: GameEventDrop[] = [];
  private logs: ActivityLogEntry[] = [];
  private failedCooldowns = new Map<string, number>();
  private probeCooldowns = new Map<string, number>();
  private probeGame: string | null = null;
  private probeStartedAt = 0;
  private claimBackoff = new Map<
    string,
    { attempts: number; retryAfter: number; permanent?: boolean }
  >();

  private miner: MinerState = {
    running: false,
    phase: 'idle',
    statusText: '대기 중 — 자동 드롭스 시작 버튼을 눌러 주세요.',
    currentCampaignId: null,
    currentDropId: null,
    watcher: createEmptyWatcherStatus(),
    lastSyncAt: null,
    nextSyncAt: null,
    stalledCycles: 0,
  };

  private syncTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private waitingTimer: NodeJS.Timeout | null = null;
  private syncCycleCount = 0;
  private lastPublicPreviewAt = 0;
  private lastDropProgressKey: string | null = null;
  private lastDropMinutes = -1;
  private lastDropProgressAt = 0;
  private runToken = 0;
  private decisionLock: Promise<unknown> = Promise.resolve();
  private refreshLock: Promise<unknown> = Promise.resolve();
  private emitTimer: NodeJS.Timeout | null = null;
  private isDestroyed = false;

  constructor(
    userDataPath: string,
    onStateUpdate: StateListener,
    onTrayUpdate: (tooltip: string, isMining: boolean) => void,
    tokenCipher?: TokenCipher,
  ) {
    this.storage = new StorageService(userDataPath, tokenCipher);
    this.settings = this.storage.loadSettings();
    this.claimHistory = this.storage.loadHistory();
    const persistedAuth = this.storage.loadAuth();
    this.accessToken = persistedAuth.accessToken;
    this.refreshToken = persistedAuth.refreshToken;
    this.tokenExpiresAt = persistedAuth.tokenExpiresAt;
    this.user = persistedAuth.user;

    for (const h of this.claimHistory) {
      if (h.dropId) {
        this.claimedDropIds.add(h.campaignId ? `${h.campaignId}:${h.dropId}` : h.dropId);
      }
    }

    this.onStateUpdate = onStateUpdate;
    this.onTrayUpdate = onTrayUpdate;

    this.client = new TwitchHeadlessClient();
    this.watcher = new StreamWatcherService(this.client, {
      getToken: () => this.accessToken,
      getUserId: () => this.user?.id ?? null,
      ensureFreshToken: (force, failedToken) =>
        this.refreshTokenIfNeeded(force, failedToken ?? null),
      onStatusChange: (wStatus: WatcherStatus) => {
        this.miner.watcher = wStatus;
        this.scheduleEmit();
      },
      onSessionProgress: (session, channel) => {
        this.handleSessionProgress(session, channel);
      },
      onLog: (level, msg) => this.addLog(level, msg),
    });
  }

  getSettings(): AppSettings {
    return { ...this.settings };
  }

  getSnapshot(): AppSnapshot {
    return {
      user: this.user ? { ...this.user } : null,
      isLoggedIn: Boolean(this.accessToken),
      isSyncing: this.isSyncing,
      deviceAuth: { ...this.deviceAuth },
      campaigns: this.campaigns,
      gameEventDrops: this.gameEventDrops,
      claimHistory: this.claimHistory,
      miner: {
        ...this.miner,
        watcher: { ...this.miner.watcher },
      },
      settings: { ...this.settings },
      logs: this.logs,
      tarkovLiveChannels: this.tarkovLiveChannels,
    };
  }

  private persistAuth(): void {
    const auth: PersistedAuth = {
      accessToken: this.accessToken,
      refreshToken: this.refreshToken,
      tokenExpiresAt: this.tokenExpiresAt,
      user: this.user,
    };
    this.storage.saveAuth(auth);
  }

  private rebuildCampaigns(): void {
    const merged = mergeCampaignSources(
      this.dashboardCampaignsRaw,
      this.inventoryInProgressRaw,
      Array.from(this.detailCampaignsRaw.values()),
      this.publicTarkovCampaignsRaw,
      this.settings.campaignPriorityOrder,
    );
    this.campaigns = applyClaimedOverrides(
      merged,
      this.claimedDropIds,
      this.claimedInstanceIds,
    );
    for (const c of this.campaigns) {
      for (const d of c.drops) {
        const obs = this.observedDropMinutes.get(d.id) ?? 0;
        if (obs > d.currentMinutesWatched) {
          d.currentMinutesWatched = obs;
          d.isClaimable =
            Boolean(d.dropInstanceID) &&
            !d.isClaimed &&
            d.isWatchable &&
            obs >= d.requiredMinutesWatched;
        }
      }
    }
  }

  private isRunActive(token: number): boolean {
    return !this.isDestroyed && this.miner.running && token === this.runToken;
  }

  private pruneFailedCooldowns(nowMs = Date.now()): void {
    for (const [login, expiresAt] of this.failedCooldowns.entries()) {
      if (expiresAt <= nowMs) {
        this.failedCooldowns.delete(login);
      }
    }
  }

  private scheduleEmit(): void {
    if (this.emitTimer || this.isDestroyed) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      if (this.isDestroyed) return;
      this.onStateUpdate(this.getSnapshot());
      this.updateTrayStatus();
    }, 60);
  }

  private updateTrayStatus(): void {
    if (!this.miner.running) {
      this.onTrayUpdate('AutoDrops — 대기 중', false);
      return;
    }
    const ch = this.miner.watcher.channelDisplayName;
    if (ch && this.miner.phase === 'watching') {
      const progressText = this.getActiveProgressSummary();
      this.onTrayUpdate(
        `AutoDrops — ${ch} 무영상 적립 중${progressText ? ` (${progressText})` : ''}`,
        true,
      );
      return;
    }
    this.onTrayUpdate(`AutoDrops — ${this.miner.statusText}`, true);
  }

  private getActiveProgressSummary(): string {
    const camp = this.campaigns.find((c) => c.id === this.miner.currentCampaignId);
    const drop = camp?.drops.find((d) => d.id === this.miner.currentDropId);
    if (!drop || drop.requiredMinutesWatched <= 0) return '';
    return `${drop.currentMinutesWatched}/${drop.requiredMinutesWatched}분`;
  }

  addLog(level: ActivityLogEntry['level'], message: string): void {
    const entry: ActivityLogEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      level,
      message,
    };
    this.logs = [entry, ...this.logs].slice(0, 200);
    this.scheduleEmit();
  }

  clearLogs(): void {
    this.logs = [];
    this.scheduleEmit();
  }

  async initialize(): Promise<void> {
    this.addLog(
      'info',
      'AutoDrops 초경량 무영상(Streamless) 엔진이 시작되었습니다. (타르코프 기본 우선 지원)',
    );
    await this.refreshPublicTarkovPreview();

    if (!this.accessToken) {
      this.addLog(
        'info',
        'Twitch TV 기기 로그인을 완료하면 진행도 추적·자동 적립·자동 수령이 활성화됩니다.',
      );
      return;
    }

    try {
      const valid = await this.ensureValidToken();
      if (valid) {
        this.addLog(
          'success',
          `저장된 Twitch 세션을 확인했습니다 (${this.user?.displayName ?? '연결됨'}).`,
        );
        await this.syncNow(false, true);
      } else {
        this.addLog(
          'warn',
          '저장된 Twitch 토큰이 만료되었습니다. 다시 기기 로그인을 진행해 주세요.',
        );
      }
    } catch (err) {
      this.addLog('warn', `초기 세션 확인 오류: ${String(err)}`);
    }
  }

  private async ensureValidToken(): Promise<boolean> {
    if (!this.accessToken) return false;
    const token = this.accessToken;
    const info = await this.client.validateToken(token);
    if (info) {
      let changed = false;
      const expIn = Number(info.expires_in ?? 0);
      if (expIn > 0) {
        this.tokenExpiresAt = Date.now() / 1000 + expIn;
        changed = true;
      }
      if (!this.user && info.user_id && info.login) {
        this.user = {
          id: String(info.user_id),
          login: String(info.login),
          displayName: String(info.login),
          avatarUrl: '',
        };
        changed = true;
      }
      if (changed) this.persistAuth();
      if (expIn > 0 && expIn <= TOKEN_REFRESH_MARGIN_SEC && this.refreshToken) {
        return this.refreshTokenIfNeeded(true, token);
      }
      return true;
    }
    return this.refreshTokenIfNeeded(true, token);
  }

  private refreshTokenIfNeeded(
    force = false,
    failedToken: string | null = null,
  ): Promise<boolean> {
    const next = this.refreshLock.then(async () => {
      if (!this.accessToken) return false;
      if (force && failedToken && this.accessToken !== failedToken) {
        return true;
      }
      if (!force) {
        if (
          this.tokenExpiresAt === null ||
          Date.now() / 1000 < this.tokenExpiresAt - TOKEN_REFRESH_MARGIN_SEC
        ) {
          return true;
        }
      }
      if (!this.refreshToken) return false;
      try {
        const refreshed = await this.client.refreshOAuthToken(this.refreshToken);
        if (refreshed?.access_token) {
          this.accessToken = String(refreshed.access_token);
          if (refreshed.refresh_token) {
            this.refreshToken = String(refreshed.refresh_token);
          }
          const expIn = Number(refreshed.expires_in ?? 0);
          this.tokenExpiresAt = expIn > 0 ? Date.now() / 1000 + Math.max(60, expIn) : null;
          this.persistAuth();
          this.addLog('info', 'Twitch OAuth 토큰을 자동 갱신했습니다.');
          return true;
        }
        this.addLog('warn', 'Twitch OAuth 토큰 갱신이 거부되었습니다. 다시 로그인해 주세요.');
        return false;
      } catch (err) {
        this.addLog('warn', `OAuth 토큰 갱신 일시 오류 (다음 주기 재시도): ${String(err)}`);
        return false;
      }
    });
    this.refreshLock = next.catch(() => undefined);
    return next;
  }

  async refreshPublicTarkovPreview(): Promise<{ campaignsCount: number; streamsCount: number }> {
    try {
      const watched = getWatchedGames(this.settings);
      const scanGames = [...watched];
      if (!scanGames.some((g) => isTarkovGame(g))) {
        scanGames.unshift('Escape from Tarkov');
      }
      const mergedRaw: any[] = [];
      const seenIds = new Set<string>();
      let tarkovStreams: LiveChannel[] = [];
      let totalStreams = 0;
      let anyOk = false;
      let lastErr: unknown = null;

      for (const g of scanGames) {
        try {
          const limit = isTarkovGame(g) ? 20 : 10;
          const preview = isTarkovGame(g)
            ? await this.client.fetchPublicTarkovPreview(this.accessToken)
            : await this.client.fetchGamePreview(g, this.accessToken, limit);
          anyOk = true;
          totalStreams += preview.streams.length;
          if (isTarkovGame(g)) {
            tarkovStreams = preview.streams;
          }
          const gNorm = normalizeGameName(g);
          for (const c of preview.rawCampaigns) {
            if (!c || typeof c !== 'object' || !c.id) continue;
            const gObj = c.game;
            if (!gObj || typeof gObj !== 'object') continue;
            const cGnorm = normalizeGameName(gObj.name ?? gObj.displayName);
            if (!cGnorm || cGnorm !== gNorm) continue;
            const cid = String(c.id);
            if (!seenIds.has(cid)) {
              seenIds.add(cid);
              mergedRaw.push(c);
            }
          }
        } catch (err) {
          lastErr = err;
        }
      }

      if (!anyOk) {
        throw lastErr ?? new Error('관심 게임 공개 조회 실패');
      }

      this.lastPublicPreviewAt = Date.now();
      this.tarkovLiveChannels = tarkovStreams;
      this.publicTarkovCampaignsRaw = mergedRaw;
      this.rebuildCampaigns();

      if (mergedRaw.length > 0 || totalStreams > 0) {
        this.addLog(
          'info',
          `실시간 관심 게임 공개 조회 (${scanGames.join(', ')}): 캠페인 ${mergedRaw.length}개 / Drops 방송 ${totalStreams}개`,
        );
      }
      this.scheduleEmit();
      return {
        campaignsCount: mergedRaw.length,
        streamsCount: totalStreams,
      };
    } catch (err) {
      this.addLog('warn', `관심 게임 공개 드롭스 조회 실패: ${String(err)}`);
      return { campaignsCount: 0, streamsCount: 0 };
    }
  }

  async startDeviceAuth(): Promise<DeviceAuthState> {
    try {
      const info = await this.client.startDeviceAuth();
      const pollId = ++this.devicePollToken;
      this.deviceAuth = {
        status: 'pending',
        userCode: info.userCode,
        verificationUri: info.verificationUri,
        expiresAt: Math.floor(info.expiresAtMs / 1000),
        message: 'twitch.tv/activate 에서 위 코드를 입력하고 승인해 주세요.',
      };
      this.addLog('info', `Twitch 기기 로그인 코드 발급: ${info.userCode}`);
      this.scheduleEmit();
      void this.pollDeviceAuthLoop(info.deviceCode, info.intervalSec, info.expiresAtMs, pollId);
      return { ...this.deviceAuth };
    } catch (err) {
      this.deviceAuth = {
        status: 'error',
        userCode: null,
        verificationUri: null,
        expiresAt: null,
        message: String(err instanceof Error ? err.message : err),
      };
      this.addLog('error', `Twitch 기기 로그인 시작 실패: ${this.deviceAuth.message}`);
      this.scheduleEmit();
      return { ...this.deviceAuth };
    }
  }

  cancelDeviceAuth(): { ok: boolean } {
    this.devicePollToken += 1;
    this.deviceAuth = createIdleDeviceAuth();
    this.scheduleEmit();
    return { ok: true };
  }

  private async pollDeviceAuthLoop(
    deviceCode: string,
    intervalSec: number,
    expiresAtMs: number,
    pollId: number,
  ): Promise<void> {
    let waitSec = intervalSec;
    let transientErrors = 0;
    const pendingMessage = 'twitch.tv/activate 에서 위 코드를 입력하고 승인해 주세요.';
    while (!this.isDestroyed && pollId === this.devicePollToken) {
      if (Date.now() >= expiresAtMs) {
        if (pollId === this.devicePollToken) {
          this.deviceAuth = {
            ...this.deviceAuth,
            status: 'expired',
            message: '코드 유효 시간이 만료되었습니다. 다시 시도해 주세요.',
          };
          this.addLog('warn', 'Twitch 기기 로그인 코드가 만료되었습니다.');
          this.scheduleEmit();
        }
        return;
      }

      await sleep(waitSec * 1000);
      if (this.isDestroyed || pollId !== this.devicePollToken) return;

      try {
        const res = await this.client.pollDeviceAuth(deviceCode);
        if (this.isDestroyed || pollId !== this.devicePollToken) return;

        if (res === 'pending') {
          waitSec = intervalSec;
          if (transientErrors > 0) {
            transientErrors = 0;
            this.deviceAuth = { ...this.deviceAuth, message: pendingMessage };
            this.scheduleEmit();
          }
          continue;
        }
        if (res === 'slow_down') {
          waitSec = Math.min(20, waitSec + 2);
          continue;
        }
        if (res === 'expired') {
          this.deviceAuth = {
            ...this.deviceAuth,
            status: 'expired',
            message: '코드가 만료되었습니다. 다시 시도해 주세요.',
          };
          this.scheduleEmit();
          return;
        }
        if (res.access_token) {
          await this.completeLogin(
            String(res.access_token),
            res.refresh_token ? String(res.refresh_token) : null,
            undefined,
            res.expires_in,
          );
          return;
        }
      } catch (err) {
        if (pollId !== this.devicePollToken) return;
        if (err instanceof DevicePollFatalError) {
          this.deviceAuth = {
            ...this.deviceAuth,
            status: 'error',
            message: err.message,
          };
          this.addLog('error', `기기 로그인 실패: ${this.deviceAuth.message}`);
          this.scheduleEmit();
          return;
        }
        transientErrors += 1;
        waitSec = Math.min(15, waitSec + 2);
        if (transientErrors === 1 || transientErrors % 5 === 0) {
          this.addLog(
            'warn',
            `기기 로그인 확인 일시 네트워크 오류 — 자동 재시도 중: ${String(err instanceof Error ? err.message : err)}`,
          );
        }
        this.deviceAuth = {
          ...this.deviceAuth,
          message: '네트워크 일시 중단 — 자동 재시도 중입니다.',
        };
        this.scheduleEmit();
      }
    }
  }

  async loginWithToken(rawToken: string): Promise<{ ok: boolean; message?: string }> {
    let clean = rawToken.trim();
    if (clean.toLowerCase().startsWith('oauth ')) {
      clean = clean.slice(6).trim();
    }
    if (!clean) {
      return { ok: false, message: '토큰이 비어 있습니다.' };
    }
    try {
      const info = await this.client.validateToken(clean);
      if (!info) {
        return { ok: false, message: '유효하지 않은 Twitch OAuth 토큰입니다.' };
      }
      this.devicePollToken += 1;
      await this.completeLogin(clean, null, info, info.expires_in);
      return { ok: true };
    } catch (err) {
      return { ok: false, message: `토큰 검증 오류: ${String(err)}` };
    }
  }

  private async completeLogin(
    accessToken: string,
    refreshToken: string | null,
    validatedInfo?: { user_id?: string; login?: string; expires_in?: number },
    expiresIn?: number,
  ): Promise<void> {
    let info = validatedInfo;
    if (!info) {
      try {
        info = (await this.client.validateToken(accessToken)) ?? undefined;
      } catch {
        info = undefined;
      }
    }

    const user: TwitchUser | null =
      info?.user_id && info?.login
        ? {
            id: String(info.user_id),
            login: String(info.login),
            displayName: String(info.login),
            avatarUrl: '',
          }
        : null;
    const expSec = Number(expiresIn ?? info?.expires_in ?? 0);

    this.accessToken = accessToken;
    this.refreshToken = refreshToken;
    this.tokenExpiresAt = expSec > 0 ? Date.now() / 1000 + expSec : null;
    this.user = user;
    this.deviceAuth = {
      status: 'success',
      userCode: null,
      verificationUri: null,
      expiresAt: null,
      message: '로그인 완료!',
    };
    this.persistAuth();
    this.addLog('success', `Twitch 계정 로그인 완료: ${user?.login ?? 'connected'}`);
    this.scheduleEmit();
    await this.syncNow(false, true);
  }

  async logout(): Promise<{ ok: boolean }> {
    await this.stopMining();
    this.cancelDeviceAuth();
    this.accessToken = null;
    this.refreshToken = null;
    this.tokenExpiresAt = null;
    this.user = null;
    this.dashboardCampaignsRaw = [];
    this.inventoryInProgressRaw = [];
    this.detailCampaignsRaw.clear();
    this.gameEventDrops = [];
    this.observedDropMinutes.clear();
    this.claimBackoff.clear();
    this.failedCooldowns.clear();
    this.probeCooldowns.clear();
    this.probeGame = null;
    this.probeStartedAt = 0;
    this.persistAuth();
    this.rebuildCampaigns();
    this.addLog('info', 'Twitch 계정에서 로그아웃되었습니다.');
    this.scheduleEmit();
    return { ok: true };
  }

  async syncNow(
    quick = false,
    claimAfter = false,
    waitForExisting = false,
  ): Promise<{ ok: boolean; message?: string }> {
    if (this.activeSyncPromise) {
      if (waitForExisting) {
        return this.activeSyncPromise;
      }
      return { ok: true, message: '이미 동기화 중입니다.' };
    }
    const run = this.executeSyncNow(quick, claimAfter).finally(() => {
      this.activeSyncPromise = null;
    });
    this.activeSyncPromise = run;
    return run;
  }

  private async executeSyncNow(
    quick = false,
    claimAfter = false,
  ): Promise<{ ok: boolean; message?: string }> {
    this.isSyncing = true;
    this.scheduleEmit();

    try {
      const shouldRefreshPublic =
        !this.accessToken ||
        !quick ||
        Date.now() - this.lastPublicPreviewAt >= PUBLIC_PREVIEW_THROTTLE_MS;
      if (shouldRefreshPublic) {
        await this.refreshPublicTarkovPreview();
      }

      if (!this.accessToken) {
        return { ok: false, message: '로그인이 필요합니다.' };
      }

      await this.refreshTokenIfNeeded(false);
      let token = this.accessToken;
      if (!token) {
        return { ok: false, message: '로그인이 필요합니다.' };
      }

      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          if (quick) {
            const inv = await this.client.fetchInventoryOnly(token);
            if (!this.accessToken) return { ok: false, message: '로그아웃되었습니다.' };
            this.user = inv.user;
            this.inventoryInProgressRaw = inv.inventoryInProgress;
            if (inv.gameEventDrops.length > 0) {
              this.gameEventDrops = inv.gameEventDrops;
            }
            this.rebuildCampaigns();
          } else {
            const full = await this.client.fetchAccountFull(token);
            if (!this.accessToken) return { ok: false, message: '로그아웃되었습니다.' };
            this.user = full.user;
            this.dashboardCampaignsRaw = full.dashboard;
            this.inventoryInProgressRaw = full.inventoryInProgress;
            this.gameEventDrops = full.gameEventDrops;

            // Prune stale detail cache entries
            const activeIds = new Set<string>();
            for (const c of this.dashboardCampaignsRaw) if (c?.id) activeIds.add(String(c.id));
            for (const c of this.inventoryInProgressRaw) if (c?.id) activeIds.add(String(c.id));
            for (const c of this.publicTarkovCampaignsRaw) if (c?.id) activeIds.add(String(c.id));
            for (const id of Array.from(this.detailCampaignsRaw.keys())) {
              if (!activeIds.has(id)) this.detailCampaignsRaw.delete(id);
            }

            this.rebuildCampaigns();
            const needDetails = selectCampaignsNeedingDetails(
              this.campaigns,
              new Set(this.detailCampaignsRaw.keys()),
              this.settings,
              18,
            );
            const settled = await Promise.allSettled(
              needDetails.map((c) =>
                this.client.fetchCampaignDetail(token!, full.user.login, c.id),
              ),
            );
            for (const s of settled) {
              if (s.status === 'rejected' && s.reason instanceof TwitchAuthError) {
                throw s.reason;
              }
              if (s.status === 'fulfilled' && s.value?.id) {
                this.detailCampaignsRaw.set(String(s.value.id), s.value);
              }
            }
            this.rebuildCampaigns();
            const tarkovCount = this.campaigns.filter((c) => isTarkovGame(c.game.name)).length;
            this.addLog(
              'info',
              `동기화 완료: 전체 ${this.campaigns.length}개 캠페인 (타르코프 ${tarkovCount}개)`,
            );
          }

          this.miner.lastSyncAt = new Date().toISOString();
          this.miner.nextSyncAt = this.miner.running
            ? new Date(
                Date.now() +
                  (this.miner.phase === 'waiting_for_campaign'
                    ? WAITING_RETRY_MS
                    : this.settings.syncIntervalSec * 1000),
              ).toISOString()
            : null;
          this.persistAuth();
          if (claimAfter) {
            await this.claimReadyDropsIfEnabled(null);
          }
          return { ok: true };
        } catch (err) {
          if (
            err instanceof TwitchAuthError &&
            attempt === 0 &&
            (await this.refreshTokenIfNeeded(true, token))
          ) {
            token = this.accessToken ?? '';
            if (token) continue;
          }
          throw err;
        }
      }
      return { ok: false, message: '토큰 갱신 실패' };
    } catch (err) {
      this.addLog('error', `동기화 실패: ${String(err)}`);
      return { ok: false, message: String(err) };
    } finally {
      this.isSyncing = false;
      this.scheduleEmit();
    }
  }

  async ensureCampaignDetails(
    campaignId: string,
  ): Promise<{ ok: boolean; message?: string }> {
    if (!this.accessToken || !this.user) {
      return { ok: false, message: '로그인이 필요합니다.' };
    }
    try {
      await this.refreshTokenIfNeeded(false);
      let token = this.accessToken;
      if (!token) return { ok: false, message: '로그인이 필요합니다.' };

      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const detail = await this.client.fetchCampaignDetail(
            token,
            this.user.login,
            campaignId,
          );
          if (!detail) {
            return { ok: false, message: '캠페인 상세 정보를 불러오지 못했습니다.' };
          }
          this.detailCampaignsRaw.set(String(detail.id), detail);
          this.rebuildCampaigns();
          this.scheduleEmit();
          return { ok: true };
        } catch (err) {
          if (
            err instanceof TwitchAuthError &&
            attempt === 0 &&
            (await this.refreshTokenIfNeeded(true, token))
          ) {
            token = this.accessToken ?? '';
            if (token) continue;
          }
          throw err;
        }
      }
      return { ok: false, message: '토큰 갱신 실패' };
    } catch (err) {
      return { ok: false, message: String(err) };
    }
  }

  async startMining(): Promise<{ ok: boolean; message?: string }> {
    const token = ++this.runToken;
    if (!this.accessToken) {
      this.addLog('warn', '먼저 Twitch 기기 로그인을 완료해 주세요.');
      this.scheduleEmit();
      return { ok: false, message: '먼저 Twitch 기기 로그인을 완료해 주세요.' };
    }

    this.clearTimers();
    this.miner.running = true;
    this.miner.phase = 'syncing';
    this.miner.statusText = '드롭스 캠페인과 인벤토리를 확인하는 중...';
    this.miner.stalledCycles = 0;
    this.syncCycleCount = 0;
    this.lastDropProgressKey = null;
    this.lastDropMinutes = -1;
    this.lastDropProgressAt = Date.now();
    this.scheduleEmit();

    this.addLog('info', '초경량 무영상(Streamless) 자동 드롭스 파밍을 시작합니다.');

    try {
      await this.syncNow(false, false, true);
      if (!this.isRunActive(token)) return { ok: true };

      await this.claimReadyDropsIfEnabled(token);
      if (!this.isRunActive(token)) return { ok: true };

      await this.runMiningDecision(false, token);
      return { ok: true };
    } catch (err) {
      this.addLog('error', `파밍 시작 중 오류: ${String(err)}`);
      return { ok: false, message: String(err) };
    } finally {
      if (this.isRunActive(token)) {
        this.scheduleTimers();
      }
    }
  }

  async stopMining(): Promise<{ ok: boolean }> {
    this.runToken += 1;
    this.clearTimers();
    this.miner.running = false;
    this.miner.phase = 'idle';
    this.miner.statusText = '중지됨 — 언제든 다시 시작할 수 있습니다.';
    this.miner.currentCampaignId = null;
    this.miner.currentDropId = null;
    this.miner.nextSyncAt = null;
    this.miner.stalledCycles = 0;
    this.probeGame = null;
    this.probeStartedAt = 0;
    this.watcher.stop();
    this.addLog('info', '자동 드롭스 파밍을 중지했습니다.');
    this.scheduleEmit();
    return { ok: true };
  }

  private handleSessionProgress(session: DropSessionInfo, channel: LiveChannel): void {
    const prevObs = this.observedDropMinutes.get(session.dropID) ?? 0;
    if (session.currentMinutesWatched > prevObs) {
      this.observedDropMinutes.set(session.dropID, session.currentMinutesWatched);
    }
    let triggerSync = false;
    let loggedMsg: string | null = null;
    let matchedAny = false;
    const activeDropId = this.miner.currentDropId;
    for (const c of this.campaigns) {
      if (c.status !== 'ACTIVE') continue;
      for (const d of c.drops) {
        if (d.id !== session.dropID) continue;
        matchedAny = true;
        const prevM = d.currentMinutesWatched;
        if (session.currentMinutesWatched > prevM) {
          d.currentMinutesWatched = session.currentMinutesWatched;
          const reqM = d.requiredMinutesWatched;
          d.isClaimable =
            Boolean(d.dropInstanceID) &&
            !d.isClaimed &&
            d.isWatchable &&
            session.currentMinutesWatched >= reqM;
          this.miner.stalledCycles = 0;
          this.lastDropMinutes = session.currentMinutesWatched;
          this.lastDropProgressKey = `${c.id}:${d.id}`;
          this.lastDropProgressAt = Date.now();
          if (d.id === activeDropId) {
            this.miner.statusText = `${channel.displayName} 적립 중 · ${d.name} (${session.currentMinutesWatched}/${reqM}분)`;
          }
          if (prevM < reqM || d.id === activeDropId) {
            loggedMsg = `실시간 진행도 상승: ${d.name} (${session.currentMinutesWatched}/${reqM}분)`;
          }
          if (reqM > 0 && prevM < reqM && reqM <= session.currentMinutesWatched) {
            triggerSync = true;
          }
        }
        break;
      }
    }

    if (!matchedAny) {
      triggerSync = true;
      loggedMsg = '신규 드롭스 세션 감지 — 인벤토리 즉시 동기화';
    }

    if (loggedMsg) {
      this.addLog('success', loggedMsg);
      this.scheduleEmit();
    }
    if (triggerSync && this.miner.running) {
      const token = this.runToken;
      void this.syncNow(true, true).then(() => {
        if (this.isRunActive(token)) {
          return this.runMiningDecision(true, token);
        }
        return undefined;
      });
    }
  }

  private clearTimers(): void {
    this.clearRecurringTimers();
    this.clearWaitingTimer();
  }

  private clearRecurringTimers(): void {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private clearWaitingTimer(): void {
    if (this.waitingTimer) {
      clearTimeout(this.waitingTimer);
      this.waitingTimer = null;
    }
  }

  private scheduleTimers(): void {
    this.clearRecurringTimers();
    const intervalMs = Math.max(30, this.settings.syncIntervalSec) * 1000;
    this.miner.nextSyncAt = new Date(Date.now() + intervalMs).toISOString();

    this.syncTimer = setInterval(() => {
      void this.onSyncTick();
    }, intervalMs);

    this.watchdogTimer = setInterval(() => {
      void this.onWatchdogTick();
    }, WATCHDOG_INTERVAL_MS);

    this.scheduleEmit();
  }

  private armWaitingTimer(token: number): void {
    if (this.waitingTimer || !this.isRunActive(token)) return;
    this.waitingTimer = setTimeout(() => {
      this.waitingTimer = null;
      if (this.isRunActive(token)) {
        void this.syncNow(false, true).then(() => {
          if (this.isRunActive(token)) {
            return this.runMiningDecision(false, token);
          }
          return undefined;
        });
      }
    }, WAITING_RETRY_MS);
  }

  private async onSyncTick(): Promise<void> {
    const token = this.runToken;
    if (!this.isRunActive(token) || this.isSyncing) return;

    this.pruneFailedCooldowns();
    this.syncCycleCount += 1;
    const isFullSync =
      this.miner.phase === 'waiting_for_campaign' ||
      (this.miner.phase !== 'probing' && this.syncCycleCount % 5 === 0);
    const syncRes = await this.syncNow(!isFullSync, false);
    if (!this.isRunActive(token)) return;

    await this.claimReadyDropsIfEnabled(token);
    if (!this.isRunActive(token)) return;

    if (
      syncRes.ok &&
      this.miner.phase === 'watching' &&
      this.miner.currentCampaignId &&
      this.miner.currentDropId
    ) {
      const camp = this.campaigns.find((c) => c.id === this.miner.currentCampaignId);
      const drop = camp?.drops.find((d) => d.id === this.miner.currentDropId);
      if (drop) {
        const key = `${camp!.id}:${drop.id}`;
        const now = Date.now();
        if (this.lastDropProgressKey === key) {
          if (drop.currentMinutesWatched > this.lastDropMinutes) {
            this.lastDropMinutes = drop.currentMinutesWatched;
            this.lastDropProgressAt = now;
            this.miner.stalledCycles = 0;
          } else {
            this.miner.stalledCycles += 1;
            const stalledMs = now - this.lastDropProgressAt;
            if (
              this.miner.stalledCycles >= STALL_CYCLES_THRESHOLD &&
              stalledMs >= STALL_THRESHOLD_MS
            ) {
              const badLogin = this.miner.watcher.channelLogin;
              if (badLogin) {
                this.failedCooldowns.set(badLogin, now + CHANNEL_STALL_COOLDOWN_MS);
                this.addLog(
                  'warn',
                  `${badLogin} 채널에서 ${Math.round(stalledMs / 60_000)}분간 진행도가 오르지 않아 15분 쿨다운 후 다른 채널로 전환합니다.`,
                );
              }
              this.miner.stalledCycles = 0;
              this.lastDropProgressAt = now;
              await this.runMiningDecision(false, token);
              return;
            }
          }
        } else {
          this.lastDropProgressKey = key;
          this.lastDropMinutes = drop.currentMinutesWatched;
          this.lastDropProgressAt = now;
          this.miner.stalledCycles = 0;
        }
      }
    }

    await this.runMiningDecision(true, token);
  }

  private async onWatchdogTick(): Promise<void> {
    const token = this.runToken;
    if (
      !this.isRunActive(token) ||
      (this.miner.phase !== 'watching' && this.miner.phase !== 'probing')
    ) {
      return;
    }
    const active = this.watcher.getActiveChannel();
    if (!active) return;

    this.pruneFailedCooldowns();
    try {
      if (this.miner.phase === 'probing') {
        if (!this.probeGame || Date.now() - this.probeStartedAt >= PROBE_DURATION_MS) {
          await this.runMiningDecision(false, token);
          return;
        }
        const liveCheck = await this.client.fetchChannelLiveAndCampaigns(
          active.login,
          this.accessToken,
        );
        if (!this.isRunActive(token)) return;
        const blocked = new Set(
          this.settings.blockedChannels.map((c) => c.trim().toLowerCase()).filter(Boolean),
        );
        const live = liveCheck.channel;
        const validProbe =
          live !== null &&
          !blocked.has(live.login.toLowerCase()) &&
          normalizeGameName(live.gameName) === normalizeGameName(this.probeGame);
        if (!validProbe) {
          this.failedCooldowns.set(active.login, Date.now() + CHANNEL_OFFLINE_COOLDOWN_MS);
          await this.runMiningDecision(false, token);
          return;
        }
        if (active.fromDropsDirectory) {
          live.fromDropsDirectory = true;
        }
        this.watcher.updateChannelMetadata(live);
        return;
      }

      const liveCheck = await this.client.fetchChannelLiveAndCampaigns(
        active.login,
        this.accessToken,
      );
      if (!this.isRunActive(token)) return;

      const camp = this.campaigns.find((c) => c.id === this.miner.currentCampaignId);
      const live = liveCheck.channel;
      if (live && active.fromDropsDirectory) {
        live.fromDropsDirectory = true;
      }

      if (!isWatchdogChannelValid(live, camp, this.settings)) {
        this.failedCooldowns.set(active.login, Date.now() + CHANNEL_OFFLINE_COOLDOWN_MS);
        this.addLog(
          'warn',
          `${active.login} 방송이 종료되었거나 게임/드롭스 상태가 변경되어 새 채널을 찾습니다.`,
        );
        await this.runMiningDecision(false, token);
        return;
      }

      if (live) {
        this.watcher.updateChannelMetadata(live);
      }
    } catch {
      // Transient network hiccup; retry on next watchdog tick
    }
  }

  private async claimWithRefresh(dropInstanceID: string): Promise<ClaimResult> {
    await this.refreshTokenIfNeeded(false);
    let token = this.accessToken;
    if (!token) {
      return { ok: false, message: '로그인이 필요합니다.' };
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await this.client.claimDrop(token, dropInstanceID);
      } catch (err) {
        if (
          err instanceof TwitchAuthError &&
          attempt === 0 &&
          (await this.refreshTokenIfNeeded(true, token))
        ) {
          token = this.accessToken ?? '';
          if (token) continue;
        }
        throw err;
      }
    }
    return { ok: false, message: '토큰 갱신 실패' };
  }

  private async claimReadyDropsIfEnabled(token: number | null): Promise<void> {
    if (!this.settings.autoClaim || !this.accessToken) return;
    if (token !== null && !this.isRunActive(token)) return;

    const now = Date.now();
    const claimable = getClaimableDrops(this.campaigns).filter(({ drop }) => {
      if (!drop.dropInstanceID) return false;
      const backoff = this.claimBackoff.get(drop.dropInstanceID);
      if (!backoff) return true;
      if (backoff.permanent || backoff.attempts >= MAX_CLAIM_RETRIES) return false;
      return backoff.retryAfter <= now;
    });
    if (claimable.length === 0) return;

    const prevPhase = this.miner.phase;
    if (token !== null) {
      this.miner.phase = 'claiming';
      this.miner.statusText = `수령 가능한 드롭스 ${claimable.length}개 자동 수령 중...`;
      this.scheduleEmit();
    }

    for (const { campaign, drop } of claimable) {
      if (token !== null && !this.isRunActive(token)) return;
      const instId = drop.dropInstanceID;
      if (!instId) continue;

      this.addLog('info', `[자동 수령] ${campaign.game.displayName} — ${drop.name}`);
      try {
        const res = await this.claimWithRefresh(instId);
        if (res.ok) {
          this.claimBackoff.delete(instId);
          drop.isClaimed = true;
          drop.isClaimable = false;
          this.recordClaimedDrop(campaign, drop.id, drop.name, 'auto');
          this.addLog('success', `수령 완료: ${campaign.game.displayName} — ${drop.name}`);
          this.showClaimNotification(campaign.game.displayName, drop.name);
        } else {
          this.recordClaimFailure(instId, Boolean(res.permanent));
          this.addLog('error', `자동 수령 실패 (${drop.name}): ${res.message}`);
        }
      } catch (err) {
        this.recordClaimFailure(instId, false);
        this.addLog('error', `자동 수령 오류 (${drop.name}): ${String(err)}`);
      }
    }

    if (token !== null && this.isRunActive(token)) {
      this.miner.phase = prevPhase;
      this.scheduleEmit();
    }
  }

  private recordClaimFailure(dropInstanceID: string, permanent: boolean): void {
    const prev = this.claimBackoff.get(dropInstanceID);
    const attempts = (prev?.attempts ?? 0) + 1;
    const delayMs = Math.min(CLAIM_BACKOFF_MAX_MS, CLAIM_BACKOFF_BASE_MS * 3 ** (attempts - 1));
    this.claimBackoff.set(dropInstanceID, {
      attempts,
      permanent: permanent || attempts >= MAX_CLAIM_RETRIES,
      retryAfter: Date.now() + delayMs,
    });
  }

  async claimDropManual(dropInstanceID: string): Promise<ClaimResult> {
    if (!this.accessToken) {
      return { ok: false, message: '로그인이 필요합니다.' };
    }

    let targetCampaign: DropCampaign | undefined;
    let targetDropId: string | undefined;
    let targetDropName: string | undefined;
    for (const campaign of this.campaigns) {
      const drop = campaign.drops.find((d) => d.dropInstanceID === dropInstanceID);
      if (drop) {
        targetCampaign = campaign;
        targetDropId = drop.id;
        targetDropName = drop.name;
        break;
      }
    }

    try {
      const res = await this.claimWithRefresh(dropInstanceID);
      if (res.ok) {
        this.claimBackoff.delete(dropInstanceID);
        if (targetCampaign && targetDropId && targetDropName) {
          const drop = targetCampaign.drops.find((d) => d.id === targetDropId);
          if (drop) {
            drop.isClaimed = true;
            drop.isClaimable = false;
          }
          this.recordClaimedDrop(targetCampaign, targetDropId, targetDropName, 'manual');
          this.addLog(
            'success',
            `수동 수령 완료: ${targetCampaign.game.displayName} — ${targetDropName}`,
          );
          this.showClaimNotification(targetCampaign.game.displayName, targetDropName);
        }
        this.scheduleEmit();
      } else {
        this.addLog('error', `수령 실패: ${res.message}`);
      }
      return res;
    } catch (err) {
      const msg = String(err);
      this.addLog('error', `수령 실패: ${msg}`);
      return { ok: false, message: msg };
    }
  }

  private recordClaimedDrop(
    campaign: DropCampaign,
    dropId: string,
    dropName: string,
    source: 'auto' | 'manual',
  ): void {
    const drop = campaign.drops.find((d) => d.id === dropId);
    const benefit = drop?.benefits[0];
    const itemId = `${campaign.id}:${dropId}`;
    this.claimedDropIds.add(itemId);
    if (drop?.dropInstanceID) this.claimedInstanceIds.add(drop.dropInstanceID);

    // Unlock dependent precondition drops immediately in local view
    const claimedIds = new Set(campaign.drops.filter((d) => d.isClaimed).map((d) => d.id));
    for (const d of campaign.drops) {
      if (
        d.preconditionDropIds.length > 0 &&
        d.preconditionDropIds.every((pid) => claimedIds.has(pid))
      ) {
        d.hasPreconditionsMet = true;
      }
    }

    if (this.claimHistory.some((h) => h.id === itemId)) return;

    const item: ClaimedHistoryItem = {
      id: itemId,
      dropId,
      dropName,
      campaignId: campaign.id,
      campaignName: campaign.name,
      gameName: campaign.game.displayName,
      benefitName: benefit?.name ?? dropName,
      imageUrl: benefit?.imageUrl ?? campaign.game.boxArtURL,
      claimedAt: new Date().toISOString(),
      source,
    };
    this.claimHistory = [item, ...this.claimHistory].slice(0, 500);
    this.storage.saveHistory(this.claimHistory);
  }

  private showClaimNotification(gameName: string, dropName: string): void {
    if (!this.settings.notifyOnClaim) return;
    if (!Notification.isSupported()) return;
    try {
      new Notification({
        title: `AutoDrops — 드롭스 획득!`,
        body: `[${gameName}] ${dropName} 보상을 자동으로 수령했습니다.`,
      }).show();
    } catch {
      // Ignore notification failure
    }
  }

  private runMiningDecision(keepCurrentIfValid = false, token = this.runToken): Promise<void> {
    const next = this.decisionLock.then(() =>
      this.executeMiningDecision(keepCurrentIfValid, token),
    );
    this.decisionLock = next.catch(() => undefined);
    return next;
  }

  private async executeMiningDecision(
    keepCurrentIfValid: boolean,
    token: number,
  ): Promise<void> {
    if (!this.isRunActive(token)) return;
    this.pruneFailedCooldowns();
    const nowMs = Date.now();
    const currentStatus = this.watcher.getStatus();

    const target = selectNextTargetCampaign(this.campaigns, this.settings, nowMs);
    if (!target) {
      if (
        keepCurrentIfValid &&
        this.miner.phase === 'probing' &&
        currentStatus.active &&
        this.probeGame &&
        nowMs - this.probeStartedAt < PROBE_DURATION_MS
      ) {
        return;
      }

      if (this.probeGame && nowMs - this.probeStartedAt >= PROBE_DURATION_MS) {
        const finishedGame = this.probeGame;
        this.probeCooldowns.set(normalizeGameName(finishedGame), nowMs + PROBE_COOLDOWN_MS);
        this.probeGame = null;
        this.probeStartedAt = 0;
        this.addLog(
          'info',
          `[${finishedGame}] 신규 드롭스 미감지 — ${Math.round(PROBE_COOLDOWN_MS / 60_000)}분 후 재탐색`,
        );
      }

      const blocked = new Set(
        this.settings.blockedChannels.map((c) => c.trim().toLowerCase()).filter(Boolean),
      );
      const preferredOrder = this.settings.preferredChannels
        .map((c) => c.trim().toLowerCase())
        .filter(Boolean);
      const prefIndex = new Map<string, number>();
      preferredOrder.forEach((login, idx) => prefIndex.set(login, idx));

      for (const gameName of getWatchedGames(this.settings)) {
        if (!this.isRunActive(token)) return;
        const gNorm = normalizeGameName(gameName);
        if ((this.probeCooldowns.get(gNorm) ?? 0) > nowMs) continue;

        let cands: LiveChannel[] = [];
        try {
          cands = await this.client.fetchGameDropsStreams(gameName, 10);
        } catch {
          continue;
        }
        const eligible = cands
          .filter((ch) => {
            const login = ch.login.toLowerCase();
            return (
              Boolean(login) &&
              !blocked.has(login) &&
              (this.failedCooldowns.get(login) ?? 0) <= nowMs
            );
          })
          .sort((a, b) => {
            const ap = prefIndex.has(a.login.toLowerCase())
              ? prefIndex.get(a.login.toLowerCase())!
              : Number.MAX_SAFE_INTEGER;
            const bp = prefIndex.has(b.login.toLowerCase())
              ? prefIndex.get(b.login.toLowerCase())!
              : Number.MAX_SAFE_INTEGER;
            if (ap !== bp) return ap - bp;
            return b.viewersCount - a.viewersCount;
          });

        for (const cand of eligible.slice(0, 4)) {
          if (!this.isRunActive(token)) return;
          try {
            const check = await this.client.fetchChannelLiveAndCampaigns(
              cand.login,
              this.accessToken,
            );
            const live = check.channel;
            if (!live) continue;
            if (cand.fromDropsDirectory) live.fromDropsDirectory = true;
            const liveGnorm = normalizeGameName(live.gameName);
            if (liveGnorm && liveGnorm !== gNorm) continue;

            this.clearWaitingTimer();
            this.probeGame = gameName;
            this.probeStartedAt = Date.now();
            this.miner.phase = 'probing';
            this.miner.currentCampaignId = null;
            this.miner.currentDropId = null;
            this.miner.stalledCycles = 0;
            this.miner.statusText = `[${gameName}] 신규 드롭스 자동 탐색 중 (${live.displayName})`;
            this.addLog('info', `[${gameName}] 신규 드롭스 자동 탐색 시작: ${live.displayName}`);
            this.watcher.watchChannel(live);
            this.scheduleEmit();
            return;
          } catch {
            continue;
          }
        }
      }

      this.probeGame = null;
      this.probeStartedAt = 0;
      this.watcher.stop();
      this.miner.phase = 'waiting_for_campaign';
      this.miner.currentCampaignId = null;
      this.miner.currentDropId = null;
      this.miner.statusText =
        '진행 가능한 무료 시청 드롭스가 없습니다. 관심 게임을 주기적으로 탐색합니다.';
      this.scheduleEmit();
      this.armWaitingTimer(token);
      return;
    }

    this.probeGame = null;
    this.probeStartedAt = 0;

    const { campaign, drop } = target;
    const blockedSet = new Set(
      this.settings.blockedChannels.map((c) => c.trim().toLowerCase()).filter(Boolean),
    );
    const currentLogin = currentStatus.channelLogin?.toLowerCase() ?? '';
    const isCurrentBlocked = Boolean(currentLogin) && blockedSet.has(currentLogin);

    if (
      keepCurrentIfValid &&
      !isCurrentBlocked &&
      this.miner.phase === 'watching' &&
      this.miner.currentCampaignId === campaign.id &&
      currentStatus.active
    ) {
      this.miner.currentDropId = drop.id;
      this.miner.statusText = `${currentStatus.channelDisplayName} 적립 중 · ${drop.name} (${drop.currentMinutesWatched}/${drop.requiredMinutesWatched}분)`;
      this.scheduleEmit();
      return;
    }

    this.clearWaitingTimer();
    this.miner.phase = 'searching';
    this.miner.currentCampaignId = campaign.id;
    this.miner.currentDropId = drop.id;
    this.miner.statusText = `[${campaign.game.displayName}] ${drop.name} 드롭스 채널 탐색 중...`;
    this.scheduleEmit();

    let liveCandidates: LiveChannel[] = [];
    try {
      if (campaign.allowIsEnabled && campaign.allowedChannels.length > 0) {
        const ids = campaign.allowedChannels.map((c) => c.id).filter(Boolean);
        liveCandidates = await this.client.fetchUsersLiveStatus(ids);
      } else {
        liveCandidates = await this.client.fetchGameDropsStreams(campaign.game.name, 25);
      }
    } catch (err) {
      this.addLog('warn', `라이브 채널 조회 실패 (${campaign.game.name}): ${String(err)}`);
    }

    if (!this.isRunActive(token)) return;

    const ranked = rankEligibleChannels(
      liveCandidates,
      campaign,
      this.settings,
      this.failedCooldowns,
      Date.now(),
    );

    if (ranked.length === 0) {
      this.watcher.stop();
      this.miner.phase = 'waiting_for_campaign';
      this.miner.statusText = `[${campaign.game.displayName}] 현재 시청 가능한 DropsEnabled 채널이 없습니다. 잠시 후 재시도합니다.`;
      this.addLog('warn', this.miner.statusText);
      this.scheduleEmit();
      this.armWaitingTimer(token);
      return;
    }

    let chosen: LiveChannel | null = null;
    let fallbackVerified: LiveChannel | null = null;

    for (const candidate of ranked.slice(0, 6)) {
      if (!this.isRunActive(token)) return;
      try {
        const check = await this.client.fetchChannelLiveAndCampaigns(
          candidate.login,
          this.accessToken,
        );
        if (!check.channel) {
          this.failedCooldowns.set(
            candidate.login.toLowerCase(),
            Date.now() + CHANNEL_OFFLINE_COOLDOWN_MS,
          );
          continue;
        }
        if (candidate.fromDropsDirectory) {
          check.channel.fromDropsDirectory = true;
        }
        if (isWatchdogChannelValid(check.channel, campaign, this.settings)) {
          if (check.campaigns.some((c: any) => String(c.id) === campaign.id)) {
            chosen = check.channel;
            break;
          }
          if (!fallbackVerified) {
            fallbackVerified = check.channel;
          }
        }
      } catch {
        continue;
      }
    }

    chosen = chosen ?? fallbackVerified;
    if (!chosen) {
      this.watcher.stop();
      this.miner.phase = 'waiting_for_campaign';
      this.miner.statusText = `[${campaign.game.displayName}] 검증된 Drops 활성 방송이 없습니다. 잠시 후 재시도합니다.`;
      this.addLog('warn', this.miner.statusText);
      this.scheduleEmit();
      this.armWaitingTimer(token);
      return;
    }

    if (!this.isRunActive(token)) return;

    this.addLog(
      'success',
      `채널 연결: ${chosen.displayName} (${campaign.game.displayName} · 시청자 ${chosen.viewersCount.toLocaleString()}명) → 목표: ${drop.name}`,
    );

    this.miner.phase = 'watching';
    this.miner.statusText = `${chosen.displayName} 적립 중 · ${drop.name} (${drop.currentMinutesWatched}/${drop.requiredMinutesWatched}분)`;
    this.lastDropProgressKey = `${campaign.id}:${drop.id}`;
    this.lastDropMinutes = drop.currentMinutesWatched;
    this.lastDropProgressAt = Date.now();
    this.miner.stalledCycles = 0;
    this.watcher.watchChannel(chosen);
    this.scheduleEmit();
  }

  updateSettings(partial: Partial<AppSettings>): AppSettings {
    const prevGames = new Set(getWatchedGames(this.settings).map((g) => normalizeGameName(g)));
    const clean = sanitizeSettingsPartial(partial);
    const prevInterval = this.settings.syncIntervalSec;
    const routingChanged =
      clean.blockedChannels !== undefined ||
      clean.preferredChannels !== undefined ||
      clean.enabledCampaignIds !== undefined ||
      clean.disabledCampaignIds !== undefined ||
      clean.campaignPriorityOrder !== undefined ||
      clean.enabledGameNames !== undefined ||
      clean.tarkovWatchlistAutoStart !== undefined;

    this.settings = {
      ...this.settings,
      ...clean,
    };
    const nextGames = new Set(getWatchedGames(this.settings).map((g) => normalizeGameName(g)));
    for (const added of nextGames) {
      if (!prevGames.has(added)) {
        this.probeCooldowns.delete(added);
      }
    }
    this.storage.saveSettings(this.settings);

    if (this.miner.running) {
      if (this.settings.syncIntervalSec !== prevInterval) {
        this.scheduleTimers();
      }
      if (routingChanged) {
        void this.runMiningDecision(true, this.runToken);
      }
    }
    this.scheduleEmit();
    return { ...this.settings };
  }

  toggleCampaign(campaignId: string, enabled: boolean): AppSettings {
    const enabledSet = new Set(this.settings.enabledCampaignIds);
    const disabledSet = new Set(this.settings.disabledCampaignIds);
    if (enabled) {
      enabledSet.add(campaignId);
      disabledSet.delete(campaignId);
    } else {
      enabledSet.delete(campaignId);
      disabledSet.add(campaignId);
    }
    const next = this.updateSettings({
      enabledCampaignIds: Array.from(enabledSet),
      disabledCampaignIds: Array.from(disabledSet),
    });

    if (enabled && this.accessToken) {
      const camp = this.campaigns.find((c) => c.id === campaignId);
      if (camp && camp.drops.length === 0) {
        void this.ensureCampaignDetails(campaignId);
      }
    }
    return next;
  }

  moveCampaignPriority(
    campaignId: string,
    direction: 'up' | 'down',
    targetCampaignId?: string,
  ): AppSettings {
    const validIds = this.campaigns.map((c) => c.id);
    const currentOrder = prunePriorityOrder(this.settings.campaignPriorityOrder, validIds);
    for (const id of validIds) {
      if (!currentOrder.includes(id)) currentOrder.push(id);
    }

    const idx = currentOrder.indexOf(campaignId);
    if (idx === -1) return this.getSettings();

    let targetIdx: number;
    if (targetCampaignId) {
      const neighborIdx = currentOrder.indexOf(targetCampaignId);
      if (neighborIdx === -1) return this.getSettings();
      targetIdx = neighborIdx;
    } else {
      targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    }

    if (targetIdx < 0 || targetIdx >= currentOrder.length || targetIdx === idx) {
      return this.getSettings();
    }

    const [moved] = currentOrder.splice(idx, 1);
    currentOrder.splice(targetIdx, 0, moved);

    this.settings = {
      ...this.settings,
      campaignPriorityOrder: currentOrder,
    };
    this.storage.saveSettings(this.settings);
    this.campaigns = sortCampaigns(this.campaigns, currentOrder);
    if (this.miner.running) {
      void this.runMiningDecision(true, this.runToken);
    }
    this.scheduleEmit();
    return { ...this.settings };
  }

  prioritizeTarkovOnly(): AppSettings {
    const tarkovIds = this.campaigns
      .filter((c) => isTarkovGame(c.game.name))
      .map((c) => c.id);
    const otherIds = this.campaigns
      .filter((c) => !isTarkovGame(c.game.name))
      .map((c) => c.id);

    this.addLog('success', 'Escape from Tarkov 드롭스만 우선 파밍하도록 큐를 정렬했습니다.');
    this.campaigns = sortCampaigns(this.campaigns, [...tarkovIds, ...otherIds]);
    return this.updateSettings({
      tarkovWatchlistAutoStart: true,
      enabledGameNames: ['Escape from Tarkov'],
      enabledCampaignIds: tarkovIds,
      disabledCampaignIds: otherIds,
      campaignPriorityOrder: [...tarkovIds, ...otherIds],
    });
  }

  destroy(): void {
    this.isDestroyed = true;
    this.runToken += 1;
    this.devicePollToken += 1;
    this.clearTimers();
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    this.failedCooldowns.clear();
    this.claimBackoff.clear();
    this.watcher.destroy();
    this.client.destroy();
  }
}
