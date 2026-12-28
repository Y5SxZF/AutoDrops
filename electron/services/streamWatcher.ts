import type { LiveChannel, WatcherStatus } from '../../shared/types';
import {
  type DropSessionInfo,
  TwitchAuthError,
  TwitchHeadlessClient,
} from './twitchHeadlessClient';

const HLS_INTERVAL_MS = 20_000;
const BEACON_INTERVAL_MS = 59_000;
const SESSION_INTERVAL_MS = 30_000;
const VARIANT_REFRESH_MS = 15 * 60_000;
const LOOP_TICK_MS = 2_000;

export interface StreamWatcherCallbacks {
  getToken: () => string | null;
  getUserId: () => string | null;
  ensureFreshToken: (force: boolean, failedToken?: string | null) => Promise<boolean>;
  onStatusChange: (status: WatcherStatus) => void;
  onSessionProgress: (session: DropSessionInfo, channel: LiveChannel) => void;
  onLog: (level: 'info' | 'success' | 'warn' | 'error', msg: string) => void;
}

export function createEmptyWatcherStatus(): WatcherStatus {
  return {
    active: false,
    channelId: null,
    streamId: null,
    channelLogin: null,
    channelDisplayName: null,
    streamTitle: null,
    viewersCount: 0,
    gameId: null,
    gameName: null,
    startedAt: null,
    hlsHeartbeatAt: null,
    hlsStatus: null,
    beaconHeartbeatAt: null,
    beaconStatus: null,
  };
}

export class StreamWatcherService {
  private readonly client: TwitchHeadlessClient;
  private readonly cb: StreamWatcherCallbacks;

  private status: WatcherStatus = createEmptyWatcherStatus();
  private activeChannel: LiveChannel | null = null;
  private timer: NodeJS.Timeout | null = null;
  private tickBusy = false;
  private watchToken = 0;

  private variantUrl: string | null = null;
  private variantFetchedAt = 0;
  private lastHlsAt = 0;
  private lastBeaconAt = 0;
  private lastSessionAt = 0;

  constructor(client: TwitchHeadlessClient, callbacks: StreamWatcherCallbacks) {
    this.client = client;
    this.cb = callbacks;
  }

  getStatus(): WatcherStatus {
    return { ...this.status };
  }

  getActiveChannel(): LiveChannel | null {
    return this.activeChannel ? { ...this.activeChannel } : null;
  }

  private emit(): void {
    this.cb.onStatusChange(this.getStatus());
  }

  watchChannel(channel: LiveChannel): void {
    this.watchToken += 1;
    this.activeChannel = { ...channel };
    this.variantUrl = null;
    this.variantFetchedAt = 0;
    this.lastHlsAt = 0;
    this.lastBeaconAt = 0;
    this.lastSessionAt = 0;

    this.status = {
      active: true,
      channelId: channel.id,
      streamId: channel.streamId ?? null,
      channelLogin: channel.login,
      channelDisplayName: channel.displayName,
      streamTitle: channel.title,
      viewersCount: channel.viewersCount,
      gameId: channel.gameId,
      gameName: channel.gameName,
      startedAt: new Date().toISOString(),
      hlsHeartbeatAt: null,
      hlsStatus: null,
      beaconHeartbeatAt: null,
      beaconStatus: null,
    };
    this.emit();
    this.ensureLoop();
    void this.runTick(this.watchToken);
  }

  updateChannelMetadata(channel: LiveChannel): void {
    if (!this.status.active || !this.activeChannel) return;
    if (this.activeChannel.login !== channel.login) return;
    this.activeChannel = {
      ...channel,
      fromDropsDirectory: this.activeChannel.fromDropsDirectory || channel.fromDropsDirectory,
    };
    this.status.channelId = channel.id;
    this.status.streamId = channel.streamId ?? this.status.streamId;
    this.status.viewersCount = channel.viewersCount;
    this.status.streamTitle = channel.title;
    this.status.gameId = channel.gameId;
    this.status.gameName = channel.gameName;
    this.emit();
  }

  stop(): void {
    this.watchToken += 1;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.activeChannel = null;
    this.variantUrl = null;
    this.variantFetchedAt = 0;
    this.status = createEmptyWatcherStatus();
    this.emit();
  }

  destroy(): void {
    this.stop();
  }

