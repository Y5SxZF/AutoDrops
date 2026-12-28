import { Notification } from 'electron';
import type {
  ActivityLogEntry,
  AppSettings,
  AppSnapshot,
  ClaimedHistoryItem,
  ClaimResult,
  DropCampaign,
  GameEventDrop,
  LiveChannel,
  MinerState,
  TwitchUser,
  WatcherStatus,
} from '../../shared/types';
import {
  getClaimableDrops,
  isTarkovGame,
  mergeCampaignSources,
  normalizeGameName,
  prunePriorityOrder,
  rankEligibleChannels,
  selectNextTargetCampaign,
  sortCampaigns,
} from './dropLogic';
import { sanitizeSettingsPartial, StorageService } from './storage';
import { StreamWatcherService } from './streamWatcher';
import {
  fetchChannelLiveAndCampaigns,
  fetchGameDropsStreams,
  fetchPublicTarkovPreview,
  fetchUsersLiveStatus,
} from './twitchGql';
import { TwitchSyncService } from './twitchSync';

type StateListener = (snapshot: AppSnapshot) => void;

const WATCHDOG_INTERVAL_MS = 30_000;
const WAITING_RETRY_MS = 5 * 60_000;
const PUBLIC_PREVIEW_THROTTLE_MS = 5 * 60_000;
const CHANNEL_OFFLINE_COOLDOWN_MS = 10 * 60_000;
const CHANNEL_STALL_COOLDOWN_MS = 15 * 60_000;
const STALL_THRESHOLD_MS = 7 * 60_000;
const CLAIM_BACKOFF_BASE_MS = 2 * 60_000;
const CLAIM_BACKOFF_MAX_MS = 30 * 60_000;

export class MinerController {
  private readonly storage: StorageService;
  private readonly syncService: TwitchSyncService;
  private readonly watcher: StreamWatcherService;
  private readonly onStateUpdate: StateListener;
  private readonly onTrayUpdate: (tooltip: string, isMining: boolean) => void;

  private settings: AppSettings;
  private claimHistory: ClaimedHistoryItem[];
  private user: TwitchUser | null = null;
  private isLoggedIn = false;
  private isSyncing = false;
  private campaigns: DropCampaign[] = [];
  private publicTarkovCampaignsRaw: any[] = [];
  private tarkovLiveChannels: LiveChannel[] = [];
  private gameEventDrops: GameEventDrop[] = [];
  private logs: ActivityLogEntry[] = [];
  private failedCooldowns = new Map<string, number>();
  private claimBackoff = new Map<string, { attempts: number; retryAfter: number }>();

