import { BrowserWindow, session } from 'electron';
import type {
  AppSettings,
  ClaimResult,
  DropCampaign,
  GameEventDrop,
  TwitchUser,
} from '../../shared/types';
import {
  applyClaimedOverrides,
  extractGqlResponsesFromPayload,
  isAllowedTwitchNavigationUrl,
  isExactOrigin,
  isTwitchGqlUrl,
  mergeCampaignSources,
  selectCampaignsNeedingDetails,
  TWITCH_ORIGIN,
} from './dropLogic';
import {
  CAMPAIGN_DETAILS_QUERY,
  CLAIM_DROP_MUTATION,
  INVENTORY_QUERY,
  TWITCH_GQL_ENDPOINT,
  TWITCH_PUBLIC_CLIENT_ID,
} from './twitchGql';

const TWITCH_PARTITION = 'persist:twitch';
const GQL_TIMEOUT_MS = 15_000;
const TRACKED_REQUEST_TTL_MS = 60_000;
const TRACKED_REQUEST_MAX = 200;

interface CapturedHeaders {
  'Client-Id'?: string;
  'Client-Integrity'?: string;
  'X-Device-Id'?: string;
  'Client-Version'?: string;
  'Client-Session-Id'?: string;
  Authorization?: string;
}

interface TrackedRequest {
  postData?: string;
  ts: number;
}

interface GqlCallResult {
  status: number;
  json: any;
  parseError?: string;
}

interface ClaimMutationObservation {
  status: string;
  dropInstanceID: string | null;
  ts: number;
}

export interface ClaimDropMeta {
  dropName?: string;
  dropId?: string;
  campaignId?: string;
}

export type DetailPrioritySettings = Pick<
  AppSettings,
  | 'enabledCampaignIds'
  | 'disabledCampaignIds'
  | 'campaignPriorityOrder'
  | 'enabledGameNames'
  | 'tarkovWatchlistAutoStart'
>;

export interface SyncBundle {
  user: TwitchUser | null;
  campaigns: DropCampaign[];
  gameEventDrops: GameEventDrop[];
}