  private ensureLoop(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runTick(this.watchToken);
    }, LOOP_TICK_MS);
  }

  private async fetchVariantWithRefresh(login: string): Promise<string | null> {
    await this.cb.ensureFreshToken(false);
    let token = this.cb.getToken();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await this.client.fetchHlsVariantUrl(login, token);
      } catch (err) {
        if (err instanceof TwitchAuthError && attempt === 0) {
          const refreshed = await this.cb.ensureFreshToken(true, token);
          if (refreshed) {
            token = this.cb.getToken();
            continue;
          }
        }
        throw err;
      }
    }
    return null;
  }

  private async runTick(tokenId: number): Promise<void> {
    if (this.tickBusy) return;
    if (tokenId !== this.watchToken || !this.activeChannel || !this.status.active) return;

    this.tickBusy = true;
    const ch = this.activeChannel;
    const now = Date.now();
    try {
      // 1) Multi-chunk 160p30 HLS HEAD heartbeat (every 20s)
      if (now - this.lastHlsAt >= HLS_INTERVAL_MS) {
        this.lastHlsAt = now;
        try {
          if (!this.variantUrl || now - this.variantFetchedAt >= VARIANT_REFRESH_MS) {
            const vUrl = await this.fetchVariantWithRefresh(ch.login);
            if (tokenId !== this.watchToken) return;
            if (vUrl) {
              this.variantUrl = vUrl;
              this.variantFetchedAt = now;
            } else {
              this.variantUrl = null;
              this.status.hlsStatus = 'NO_STREAM';
              this.cb.onLog('warn', `HLS 재생목록을 가져오지 못했습니다 (${ch.login})`);
              this.emit();
            }
          }
          if (this.variantUrl) {
            let res = await this.client.sendHlsHeadHeartbeat(this.variantUrl);
            if (tokenId !== this.watchToken) return;
            if (!res.ok) {
              const vUrl = await this.fetchVariantWithRefresh(ch.login);
              if (tokenId !== this.watchToken) return;
              if (vUrl) {
                this.variantUrl = vUrl;
                this.variantFetchedAt = now;
                res = await this.client.sendHlsHeadHeartbeat(this.variantUrl);
                if (tokenId !== this.watchToken) return;
              } else {
                this.variantUrl = null;
              }
            }
            if (res.ok) {
              this.status.hlsHeartbeatAt = new Date().toISOString();
            }
            this.status.hlsStatus =
              res.totalCount > 0
                ? `HTTP ${res.status || 0} (${res.okCount}/${res.totalCount})`
                : res.status
                  ? `HTTP ${res.status}`
                  : 'FAIL';
            this.emit();
          }
        } catch (err) {
          if (tokenId !== this.watchToken) return;
          this.variantUrl = null;
          this.status.hlsStatus = 'ERR';
          this.cb.onLog('warn', `HLS HEAD 하트비트 오류: ${String(err)}`);
          this.emit();
        }
      }

      if (tokenId !== this.watchToken) return;

      // 2) Full minute-watched telemetry: GQL sendSpadeEvents + beacon.twitch.tv/track (every 59s)
      if (now - this.lastBeaconAt >= BEACON_INTERVAL_MS) {
        this.lastBeaconAt = now;
        const userId = this.cb.getUserId();
        const streamId = ch.streamId ?? '';
        const broadcasterId = ch.id;
        if (!userId || !streamId || !broadcasterId) {
          this.status.beaconStatus = 'NO_IDS';
          this.cb.onLog('warn', `Beacon 전송 생략: 필수 ID 누락 (${ch.login})`);
          this.emit();
        } else {
          try {
            await this.cb.ensureFreshToken(false);
            const authToken = this.cb.getToken();
            const res = await this.client.sendMinuteWatchedBeacon({
              login: ch.login,
              streamId,
              broadcasterId,
              userId,
              gameName: ch.gameName,
              gameId: ch.gameId,
              token: authToken,
            });
            if (tokenId !== this.watchToken) return;
            if (res.ok) {
              this.status.beaconHeartbeatAt = new Date().toISOString();
            } else {
              this.cb.onLog(
                'warn',
                `Beacon 전송 응답 비정상: ${res.label} (HTTP ${res.status})`,
              );
            }
            this.status.beaconStatus = res.label || `HTTP ${res.status}`;
            this.emit();
          } catch (err) {
            if (tokenId !== this.watchToken) return;
            if (err instanceof TwitchAuthError) {
              await this.cb.ensureFreshToken(true, this.cb.getToken());
            } else {
              this.status.beaconStatus = 'ERR';
              this.cb.onLog('warn', `Beacon 하트비트 오류: ${String(err)}`);
              this.emit();
            }
          }
        }
      }

      if (tokenId !== this.watchToken) return;

      // 3) Real-time dropCurrentSession poll (every 30s)
      if (now - this.lastSessionAt >= SESSION_INTERVAL_MS) {
        this.lastSessionAt = now;
        try {
          const authToken = this.cb.getToken();
          if (authToken && ch.id) {
            const session = await this.client.fetchCurrentDropSession(authToken, ch.id);
            if (tokenId !== this.watchToken) return;
            if (session) {
              this.cb.onSessionProgress(session, ch);
            }
          }
        } catch (err) {
          if (err instanceof TwitchAuthError) {
            await this.cb.ensureFreshToken(true, this.cb.getToken());
          }
        }
      }
    } finally {
      this.tickBusy = false;
    }
  }
}