  private miner: MinerState = {
    running: false,
    phase: 'idle',
    statusText: '대기 중 — 자동 드롭스 시작 버튼을 눌러 주세요.',
    currentCampaignId: null,
    currentDropId: null,
    watcher: {
      active: false,
      channelLogin: null,
      channelDisplayName: null,
      streamTitle: null,
      viewersCount: 0,
      gameName: null,
      previewVisible: false,
      videoPlaying: false,
      videoQuality: null,
      startedAt: null,
    },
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
  private consecutiveUnhealthyTicks = 0;
  private runToken = 0;
  private decisionLock: Promise<unknown> = Promise.resolve();
  private emitTimer: NodeJS.Timeout | null = null;

  constructor(
    userDataPath: string,
    onStateUpdate: StateListener,
    onTrayUpdate: (tooltip: string, isMining: boolean) => void,
  ) {
    this.storage = new StorageService(userDataPath);
    this.settings = this.storage.loadSettings();
    this.claimHistory = this.storage.loadHistory();
    this.onStateUpdate = onStateUpdate;
    this.onTrayUpdate = onTrayUpdate;

    this.syncService = new TwitchSyncService((level, msg) => this.addLog(level, msg));
    this.syncService.markDropsClaimed(
      this.claimHistory.map((h) => ({ campaignId: h.campaignId, dropId: h.dropId })),
    );

    this.watcher = new StreamWatcherService(
      (wStatus: WatcherStatus) => {
        this.miner.watcher = wStatus;
        this.scheduleEmit();
      },
      (reason: string) => {
        this.addLog('warn', `시청 렌더러가 예기치 않게 종료되어 복구합니다 (${reason}).`);
        this.consecutiveUnhealthyTicks = 0;
        if (this.miner.running) {
          void this.runMiningDecision(false, this.runToken);
        }
      },
    );
  }

  getSettings(): AppSettings {
    return { ...this.settings };
  }

  getSnapshot(): AppSnapshot {
    return {
      user: this.user,
      isLoggedIn: this.isLoggedIn,
      isSyncing: this.isSyncing,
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

  private isRunActive(token: number): boolean {
    return this.miner.running && token === this.runToken;
  }

  private pruneFailedCooldowns(nowMs = Date.now()): void {
    for (const [login, expiresAt] of this.failedCooldowns.entries()) {
      if (expiresAt <= nowMs) {
        this.failedCooldowns.delete(login);
      }
    }
  }

  private scheduleEmit(): void {
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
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
        `AutoDrops — ${ch} 시청 중${progressText ? ` (${progressText})` : ''}`,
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
    this.addLog('info', 'AutoDrops 엔진이 시작되었습니다. (Escape from Tarkov 기본 우선 지원)');
    await this.refreshPublicTarkovPreview();

    try {
      const loggedIn = await this.syncService.hasAuthCookie();
      this.isLoggedIn = loggedIn;
      this.user = this.syncService.getCurrentUser();
      this.scheduleEmit();

      if (loggedIn) {
        this.addLog(
          'success',
          `기존 Twitch 로그인 세션을 확인했습니다 (${this.user?.displayName ?? '연결됨'}).`,
        );
        await this.syncNow();
      } else {
        this.addLog(
          'info',
          'Twitch 계정에 로그인하면 진행도 추적·자동 시청·자동 수령이 활성화됩니다.',
        );
      }
    } catch (err) {
      this.addLog('warn', `초기 세션 확인 오류: ${String(err)}`);
    }
  }

  async refreshPublicTarkovPreview(): Promise<{ campaignsCount: number; streamsCount: number }> {
    try {
      const preview = await fetchPublicTarkovPreview();
      this.lastPublicPreviewAt = Date.now();
      this.tarkovLiveChannels = preview.streams;
      this.publicTarkovCampaignsRaw = preview.campaigns.map((c) => ({
        id: c.id,
        name: c.name,
        status: c.status,
        startAt: c.startAt,
        endAt: c.endAt,
        detailsURL: c.detailsURL,
        accountLinkURL: c.accountLinkURL,
        game: c.game,
        allow: {
          isEnabled: c.allowIsEnabled,
          channels: c.allowedChannels.map((ch) => ({
            id: ch.id,
            name: ch.login,
            displayName: ch.displayName,
          })),
        },
        timeBasedDrops: c.drops.map((d) => ({
          id: d.id,
          name: d.name,
          startAt: d.startAt,
          endAt: d.endAt,
          requiredMinutesWatched: d.requiredMinutesWatched,
          requiredSubs: d.requiredSubs,
          preconditionDrops: d.preconditionDropIds.map((id) => ({ id })),
          benefitEdges: d.benefits.map((b) => ({
            benefit: { id: b.id, name: b.name, imageAssetURL: b.imageUrl },
          })),
        })),
      }));

      if (!this.isLoggedIn) {
        this.campaigns = mergeCampaignSources(
          [],
          [],
          [],
          this.publicTarkovCampaignsRaw,
          this.settings.campaignPriorityOrder,
        );
      }

      if (preview.campaigns.length > 0) {
        this.addLog(
          'info',
          `실시간 타르코프 드롭스 ${preview.campaigns.length}개 캠페인 / Drops 활성 채널 ${preview.streams.length}개 감지됨`,
        );
      }
      this.scheduleEmit();
      return { campaignsCount: preview.campaigns.length, streamsCount: preview.streams.length };
    } catch (err) {
      this.addLog('warn', `타르코프 공개 드롭스 조회 실패: ${String(err)}`);
      return { campaignsCount: 0, streamsCount: 0 };
    }
  }

  async login(): Promise<{ ok: boolean; message?: string }> {
    const result = await this.syncService.openLoginWindow();
    if (result.ok) {
      this.isLoggedIn = true;
      this.user = this.syncService.getCurrentUser();
      this.scheduleEmit();
      await this.syncNow();
    }
    return result;
  }

  async logout(): Promise<{ ok: boolean }> {
    await this.stopMining();
    await this.syncService.logout();
    this.isLoggedIn = false;
    this.user = null;
    this.gameEventDrops = [];
    this.claimBackoff.clear();
    this.failedCooldowns.clear();
    this.campaigns = mergeCampaignSources(
      [],
      [],
      [],
      this.publicTarkovCampaignsRaw,
      this.settings.campaignPriorityOrder,
    );
    this.scheduleEmit();
    return { ok: true };
  }

  async syncNow(quick = false): Promise<{ ok: boolean; message?: string }> {
    if (this.isSyncing) {
      return { ok: true, message: '이미 동기화 중입니다.' };
    }
    this.isSyncing = true;
    this.scheduleEmit();

    try {
      const shouldRefreshPublic =
        !this.isLoggedIn ||
        !quick ||
        Date.now() - this.lastPublicPreviewAt >= PUBLIC_PREVIEW_THROTTLE_MS;
      if (shouldRefreshPublic) {
        await this.refreshPublicTarkovPreview();
      }

      const loggedIn = await this.syncService.hasAuthCookie();
      this.isLoggedIn = loggedIn;

      if (!loggedIn) {
        return { ok: false, message: '로그인이 필요합니다.' };
      }

      const bundle = quick
        ? await this.syncService.quickSyncInventory(
            this.settings.campaignPriorityOrder,
            this.publicTarkovCampaignsRaw,
          )
        : await this.syncService.syncAll(
            this.settings.campaignPriorityOrder,
            this.publicTarkovCampaignsRaw,
            this.settings,
          );

      // Guard against logout completing mid-sync
      if (!this.isLoggedIn) {
        return { ok: false, message: '로그아웃되었습니다.' };
      }

      this.user = bundle.user ?? this.syncService.getCurrentUser();
      this.campaigns = bundle.campaigns;
      this.gameEventDrops = bundle.gameEventDrops;
      this.miner.lastSyncAt = new Date().toISOString();
      this.miner.nextSyncAt = this.miner.running
        ? new Date(Date.now() + this.settings.syncIntervalSec * 1000).toISOString()
        : null;

      if (!quick) {
        const tarkovCount = bundle.campaigns.filter((c) => isTarkovGame(c.game.name)).length;
        this.addLog(
          'info',
          `동기화 완료: 전체 ${bundle.campaigns.length}개 캠페인 (타르코프 ${tarkovCount}개)`,
        );
      }

      return { ok: true };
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
    if (!this.isLoggedIn) {
      return { ok: false, message: '로그인이 필요합니다.' };
    }
    const bundle = await this.syncService.fetchCampaignDetails(
      campaignId,
      this.settings.campaignPriorityOrder,
      this.publicTarkovCampaignsRaw,
    );
    if (!bundle) {
      return { ok: false, message: '캠페인 상세 정보를 불러오지 못했습니다.' };
    }
    if (!this.isLoggedIn) return { ok: false, message: '로그아웃되었습니다.' };
    this.campaigns = bundle.campaigns;
    this.gameEventDrops = bundle.gameEventDrops;
    this.scheduleEmit();
    return { ok: true };
  }

  async startMining(): Promise<{ ok: boolean; message?: string }> {
    const token = ++this.runToken;
    const loggedIn = await this.syncService.hasAuthCookie();
    if (token !== this.runToken) return { ok: true };
    if (!loggedIn) {
      this.isLoggedIn = false;
      this.addLog('warn', '먼저 Twitch 계정에 로그인해 주세요.');
      this.scheduleEmit();
      return { ok: false, message: '먼저 Twitch 계정에 로그인해 주세요.' };
    }

    this.isLoggedIn = true;
    this.clearTimers();
    this.miner.running = true;
    this.miner.phase = 'syncing';
    this.miner.statusText = '드롭스 캠페인과 인벤토리를 확인하는 중...';
    this.miner.stalledCycles = 0;
    this.syncCycleCount = 0;
    this.lastDropProgressKey = null;
    this.lastDropMinutes = -1;
    this.lastDropProgressAt = Date.now();
    this.consecutiveUnhealthyTicks = 0;
    this.scheduleEmit();

    this.addLog('info', '자동 드롭스 파밍 엔진을 시작합니다.');

    try {
      await this.syncNow(false);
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
    this.consecutiveUnhealthyTicks = 0;
    await this.watcher.stop();
    this.addLog('info', '자동 드롭스 파밍을 중지했습니다.');
    this.scheduleEmit();
    return { ok: true };
  }

  togglePreview(visible?: boolean): { ok: boolean; visible: boolean } {
    const next = this.watcher.setPreviewVisible(visible);
    return { ok: true, visible: next };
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
        void this.syncNow(false).then(() => {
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
    const isFullSync = this.syncCycleCount % 5 === 0;
    const syncRes = await this.syncNow(!isFullSync);
    if (!this.isRunActive(token)) return;

    await this.claimReadyDropsIfEnabled(token);
    if (!this.isRunActive(token)) return;

    // Only advance stall detection on successful syncs and threshold by elapsed time (>= 7 min)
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
            if (stalledMs >= STALL_THRESHOLD_MS) {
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
    if (!this.isRunActive(token) || this.miner.phase !== 'watching') return;
    const currentLogin = this.miner.watcher.channelLogin;
    if (!currentLogin) return;

    this.pruneFailedCooldowns();

    try {
      const [liveCheck, health] = await Promise.all([
        fetchChannelLiveAndCampaigns(currentLogin),
        this.watcher.checkPlayerHealth(),
      ]);
      if (!this.isRunActive(token)) return;

      const camp = this.campaigns.find((c) => c.id === this.miner.currentCampaignId);
      if (!camp) {
        await this.runMiningDecision(false, token);
        return;
      }

      const live = liveCheck.channel;
      const hasAcl = camp.allowIsEnabled && camp.allowedChannels.length > 0;
      const matchesGame =
        Boolean(live) &&
        ((Boolean(camp.game.id) && live!.gameId === camp.game.id) ||
          (Boolean(camp.game.name) &&
            normalizeGameName(live!.gameName) === normalizeGameName(camp.game.name)));
      const stillDropsValid = hasAcl || Boolean(live?.dropsEnabled);

      if (!live || !matchesGame || !stillDropsValid) {
        this.failedCooldowns.set(currentLogin, Date.now() + CHANNEL_OFFLINE_COOLDOWN_MS);
        this.addLog(
          'warn',
          `${currentLogin} 방송이 종료되었거나 게임/드롭스 상태가 변경되어 새 채널을 찾습니다.`,
        );
        await this.runMiningDecision(false, token);
        return;
      }

      this.watcher.updateChannelMetadata(live);

      if (health.playing) {
        this.consecutiveUnhealthyTicks = 0;
      } else {
        this.consecutiveUnhealthyTicks += 1;
        if (this.consecutiveUnhealthyTicks >= 3) {
          this.failedCooldowns.set(currentLogin, Date.now() + CHANNEL_OFFLINE_COOLDOWN_MS);
          this.addLog(
            'warn',
            `${currentLogin} 플레이어가 연속 ${this.consecutiveUnhealthyTicks}회 재생 실패하여 다른 채널로 전환합니다.`,
          );
          this.consecutiveUnhealthyTicks = 0;
          await this.runMiningDecision(false, token);
        } else if (this.consecutiveUnhealthyTicks === 2) {
          this.addLog(
            'warn',
            `${currentLogin} 플레이어 재생이 멈춰 있어 페이지를 다시 연결합니다.`,
          );
          try {
            await this.watcher.watchChannel(live);
          } catch (err) {
            this.addLog('warn', `플레이어 재연결 실패: ${String(err)}`);
          }
        }
      }
    } catch {
      // Transient network hiccup; retry on next watchdog tick
    }
  }

  private async claimReadyDropsIfEnabled(token: number): Promise<void> {
    if (!this.settings.autoClaim || !this.isRunActive(token)) return;
    const now = Date.now();
    const claimable = getClaimableDrops(this.campaigns).filter(({ drop }) => {
      if (!drop.dropInstanceID) return false;
      const backoff = this.claimBackoff.get(drop.dropInstanceID);
      return !backoff || backoff.retryAfter <= now;
    });
    if (claimable.length === 0) return;

    const prevPhase = this.miner.phase;
    this.miner.phase = 'claiming';
    this.miner.statusText = `수령 가능한 드롭스 ${claimable.length}개 자동 수령 중...`;
    this.scheduleEmit();

    for (const { campaign, drop } of claimable) {
      if (!this.isRunActive(token)) return;
      if (!drop.dropInstanceID) continue;
      this.addLog('info', `[자동 수령] ${campaign.game.displayName} — ${drop.name}`);
      const res = await this.syncService.claimDrop(drop.dropInstanceID, {
        dropName: drop.name,
        dropId: drop.id,
        campaignId: campaign.id,
      });
      if (res.ok) {
        this.claimBackoff.delete(drop.dropInstanceID);
        drop.isClaimed = true;
        drop.isClaimable = false;
        this.recordClaimedDrop(campaign, drop.id, drop.name, 'auto');
        this.addLog('success', `수령 완료: ${campaign.game.displayName} — ${drop.name}`);
        this.showClaimNotification(campaign.game.displayName, drop.name);
      } else {
        const prev = this.claimBackoff.get(drop.dropInstanceID);
        const attempts = (prev?.attempts ?? 0) + 1;
        const delayMs = Math.min(
          CLAIM_BACKOFF_MAX_MS,
          CLAIM_BACKOFF_BASE_MS * 2 ** (attempts - 1),
        );
        this.claimBackoff.set(drop.dropInstanceID, {
          attempts,
          retryAfter: Date.now() + delayMs,
        });
        this.addLog(
          'error',
          `자동 수령 실패 (${drop.name}, ${Math.round(delayMs / 60_000)}분 후 재시도): ${res.message}`,
        );
      }
    }

    if (this.isRunActive(token)) {
      this.miner.phase = prevPhase;
      this.scheduleEmit();
    }
  }

  async claimDropManual(dropInstanceID: string): Promise<ClaimResult> {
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

    const res = await this.syncService.claimDrop(dropInstanceID, {
      dropName: targetDropName,
      dropId: targetDropId,
      campaignId: targetCampaign?.id,
    });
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
    this.syncService.markDropsClaimed([
      { campaignId: campaign.id, dropId, dropInstanceID: drop?.dropInstanceID },
    ]);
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

    const target = selectNextTargetCampaign(this.campaigns, this.settings, Date.now());
    if (!target) {
      await this.watcher.stop();
      if (!this.isRunActive(token)) return;
      this.miner.phase = 'waiting_for_campaign';
      this.miner.currentCampaignId = null;
      this.miner.currentDropId = null;
      this.miner.statusText =
        '현재 진행 가능한 무료 시청 드롭스가 없습니다. 새 캠페인(타르코프 포함)을 5분마다 확인합니다.';
      this.scheduleEmit();
      this.armWaitingTimer(token);
      return;
    }

    const { campaign, drop } = target;
    const blockedSet = new Set(
      this.settings.blockedChannels.map((c) => c.trim().toLowerCase()).filter(Boolean),
    );
    const currentStatus = this.watcher.getStatus();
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
      this.miner.statusText = `${currentStatus.channelDisplayName} 시청 중 · ${drop.name} (${drop.currentMinutesWatched}/${drop.requiredMinutesWatched}분)`;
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
        liveCandidates = await fetchUsersLiveStatus(ids);
      } else {
        liveCandidates = await fetchGameDropsStreams(campaign.game.name, 25);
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
      await this.watcher.stop();
      if (!this.isRunActive(token)) return;
      this.miner.phase = 'waiting_for_campaign';
      this.miner.statusText = `[${campaign.game.displayName}] 현재 시청 가능한 DropsEnabled 채널이 없습니다. 잠시 후 재시도합니다.`;
      this.addLog('warn', this.miner.statusText);
      this.scheduleEmit();
      this.armWaitingTimer(token);
      return;
    }

    // Verify top candidates concurrently via Promise.allSettled; never pick a proven-offline channel
    const toVerify = ranked.slice(0, 4);
    const verifyResults = await Promise.allSettled(
      toVerify.map((candidate) => fetchChannelLiveAndCampaigns(candidate.login)),
    );
    if (!this.isRunActive(token)) return;

    const hasAcl = campaign.allowIsEnabled && campaign.allowedChannels.length > 0;
    let verifiedCampaignChannel: LiveChannel | null = null;
    let firstVerifiedLive: LiveChannel | null = null;
    const provenOfflineLogins = new Set<string>();

    for (let i = 0; i < toVerify.length; i += 1) {
      const candidate = toVerify[i];
      const settled = verifyResults[i];
      if (settled.status !== 'fulfilled') {
        // Network error during verification — keep candidate eligible as fallback
        if (!firstVerifiedLive) firstVerifiedLive = candidate;
        continue;
      }
      const check = settled.value;
      if (!check.channel) {
        provenOfflineLogins.add(candidate.login.toLowerCase());
        this.failedCooldowns.set(
          candidate.login.toLowerCase(),
          Date.now() + CHANNEL_OFFLINE_COOLDOWN_MS,
        );
        continue;
      }
      const matchesGame =
        (Boolean(campaign.game.id) && check.channel.gameId === campaign.game.id) ||
        (Boolean(campaign.game.name) &&
          normalizeGameName(check.channel.gameName) === normalizeGameName(campaign.game.name));
      const validDrops = hasAcl || check.channel.dropsEnabled;
      if (matchesGame && validDrops) {
        if (!firstVerifiedLive) firstVerifiedLive = check.channel;
        if (check.campaigns.some((c: any) => String(c.id) === campaign.id)) {
          verifiedCampaignChannel = check.channel;
          break;
        }
      }
    }

    let chosen: LiveChannel | null = verifiedCampaignChannel ?? firstVerifiedLive;
    if (!chosen) {
      chosen =
        ranked.slice(4).find((c) => !provenOfflineLogins.has(c.login.toLowerCase())) ?? null;
    }

    if (!chosen) {
      await this.watcher.stop();
      if (!this.isRunActive(token)) return;
      this.miner.phase = 'waiting_for_campaign';
      this.miner.statusText = `[${campaign.game.displayName}] 후보 채널이 모두 오프라인 상태입니다. 잠시 후 재시도합니다.`;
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
    this.miner.statusText = `${chosen.displayName} 시청 중 · ${drop.name} (${drop.currentMinutesWatched}/${drop.requiredMinutesWatched}분)`;
    this.lastDropProgressKey = `${campaign.id}:${drop.id}`;
    this.lastDropMinutes = drop.currentMinutesWatched;
    this.lastDropProgressAt = Date.now();
    this.miner.stalledCycles = 0;
    this.consecutiveUnhealthyTicks = 0;
    this.scheduleEmit();

    try {
      await this.watcher.watchChannel(chosen);
    } catch (err) {
      if (!this.isRunActive(token)) return;
      this.failedCooldowns.set(
        chosen.login.toLowerCase(),
        Date.now() + CHANNEL_OFFLINE_COOLDOWN_MS,
      );
      this.miner.phase = 'waiting_for_campaign';
      this.miner.statusText = `${chosen.displayName} 방송 창 로드 실패. 잠시 후 재시도합니다.`;
      this.addLog('warn', `시청 창 로드 실패 (${chosen.displayName}): ${String(err)}`);
      this.scheduleEmit();
      this.armWaitingTimer(token);
    }
  }

  updateSettings(partial: Partial<AppSettings>): AppSettings {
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

    if (enabled && this.isLoggedIn) {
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

    // Ensure all current campaigns are included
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
    this.runToken += 1;
    this.clearTimers();
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    this.failedCooldowns.clear();
    this.claimBackoff.clear();
    this.watcher.destroy();
    this.syncService.destroy();
  }
}