type LogFn = (level: 'info' | 'success' | 'warn' | 'error', msg: string) => void;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (val) => {
        if (timer) clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function hasIntegrityError(res: GqlCallResult | null | undefined): boolean {
  if (!res?.json?.errors) return false;
  return JSON.stringify(res.json.errors).includes('IntegrityCheckFailed');
}

function extractClaimInstanceIdsFromPostData(postData?: string): string[] {
  if (!postData) return [];
  try {
    const parsed = JSON.parse(postData);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const ids: string[] = [];
    for (const item of items) {
      const id = item?.variables?.input?.dropInstanceID;
      if (typeof id === 'string' && id.length > 0) ids.push(id);
    }
    return ids;
  } catch {
    return [];
  }
}

export class TwitchSyncService {
  private loginWindow: BrowserWindow | null = null;
  private syncWindow: BrowserWindow | null = null;
  private debuggerAttached = false;
  private debuggerListenersBound = new WeakSet<Electron.WebContents>();
  private trackedRequests = new Map<string, TrackedRequest>();
  private capturedHeaders: CapturedHeaders = {};
  private persistedHashes = new Map<string, string>();
  private currentUser: TwitchUser | null = null;
  private authToken: string | null = null;
  private sessionEpoch = 0;

  private lastDashboardCampaigns: any[] = [];
  private lastInventoryInProgress: any[] = [];
  private lastGameEventDrops: GameEventDrop[] = [];
  private lastDetailCampaigns = new Map<string, any>();
  private claimedDropIds = new Set<string>();
  private claimedInstanceIds = new Set<string>();
  private claimMutationObservations: ClaimMutationObservation[] = [];

  private gotInventoryFromCdpInCycle = false;
  private waiters: Array<{
    predicate: (opNames: Set<string>) => boolean;
    resolve: () => void;
  }> = [];
  private seenOpsInCycle = new Set<string>();
  private syncLock: Promise<unknown> = Promise.resolve();
  private readonly log: LogFn;

  constructor(log: LogFn) {
    this.log = log;
  }

  getSession(): Electron.Session {
    const ses = session.fromPartition(TWITCH_PARTITION);
    const ua = ses.getUserAgent();
    if (/Electron|AutoDrops/i.test(ua)) {
      const cleanUa = ua
        .replace(/\s*Electron\/[^\s]+/gi, '')
        .replace(/\s*AutoDrops\/[^\s]+/gi, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
      ses.setUserAgent(cleanUa);
    }
    return ses;
  }

  getCurrentUser(): TwitchUser | null {
    return this.currentUser;
  }

  markDropsClaimed(
    items: Array<{ dropId?: string; campaignId?: string; dropInstanceID?: string | null }>,
  ): void {
    for (const item of items) {
      if (item.dropId) {
        if (item.campaignId) {
          this.claimedDropIds.add(`${item.campaignId}:${item.dropId}`);
        } else {
          this.claimedDropIds.add(item.dropId);
        }
      }
      if (item.dropInstanceID) {
        this.claimedInstanceIds.add(item.dropInstanceID);
      }
    }
  }

  private markDropClaimedInCaches(
    dropInstanceID: string | null,
    dropId?: string,
    campaignId?: string,
  ): void {
    if (dropInstanceID) this.claimedInstanceIds.add(dropInstanceID);
    if (dropId && campaignId) {
      this.claimedDropIds.add(`${campaignId}:${dropId}`);
    } else if (dropId) {
      this.claimedDropIds.add(dropId);
    }

    const patchCampaignList = (rawCamp: any) => {
      if (!rawCamp || !Array.isArray(rawCamp.timeBasedDrops)) return;
      if (campaignId && String(rawCamp.id ?? '') !== campaignId) return;
      for (const rawDrop of rawCamp.timeBasedDrops) {
        const matchId = dropId && String(rawDrop?.id ?? '') === dropId;
        const matchInstance =
          dropInstanceID && String(rawDrop?.self?.dropInstanceID ?? '') === dropInstanceID;
        if (matchId || matchInstance) {
          if (!rawDrop.self || typeof rawDrop.self !== 'object') {
            rawDrop.self = {};
          }
          rawDrop.self.isClaimed = true;
        }
      }
    };

    for (const c of this.lastInventoryInProgress) patchCampaignList(c);
    for (const c of this.lastDetailCampaigns.values()) patchCampaignList(c);
  }

  private buildMergedCampaigns(
    publicFallbackCampaigns: any[],
    priorityOrder: string[],
  ): DropCampaign[] {
    const merged = mergeCampaignSources(
      this.lastDashboardCampaigns,
      this.lastInventoryInProgress,
      Array.from(this.lastDetailCampaigns.values()),
      publicFallbackCampaigns,
      priorityOrder,
    );
    return applyClaimedOverrides(merged, this.claimedDropIds, this.claimedInstanceIds);
  }

  private pruneDetailCache(publicFallbackCampaigns: any[]): void {
    const activeIds = new Set<string>();
    for (const c of this.lastDashboardCampaigns) {
      if (c?.id) activeIds.add(String(c.id));
    }
    for (const c of this.lastInventoryInProgress) {
      if (c?.id) activeIds.add(String(c.id));
    }
    for (const c of publicFallbackCampaigns) {
      if (c?.id) activeIds.add(String(c.id));
    }
    if (activeIds.size === 0) return;
    for (const id of Array.from(this.lastDetailCampaigns.keys())) {
      if (!activeIds.has(id)) {
        this.lastDetailCampaigns.delete(id);
      }
    }
  }

  private pruneTrackedRequests(nowMs = Date.now()): void {
    for (const [reqId, req] of this.trackedRequests.entries()) {
      if (nowMs - req.ts > TRACKED_REQUEST_TTL_MS) {
        this.trackedRequests.delete(reqId);
      }
    }
    if (this.trackedRequests.size > TRACKED_REQUEST_MAX) {
      const excess = this.trackedRequests.size - TRACKED_REQUEST_MAX;
      let removed = 0;
      for (const key of this.trackedRequests.keys()) {
        this.trackedRequests.delete(key);
        removed += 1;
        if (removed >= excess) break;
      }
    }
  }

  private clearWaiters(): void {
    const pending = this.waiters;
    this.waiters = [];
    for (const w of pending) {
      w.resolve();
    }
  }

  async hasAuthCookie(): Promise<boolean> {
    const ses = this.getSession();
    const cookies = await ses.cookies.get({ url: TWITCH_ORIGIN, name: 'auth-token' });
    if (cookies.length > 0 && cookies[0].value) {
      this.authToken = cookies[0].value;
      await this.readTwilightUserCookie();
      return true;
    }
    this.authToken = null;
    this.currentUser = null;
    return false;
  }

  private async readTwilightUserCookie(): Promise<TwitchUser | null> {
    try {
      const ses = this.getSession();
      const cookies = await ses.cookies.get({ url: TWITCH_ORIGIN, name: 'twilight-user' });
      if (cookies.length === 0 || !cookies[0].value) return this.currentUser;
      const decoded = decodeURIComponent(cookies[0].value);
      const parsed = JSON.parse(decoded);
      if (parsed?.id && parsed?.login) {
        this.currentUser = {
          id: String(parsed.id),
          login: String(parsed.login),
          displayName: String(parsed.displayName ?? parsed.login),
          avatarUrl: this.currentUser?.avatarUrl ?? '',
        };
      }
    } catch {
      // Ignore malformed cookie
    }
    return this.currentUser;
  }

  async openLoginWindow(): Promise<{ ok: boolean; message?: string }> {
    if (this.loginWindow && !this.loginWindow.isDestroyed()) {
      this.loginWindow.focus();
      return { ok: false, message: '로그인 창이 이미 열려 있습니다.' };
    }

    this.getSession();

    return new Promise((resolve) => {
      let settled = false;
      let pollTimer: NodeJS.Timeout | null = null;

      const finish = (result: { ok: boolean; message?: string }) => {
        if (settled) return;
        settled = true;
        if (pollTimer) clearInterval(pollTimer);
        if (this.loginWindow && !this.loginWindow.isDestroyed()) {
          this.loginWindow.close();
        }
        this.loginWindow = null;
        resolve(result);
      };

      const win = new BrowserWindow({
        width: 520,
        height: 760,
        title: 'Twitch 로그인 — AutoDrops',
        backgroundColor: '#0e0e10',
        autoHideMenuBar: true,
        webPreferences: {
          partition: TWITCH_PARTITION,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });
      this.loginWindow = win;

      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', (e, url) => {
        if (!isAllowedTwitchNavigationUrl(url)) {
          e.preventDefault();
        }
      });

      const checkAuth = async () => {
        if (settled || win.isDestroyed()) return;
        const url = win.webContents.getURL();
        const onAuthFlow = /\/(login|signup|two-factor|verify|passport)/i.test(url);
        const hasCookie = await this.hasAuthCookie();
        if (hasCookie && !onAuthFlow && isExactOrigin(url, TWITCH_ORIGIN)) {
          await this.readTwilightUserCookie();
          if (settled || win.isDestroyed()) return;
          this.log(
            'success',
            `Twitch 계정 로그인 완료: ${this.currentUser?.displayName ?? '연결됨'}`,
          );
          finish({ ok: true });
        }
      };

      win.webContents.on('did-navigate', () => {
        void checkAuth();
      });
      win.webContents.on('did-navigate-in-page', () => {
        void checkAuth();
      });
      pollTimer = setInterval(() => {
        void checkAuth();
      }, 900);

      win.on('closed', () => {
        if (pollTimer) clearInterval(pollTimer);
        this.loginWindow = null;
        if (!settled) {
          void this.hasAuthCookie().then((hasCookie) => {
            finish(
              hasCookie
                ? { ok: true }
                : { ok: false, message: '로그인이 취소되었습니다.' },
            );
          });
        }
      });

      void win.loadURL('https://www.twitch.tv/login');
    });
  }

  async logout(): Promise<void> {
    this.sessionEpoch += 1;
    this.clearWaiters();

    await this.withLock(async () => {
      const ses = this.getSession();
      // Clear entire dedicated persist:twitch partition (passport.twitch.tv, id.twitch.tv, www.twitch.tv)
      await ses.clearStorageData({
        storages: ['cookies', 'localstorage', 'indexdb', 'cachestorage'],
      });
      this.authToken = null;
      this.currentUser = null;
      this.capturedHeaders = {};
      this.persistedHashes.clear();
      this.trackedRequests.clear();
      this.lastDashboardCampaigns = [];
      this.lastInventoryInProgress = [];
      this.lastGameEventDrops = [];
      this.lastDetailCampaigns.clear();
      this.claimedDropIds.clear();
      this.claimedInstanceIds.clear();
      this.claimMutationObservations = [];
      this.clearWaiters();
      await this.unloadSyncWindow();
      this.log('info', 'Twitch 계정에서 로그아웃되었습니다.');
    });
  }

  private ensureSyncWindow(): BrowserWindow {
    if (this.syncWindow && !this.syncWindow.isDestroyed()) {
      if (!this.debuggerAttached || !this.syncWindow.webContents.debugger.isAttached()) {
        this.debuggerAttached = false;
        this.attachDebugger(this.syncWindow);
      }
      return this.syncWindow;
    }

    this.getSession();
    const win = new BrowserWindow({
      width: 1180,
      height: 800,
      show: false,
      webPreferences: {
        partition: TWITCH_PARTITION,
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    win.webContents.setAudioMuted(true);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e, url) => {
      if (!isAllowedTwitchNavigationUrl(url)) {
        e.preventDefault();
      }
    });
    win.webContents.on('did-start-navigation', (_e, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) {
        this.trackedRequests.clear();
      }
    });

    this.syncWindow = win;
    this.debuggerAttached = false;
    this.attachDebugger(win);
    return win;
  }

  private async loadUrlWithTimeout(
    win: BrowserWindow,
    url: string,
    timeoutMs = 20_000,
  ): Promise<void> {
    try {
      await withTimeout(win.loadURL(url), timeoutMs, `loadURL(${url})`);
    } catch (err) {
      try {
        if (!win.isDestroyed()) win.webContents.stop();
      } catch {
        // Ignore stop error on destroyed window
      }
      throw err;
    }
  }

  private async unloadSyncWindow(): Promise<void> {
    this.trackedRequests.clear();
    if (!this.syncWindow || this.syncWindow.isDestroyed()) return;
    try {
      this.syncWindow.webContents.setBackgroundThrottling(true);
      if (this.syncWindow.webContents.getURL() !== 'about:blank') {
        await this.loadUrlWithTimeout(this.syncWindow, 'about:blank', 5_000);
      }
    } catch {
      // Window may have closed or timed out during unload
    } finally {
      this.trackedRequests.clear();
    }
  }

  private attachDebugger(win: BrowserWindow): void {
    if (this.debuggerAttached && win.webContents.debugger.isAttached()) return;
    try {
      if (!win.webContents.debugger.isAttached()) {
        win.webContents.debugger.attach('1.3');
      }
      this.debuggerAttached = true;
    } catch (err) {
      this.log('warn', `CDP 디버거 연결 경고: ${String(err)}`);
      return;
    }

    if (!this.debuggerListenersBound.has(win.webContents)) {
      this.debuggerListenersBound.add(win.webContents);

      win.webContents.debugger.on('detach', () => {
        this.debuggerAttached = false;
        this.trackedRequests.clear();
      });

      win.webContents.debugger.on('message', (_event, method, params) => {
        if (method === 'Network.requestWillBeSent') {
          const reqUrl = String(params?.request?.url ?? '');
          if (!isTwitchGqlUrl(reqUrl)) return;
          const headers: Record<string, string> = params?.request?.headers ?? {};
          const postData: string | undefined = params?.request?.postData;
          this.captureHeadersAndHashes(headers, postData);
          const now = Date.now();
          this.pruneTrackedRequests(now);
          this.trackedRequests.set(String(params.requestId), {
            postData,
            ts: now,
          });
        } else if (method === 'Network.loadingFinished') {
          const reqId = String(params?.requestId ?? '');
          const tracked = this.trackedRequests.get(reqId);
          if (!tracked) return;
          this.trackedRequests.delete(reqId);
          void this.processGqlResponse(win, reqId, tracked.postData);
        } else if (method === 'Network.loadingFailed') {
          this.trackedRequests.delete(String(params?.requestId ?? ''));
        }
      });
    }

    void win.webContents.debugger
      .sendCommand('Network.enable', {
        maxTotalBufferSize: 20 * 1024 * 1024,
        maxResourceBufferSize: 5 * 1024 * 1024,
      })
      .catch(() => {
        this.debuggerAttached = false;
      });
  }

  private captureHeadersAndHashes(
    rawHeaders: Record<string, string>,
    postData?: string,
  ): void {
    const lower: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (typeof v === 'string') lower[k.toLowerCase()] = v;
    }
    if (lower['client-id']) this.capturedHeaders['Client-Id'] = lower['client-id'];
    if (lower['client-integrity']) {
      this.capturedHeaders['Client-Integrity'] = lower['client-integrity'];
    }
    if (lower['x-device-id']) this.capturedHeaders['X-Device-Id'] = lower['x-device-id'];
    if (lower['client-version']) {
      this.capturedHeaders['Client-Version'] = lower['client-version'];
    }
    if (lower['client-session-id']) {
      this.capturedHeaders['Client-Session-Id'] = lower['client-session-id'];
    }
    if (lower['authorization']) {
      this.capturedHeaders.Authorization = lower['authorization'];
    }

    if (postData) {
      try {
        const parsed = JSON.parse(postData);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of list) {
          const opName = item?.operationName;
          const hash = item?.extensions?.persistedQuery?.sha256Hash;
          if (typeof opName === 'string' && typeof hash === 'string') {
            this.persistedHashes.set(opName, hash);
          }
        }
      } catch {
        // Ignore non-JSON body
      }
    }
  }

  private async processGqlResponse(
    win: BrowserWindow,
    requestId: string,
    postData?: string,
  ): Promise<void> {
    if (win.isDestroyed()) return;
    const epochAtStart = this.sessionEpoch;
    try {
      const bodyResult = (await win.webContents.debugger.sendCommand(
        'Network.getResponseBody',
        { requestId },
      )) as { body?: string; base64Encoded?: boolean };
      if (!bodyResult?.body || epochAtStart !== this.sessionEpoch) return;

      const text = bodyResult.base64Encoded
        ? Buffer.from(bodyResult.body, 'base64').toString('utf8')
        : bodyResult.body;
      const payload = JSON.parse(text);
      const extracted = extractGqlResponsesFromPayload(payload);

      if (extracted.user) {
        this.currentUser = {
          ...extracted.user,
          avatarUrl: extracted.user.avatarUrl || this.currentUser?.avatarUrl || '',
        };
      }
      if (extracted.hasDashboard) {
        this.lastDashboardCampaigns = extracted.dashboardCampaigns;
        this.seenOpsInCycle.add('ViewerDropsDashboard');
      }
      if (extracted.hasInventory) {
        this.lastInventoryInProgress = extracted.inventoryInProgress;
        this.gotInventoryFromCdpInCycle = true;
        this.seenOpsInCycle.add('Inventory');
      }
      if (extracted.hasGameEventDrops) {
        this.lastGameEventDrops = extracted.gameEventDrops;
        this.seenOpsInCycle.add('Inventory');
      }
      if (extracted.detailCampaigns.length > 0) {
        for (const c of extracted.detailCampaigns) {
          if (c?.id) this.lastDetailCampaigns.set(String(c.id), c);
        }
        this.seenOpsInCycle.add('DropCampaignDetails');
      }

      // Observe claimDropRewards responses for verified UI fallback
      const items = Array.isArray(payload) ? payload : [payload];
      const reqIds = extractClaimInstanceIdsFromPostData(postData);
      items.forEach((item, idx) => {
        const status = item?.data?.claimDropRewards?.status;
        if (typeof status === 'string' && status.length > 0) {
          this.claimMutationObservations.push({
            status,
            dropInstanceID: reqIds[idx] ?? reqIds[0] ?? null,
            ts: Date.now(),
          });
          if (this.claimMutationObservations.length > 20) {
            this.claimMutationObservations = this.claimMutationObservations.slice(-20);
          }
        }
      });

      // Fallback op-name marker from postData in case Twitch omitted a field
      if (postData) {
        if (postData.includes('ViewerDropsDashboard')) {
          this.seenOpsInCycle.add('ViewerDropsDashboard');
        }
        if (postData.includes('"Inventory"')) {
          this.seenOpsInCycle.add('Inventory');
        }
      }

      const remaining: typeof this.waiters = [];
      for (const w of this.waiters) {
        if (w.predicate(this.seenOpsInCycle)) w.resolve();
        else remaining.push(w);
      }
      this.waiters = remaining;
    } catch {
      // Response body may be evicted or aborted
    }
  }

  private waitForOp(opName: string, timeoutMs = 12_000): Promise<void> {
    if (this.seenOpsInCycle.has(opName)) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        resolve();
      }, timeoutMs);
      const waiter = {
        predicate: (ops: Set<string>) => ops.has(opName),
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      this.waiters.push(waiter);
    });
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.syncLock.then(fn, fn);
    this.syncLock = next.catch(() => undefined);
    return next;
  }

  private buildInPageHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Client-Id': this.capturedHeaders['Client-Id'] ?? TWITCH_PUBLIC_CLIENT_ID,
    };
    if (this.capturedHeaders.Authorization) {
      headers.Authorization = this.capturedHeaders.Authorization;
    } else if (this.authToken) {
      headers.Authorization = `OAuth ${this.authToken}`;
    }
    if (this.capturedHeaders['Client-Integrity']) {
      headers['Client-Integrity'] = this.capturedHeaders['Client-Integrity'];
    }
    if (this.capturedHeaders['X-Device-Id']) {
      headers['X-Device-Id'] = this.capturedHeaders['X-Device-Id'];
    }
    if (this.capturedHeaders['Client-Version']) {
      headers['Client-Version'] = this.capturedHeaders['Client-Version'];
    }
    if (this.capturedHeaders['Client-Session-Id']) {
      headers['Client-Session-Id'] = this.capturedHeaders['Client-Session-Id'];
    }
    return headers;
  }

  private async runGqlViaMainFetch(
    body: Record<string, unknown>,
    timeoutMs = GQL_TIMEOUT_MS,
  ): Promise<GqlCallResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {
        ...this.buildInPageHeaders(),
        Origin: TWITCH_ORIGIN,
        Referer: `${TWITCH_ORIGIN}/`,
        'User-Agent': this.getSession().getUserAgent(),
      };
      const res = await fetch(TWITCH_GQL_ENDPOINT, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      let json: any = null;
      let parseError: string | undefined;
      try {
        json = text ? JSON.parse(text) : null;
      } catch (err) {
        parseError = String(err);
      }
      return { status: res.status, json, parseError };
    } finally {
      clearTimeout(timer);
    }
  }

  private async runGqlInSyncWindow(
    body: Record<string, unknown>,
    timeoutMs = GQL_TIMEOUT_MS,
  ): Promise<GqlCallResult> {
    const win = this.ensureSyncWindow();
    win.webContents.setBackgroundThrottling(false);

    if (!isExactOrigin(win.webContents.getURL(), TWITCH_ORIGIN)) {
      this.seenOpsInCycle.clear();
      const invWait = this.waitForOp('Inventory', 10_000);
      await this.loadUrlWithTimeout(win, 'https://www.twitch.tv/drops/inventory');
      await invWait;
      await sleep(800);
    }

    // Re-verify exact origin before injecting OAuth token / Client-Integrity
    if (!isExactOrigin(win.webContents.getURL(), TWITCH_ORIGIN)) {
      throw new Error('syncWindow is not on https://www.twitch.tv');
    }

    const headers = this.buildInPageHeaders();
    const script = `(async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), ${timeoutMs});
      try {
        const res = await fetch(${JSON.stringify(TWITCH_GQL_ENDPOINT)}, {
          method: 'POST',
          headers: ${JSON.stringify(headers)},
          body: ${JSON.stringify(JSON.stringify(body))},
          signal: controller.signal
        });
        const text = await res.text();
        let json = null;
        let parseError = undefined;
        try {
          json = text ? JSON.parse(text) : null;
        } catch (e) {
          parseError = String(e);
        }
        return { status: res.status, json, parseError };
      } finally {
        clearTimeout(timer);
      }
    })()`;

    return await withTimeout(
      win.webContents.executeJavaScript(script, true) as Promise<GqlCallResult>,
      timeoutMs + 3_000,
      'runGqlInSyncWindow',
    );
  }

  async syncAll(
    priorityOrder: string[] = [],
    publicFallbackCampaigns: any[] = [],
    detailSettings?: DetailPrioritySettings,
  ): Promise<SyncBundle> {
    const epochAtStart = this.sessionEpoch;
    return this.withLock(async () => {
      if (epochAtStart !== this.sessionEpoch || !(await this.hasAuthCookie())) {
        return {
          user: null,
          campaigns: mergeCampaignSources([], [], [], publicFallbackCampaigns, priorityOrder),
          gameEventDrops: [],
        };
      }

      const win = this.ensureSyncWindow();
      win.webContents.setBackgroundThrottling(false);

      try {
        // 1) Load campaigns dashboard to capture ViewerDropsDashboard + live Client-Integrity
        this.seenOpsInCycle.clear();
        const dashWait = this.waitForOp('ViewerDropsDashboard', 12_000);
        await this.loadUrlWithTimeout(win, 'https://www.twitch.tv/drops/campaigns');
        await dashWait;
        await sleep(900);
        if (epochAtStart !== this.sessionEpoch) {
          return { user: null, campaigns: [], gameEventDrops: [] };
        }

        // 2) Load inventory to capture Inventory + in-progress drops + gameEventDrops
        this.seenOpsInCycle.clear();
        this.gotInventoryFromCdpInCycle = false;
        const invWait = this.waitForOp('Inventory', 12_000);
        await this.loadUrlWithTimeout(win, 'https://www.twitch.tv/drops/inventory');
        await invWait;
        await sleep(900);
        if (epochAtStart !== this.sessionEpoch) {
          return { user: null, campaigns: [], gameEventDrops: [] };
        }

        // 3) Supplement user profile avatar + inventory ONLY if CDP didn't already populate both
        if (!this.gotInventoryFromCdpInCycle || !this.currentUser?.avatarUrl) {
          try {
            const invRes = await this.runGqlInSyncWindow({ query: INVENTORY_QUERY });
            if (epochAtStart === this.sessionEpoch && invRes?.json?.data?.currentUser) {
              const extracted = extractGqlResponsesFromPayload(invRes.json);
              if (extracted.user) {
                this.currentUser = {
                  ...extracted.user,
                  avatarUrl: extracted.user.avatarUrl || this.currentUser?.avatarUrl || '',
                };
              }
              if (extracted.hasInventory) {
                this.lastInventoryInProgress = extracted.inventoryInProgress;
              }
              if (extracted.hasGameEventDrops) {
                this.lastGameEventDrops = extracted.gameEventDrops;
              }
            }
          } catch {
            // Captured CDP inventory remains primary
          }
        }

        // Prune stale cached details to currently known active/in-progress/public campaigns
        this.pruneDetailCache(publicFallbackCampaigns);

        // 4) Fetch full DropCampaignDetails prioritizing user-enabled / priority-ordered campaigns
        const mergedInitial = this.buildMergedCampaigns(
          publicFallbackCampaigns,
          priorityOrder,
        );

        const needDetails = selectCampaignsNeedingDetails(
          mergedInitial,
          new Set(this.lastDetailCampaigns.keys()),
          detailSettings,
          12,
        );

        const login = this.currentUser?.login;
        if (login && needDetails.length > 0 && epochAtStart === this.sessionEpoch) {
          const batchSize = 3;
          for (let i = 0; i < needDetails.length; i += batchSize) {
            if (epochAtStart !== this.sessionEpoch) break;
            const batch = needDetails.slice(i, i + batchSize);
            await Promise.allSettled(
              batch.map(async (c) => {
                const res = await this.runGqlInSyncWindow({
                  query: CAMPAIGN_DETAILS_QUERY,
                  variables: { login, campaignId: c.id },
                });
                const detail = res?.json?.data?.user?.dropCampaign;
                if (epochAtStart === this.sessionEpoch && detail?.id) {
                  this.lastDetailCampaigns.set(String(detail.id), detail);
                }
              }),
            );
          }
        }

        if (epochAtStart !== this.sessionEpoch) {
          return { user: null, campaigns: [], gameEventDrops: [] };
        }

        return {
          user: this.currentUser,
          campaigns: this.buildMergedCampaigns(publicFallbackCampaigns, priorityOrder),
          gameEventDrops: this.lastGameEventDrops,
        };
      } finally {
        await this.unloadSyncWindow();
      }
    });
  }

  async quickSyncInventory(
    priorityOrder: string[] = [],
    publicFallbackCampaigns: any[] = [],
  ): Promise<SyncBundle> {
    const epochAtStart = this.sessionEpoch;
    return this.withLock(async () => {
      if (epochAtStart !== this.sessionEpoch || !(await this.hasAuthCookie())) {
        return {
          user: null,
          campaigns: mergeCampaignSources([], [], [], publicFallbackCampaigns, priorityOrder),
          gameEventDrops: [],
        };
      }

      let refreshed = false;
      // Fast path: main-process fetch with captured headers avoids keeping Twitch SPA loaded in RAM
      try {
        const invRes = await this.runGqlViaMainFetch({ query: INVENTORY_QUERY });
        if (
          epochAtStart === this.sessionEpoch &&
          !hasIntegrityError(invRes) &&
          invRes?.json?.data?.currentUser
        ) {
          const extracted = extractGqlResponsesFromPayload(invRes.json);
          if (extracted.user) {
            this.currentUser = {
              ...extracted.user,
              avatarUrl: extracted.user.avatarUrl || this.currentUser?.avatarUrl || '',
            };
          }
          if (extracted.hasInventory) {
            this.lastInventoryInProgress = extracted.inventoryInProgress;
          }
          if (extracted.hasGameEventDrops) {
            this.lastGameEventDrops = extracted.gameEventDrops;
          }
          refreshed = true;
        }
      } catch {
        refreshed = false;
      }

      // Fallback: transiently load inventory page to refresh Client-Integrity token & capture via CDP
      if (!refreshed && epochAtStart === this.sessionEpoch) {
        try {
          const win = this.ensureSyncWindow();
          win.webContents.setBackgroundThrottling(false);
          this.seenOpsInCycle.clear();
          this.gotInventoryFromCdpInCycle = false;
          const invWait = this.waitForOp('Inventory', 12_000);
          await this.loadUrlWithTimeout(win, 'https://www.twitch.tv/drops/inventory');
          await invWait;
          await sleep(700);

          if (
            epochAtStart === this.sessionEpoch &&
            (!this.gotInventoryFromCdpInCycle || !this.currentUser?.avatarUrl)
          ) {
            const invRes = await this.runGqlInSyncWindow({ query: INVENTORY_QUERY });
            if (epochAtStart === this.sessionEpoch && invRes?.json?.data?.currentUser) {
              const extracted = extractGqlResponsesFromPayload(invRes.json);
              if (extracted.user) {
                this.currentUser = {
                  ...extracted.user,
                  avatarUrl: extracted.user.avatarUrl || this.currentUser?.avatarUrl || '',
                };
              }
              if (extracted.hasInventory) {
                this.lastInventoryInProgress = extracted.inventoryInProgress;
              }
              if (extracted.hasGameEventDrops) {
                this.lastGameEventDrops = extracted.gameEventDrops;
              }
            }
          }
        } finally {
          await this.unloadSyncWindow();
        }
      }

      if (epochAtStart !== this.sessionEpoch) {
        return { user: null, campaigns: [], gameEventDrops: [] };
      }

      return {
        user: this.currentUser,
        campaigns: this.buildMergedCampaigns(publicFallbackCampaigns, priorityOrder),
        gameEventDrops: this.lastGameEventDrops,
      };
    });
  }

  async fetchCampaignDetails(
    campaignId: string,
    priorityOrder: string[] = [],
    publicFallbackCampaigns: any[] = [],
  ): Promise<SyncBundle | null> {
    const epochAtStart = this.sessionEpoch;
    return this.withLock(async () => {
      if (epochAtStart !== this.sessionEpoch || !(await this.hasAuthCookie())) {
        return null;
      }
      const login = this.currentUser?.login;
      if (!login) return null;

      let detail: any = null;
      try {
        const res = await this.runGqlViaMainFetch({
          query: CAMPAIGN_DETAILS_QUERY,
          variables: { login, campaignId },
        });
        if (!hasIntegrityError(res)) {
          detail = res?.json?.data?.user?.dropCampaign ?? null;
        }
      } catch {
        detail = null;
      }

      if (!detail && epochAtStart === this.sessionEpoch) {
        try {
          const res = await this.runGqlInSyncWindow({
            query: CAMPAIGN_DETAILS_QUERY,
            variables: { login, campaignId },
          });
          detail = res?.json?.data?.user?.dropCampaign ?? null;
        } catch {
          detail = null;
        } finally {
          await this.unloadSyncWindow();
        }
      }

      if (epochAtStart !== this.sessionEpoch || !detail?.id) return null;
      this.lastDetailCampaigns.set(String(detail.id), detail);
      return {
        user: this.currentUser,
        campaigns: this.buildMergedCampaigns(publicFallbackCampaigns, priorityOrder),
        gameEventDrops: this.lastGameEventDrops,
      };
    });
  }

  private async verifyClaimViaInventory(
    dropInstanceID: string,
    dropId?: string,
  ): Promise<boolean> {
    try {
      let res = await this.runGqlViaMainFetch({ query: INVENTORY_QUERY });
      if (hasIntegrityError(res) || !res?.json?.data?.currentUser) {
        res = await this.runGqlInSyncWindow({ query: INVENTORY_QUERY });
      }
      const extracted = extractGqlResponsesFromPayload(res?.json);
      if (extracted.hasInventory) {
        this.lastInventoryInProgress = extracted.inventoryInProgress;
      }
      if (extracted.hasGameEventDrops) {
        this.lastGameEventDrops = extracted.gameEventDrops;
      }
      for (const camp of extracted.inventoryInProgress) {
        for (const d of camp?.timeBasedDrops ?? []) {
          const sameInstance = String(d?.self?.dropInstanceID ?? '') === dropInstanceID;
          const sameDrop = Boolean(dropId && String(d?.id ?? '') === dropId);
          if (sameInstance || sameDrop) {
            return Boolean(d?.self?.isClaimed);
          }
        }
      }
    } catch {
      // Verification failed; caller treats as unverified
    }
    return false;
  }

  async claimDrop(dropInstanceID: string, meta?: ClaimDropMeta): Promise<ClaimResult> {
    const epochAtStart = this.sessionEpoch;
    return this.withLock(async () => {
      if (epochAtStart !== this.sessionEpoch || !(await this.hasAuthCookie())) {
        return { ok: false, message: '로그인이 필요합니다.' };
      }

      let usedSyncWindow = false;
      try {
        // Attempt 1: Persisted query (if captured) or raw mutation using live Client-Integrity
        try {
          const buildBody = () => {
            const persistedHash = this.persistedHashes.get('DropsPage_ClaimDropRewards');
            return persistedHash
              ? {
                  operationName: 'DropsPage_ClaimDropRewards',
                  variables: { input: { dropInstanceID } },
                  extensions: { persistedQuery: { version: 1, sha256Hash: persistedHash } },
                }
              : {
                  query: CLAIM_DROP_MUTATION,
                  variables: { input: { dropInstanceID } },
                };
          };

          let res: GqlCallResult;
          if (this.capturedHeaders['Client-Integrity']) {
            res = await this.runGqlViaMainFetch(buildBody());
          } else {
            usedSyncWindow = true;
            res = await this.runGqlInSyncWindow(buildBody());
          }

          let status = res?.json?.data?.claimDropRewards?.status as string | undefined;
          let errText = JSON.stringify(res?.json?.errors ?? []);

          // If integrity expired, reload inventory once to refresh Client-Integrity and retry GQL
          if (!status && hasIntegrityError(res) && epochAtStart === this.sessionEpoch) {
            usedSyncWindow = true;
            const win = this.ensureSyncWindow();
            win.webContents.setBackgroundThrottling(false);
            this.seenOpsInCycle.clear();
            const invWait = this.waitForOp('Inventory', 10_000);
            await this.loadUrlWithTimeout(win, 'https://www.twitch.tv/drops/inventory');
            await invWait;
            await sleep(800);

            res = await this.runGqlInSyncWindow(buildBody());
            status = res?.json?.data?.claimDropRewards?.status as string | undefined;
            errText = JSON.stringify(res?.json?.errors ?? []);
          }

          if (status === 'ELIGIBLE_FOR_ALL') {
            this.markDropClaimedInCaches(dropInstanceID, meta?.dropId, meta?.campaignId);
            return { ok: true, status, message: '드롭스 수령 완료!' };
          }
          if (status === 'DROP_INSTANCE_ALREADY_CLAIMED') {
            this.markDropClaimedInCaches(dropInstanceID, meta?.dropId, meta?.campaignId);
            return {
              ok: true,
              alreadyClaimed: true,
              status,
              message: '이미 수령된 드롭스입니다.',
            };
          }

          this.log(
            'warn',
            `GQL 수령 응답 (${status ?? errText.slice(0, 120)}), UI 자동 클릭 폴백 시도...`,
          );
        } catch (err) {
          this.log('warn', `GQL 수령 예외 (${String(err)}), UI 자동 클릭 폴백 시도...`);
        }

        if (epochAtStart !== this.sessionEpoch) {
          return { ok: false, message: '세션이 변경되었습니다.' };
        }

        // Attempt 2: Verified card-scoped DOM button click on Twitch inventory page
        try {
          usedSyncWindow = true;
          const win = this.ensureSyncWindow();
          win.webContents.setBackgroundThrottling(false);
          const attemptStartTs = Date.now();
          this.seenOpsInCycle.clear();
          const invWait = this.waitForOp('Inventory', 10_000);
          await this.loadUrlWithTimeout(win, 'https://www.twitch.tv/drops/inventory');
          await invWait;
          await sleep(1600);

          if (!isExactOrigin(win.webContents.getURL(), TWITCH_ORIGIN)) {
            return { ok: false, message: '인벤토리 페이지 origin 검증에 실패했습니다.' };
          }

          const dropName = (meta?.dropName ?? '').trim();
          const clickResult = (await withTimeout(
            win.webContents.executeJavaScript(
              `(() => {
                const targetName = ${JSON.stringify(dropName.toLowerCase())};
                const isClaimBtn = (b) => {
                  const testSel = (b.getAttribute('data-test-selector') || '').toLowerCase();
                  if (testSel.includes('claim')) return true;
                  const txt = (b.innerText || b.textContent || '').trim();
                  return /^(지금 받기|받기|claim now|claim)$/i.test(txt);
                };
                const isVisibleEnabled = (b) => {
                  if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
                  const rect = b.getBoundingClientRect();
                  if (rect.width <= 0 || rect.height <= 0) return false;
                  const style = window.getComputedStyle(b);
                  return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
                };

                const buttons = Array.from(document.querySelectorAll('button'))
                  .filter(isClaimBtn)
                  .filter(isVisibleEnabled);

                if (buttons.length === 0) {
                  return { status: 'NOT_FOUND', count: 0 };
                }

                if (targetName) {
                  const matched = [];
                  for (const btn of buttons) {
                    let el = btn.parentElement;
                    for (let depth = 0; depth < 7 && el && el !== document.body; depth += 1) {
                      const innerClaimCount = Array.from(el.querySelectorAll('button'))
                        .filter(isClaimBtn)
                        .filter(isVisibleEnabled).length;
                      if (innerClaimCount > 1) break;
                      const txt = (el.innerText || '').toLowerCase();
                      if (txt.includes(targetName)) {
                        matched.push(btn);
                        break;
                      }
                      el = el.parentElement;
                    }
                  }
                  if (matched.length === 1) {
                    matched[0].click();
                    return { status: 'CLICKED_MATCHED', count: buttons.length };
                  }
                  if (matched.length > 1) {
                    return { status: 'AMBIGUOUS_MATCH', count: matched.length };
                  }
                  if (buttons.length > 1) {
                    return { status: 'AMBIGUOUS_NO_MATCH', count: buttons.length };
                  }
                }

                if (buttons.length === 1) {
                  buttons[0].click();
                  return { status: 'CLICKED_SINGLE', count: 1 };
                }
                return { status: 'AMBIGUOUS_MULTIPLE', count: buttons.length };
              })()`,
              true,
            ) as Promise<{ status: string; count: number }>,
            8_000,
            'claimDropFallback',
          ));

          if (clickResult.status === 'NOT_FOUND') {
            return {
              ok: false,
              message: '드롭스 자동 수령 버튼을 찾지 못했습니다. 인벤토리에서 확인해 주세요.',
            };
          }
          if (clickResult.status.startsWith('AMBIGUOUS')) {
            return {
              ok: false,
              message: `인벤토리에 수령 버튼이 여러 개(${clickResult.count}개) 있어 오수령 방지를 위해 자동 클릭을 중단했습니다.`,
            };
          }

          // Verify claim outcome via CDP claimDropRewards response or inventory re-fetch
          const deadline = Date.now() + 6_000;
          while (Date.now() < deadline) {
            const obs = this.claimMutationObservations.find(
              (o) =>
                o.ts >= attemptStartTs &&
                (!o.dropInstanceID || o.dropInstanceID === dropInstanceID),
            );
            if (obs) {
              if (
                obs.status === 'ELIGIBLE_FOR_ALL' ||
                obs.status === 'DROP_INSTANCE_ALREADY_CLAIMED'
              ) {
                this.markDropClaimedInCaches(dropInstanceID, meta?.dropId, meta?.campaignId);
                return {
                  ok: true,
                  alreadyClaimed: obs.status === 'DROP_INSTANCE_ALREADY_CLAIMED',
                  status: obs.status,
                  message: '인벤토리 자동 클릭 후 수령 응답이 확인되었습니다.',
                };
              }
              return {
                ok: false,
                status: obs.status,
                message: `인벤토리 클릭 후 수령 거절 응답: ${obs.status}`,
              };
            }
            await sleep(300);
          }

          const verifiedClaimed = await this.verifyClaimViaInventory(
            dropInstanceID,
            meta?.dropId,
          );
          if (verifiedClaimed) {
            this.markDropClaimedInCaches(dropInstanceID, meta?.dropId, meta?.campaignId);
            return {
              ok: true,
              status: 'UI_FALLBACK_VERIFIED',
              message: '인벤토리 재조회로 드롭스 수령 완료가 확인되었습니다.',
            };
          }

          return {
            ok: false,
            message:
              '수령 버튼을 클릭했으나 수령 완료가 확인되지 않았습니다. Twitch 인벤토리를 확인해 주세요.',
          };
        } catch (err) {
          return { ok: false, message: `UI 폴백 수령 실패: ${String(err)}` };
        }
      } finally {
        if (usedSyncWindow) {
          await this.unloadSyncWindow();
        }
      }
    });
  }

  destroy(): void {
    this.sessionEpoch += 1;
    this.clearWaiters();
    this.trackedRequests.clear();

    if (this.loginWindow && !this.loginWindow.isDestroyed()) {
      this.loginWindow.destroy();
    }
    this.loginWindow = null;

    if (this.syncWindow && !this.syncWindow.isDestroyed()) {
      try {
        if (this.debuggerAttached && this.syncWindow.webContents.debugger.isAttached()) {
          this.syncWindow.webContents.debugger.detach();
        }
      } catch {
        // Ignore
      }
      this.syncWindow.destroy();
    }
    this.syncWindow = null;
  }
}
