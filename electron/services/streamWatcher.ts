import { BrowserWindow } from 'electron';
import path from 'node:path';
import type { LiveChannel, WatcherStatus } from '../../shared/types';
import { isAllowedTwitchNavigationUrl } from './dropLogic';

const TWITCH_PARTITION = 'persist:twitch';

export class StreamWatcherService {
  private win: BrowserWindow | null = null;
  private isDestroying = false;
  private status: WatcherStatus = {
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
  };
  private readonly onStatusChange: (status: WatcherStatus) => void;
  private readonly onRenderCrash?: (reason: string) => void;

  constructor(
    onStatusChange: (status: WatcherStatus) => void,
    onRenderCrash?: (reason: string) => void,
  ) {
    this.onStatusChange = onStatusChange;
    this.onRenderCrash = onRenderCrash;
  }

  getStatus(): WatcherStatus {
    return { ...this.status };
  }

  private emit(): void {
    this.onStatusChange(this.getStatus());
  }

  private ensureWindow(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;

    const win = new BrowserWindow({
      width: 900,
      height: 540,
      title: 'AutoDrops 시청 미리보기 (음소거 · 160p 백그라운드)',
      backgroundColor: '#0e0e10',
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        partition: TWITCH_PARTITION,
        preload: path.join(__dirname, '..', 'watcherPreload.js'),
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    win.webContents.setBackgroundThrottling(false);
    win.webContents.setAudioMuted(true);

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e, url) => {
      if (!isAllowedTwitchNavigationUrl(url)) {
        e.preventDefault();
      }
    });

    win.webContents.on('render-process-gone', (_e, details) => {
      if (this.isDestroying) return;
      this.status.videoPlaying = false;
      this.emit();
      if (!win.isDestroyed()) {
        win.destroy();
      }
      if (this.win === win) {
        this.win = null;
      }
      if (this.status.active) {
        this.onRenderCrash?.(details.reason || 'crashed');
      }
    });

    win.on('close', (e) => {
      if (!this.isDestroying && this.status.active) {
        e.preventDefault();
        win.hide();
        this.status.previewVisible = false;
        this.emit();
      }
    });

    win.on('show', () => {
      this.status.previewVisible = true;
      this.emit();
    });

    win.on('hide', () => {
      this.status.previewVisible = false;
      this.emit();
    });

    win.webContents.on('dom-ready', () => {
      if (this.status.active) {
        void this.injectPlayerOptimization();
      }
    });

    this.win = win;
    return win;
  }

  private async injectPlayerOptimization(): Promise<void> {
    if (!this.win || this.win.isDestroyed()) return;
    try {
      await this.win.webContents.executeJavaScript(
        `(() => {
          try {
            if (location.origin === 'https://www.twitch.tv') {
              localStorage.setItem('video-quality', JSON.stringify({ default: '160p30' }));
              localStorage.setItem('video-muted', JSON.stringify({ default: false }));
              localStorage.setItem('volume', '0.5');
              localStorage.setItem('mature', 'true');
              localStorage.setItem('twilight.chat.isCollapsed', 'true');
            }
          } catch {}

          const dismissSelectors = [
            'button[data-a-target="content-classification-gate-overlay-start-broadcast-button"]',
            'button[data-a-target="player-overlay-mature-accept"]',
            'button[data-a-target="consent-banner-accept"]'
          ];
          for (const sel of dismissSelectors) {
            const btn = document.querySelector(sel);
            if (btn) btn.click();
          }

          const collapseBtn = document.querySelector('button[data-a-target="right-column__toggle-collapse-btn"]');
          if (collapseBtn && !document.querySelector('[data-a-target="right-column-chat-bar"]')?.classList?.contains('collapsed')) {
            const aria = (collapseBtn.getAttribute('aria-label') || '').toLowerCase();
            if (aria.includes('collapse') || aria.includes('접기')) {
              collapseBtn.click();
            }
          }

          const video = document.querySelector('video');
          if (video) {
            video.muted = false;
            if (video.volume === 0) video.volume = 0.5;
            if (video.paused) {
              video.play().catch(() => {});
            }
          }
        })()`,
        true,
      );
    } catch {
      // Page may still be transitioning
    }
  }

  async watchChannel(channel: LiveChannel): Promise<void> {
    const win = this.ensureWindow();
    win.webContents.setBackgroundThrottling(false);
    win.webContents.setAudioMuted(true);

    this.status = {
      ...this.status,
      active: true,
      channelLogin: channel.login,
      channelDisplayName: channel.displayName,
      streamTitle: channel.title,
      viewersCount: channel.viewersCount,
      gameName: channel.gameName,
      videoPlaying: false,
      videoQuality: '160p30',
      startedAt: new Date().toISOString(),
    };
    win.setTitle(`AutoDrops 시청 중 — ${channel.displayName} (${channel.gameName})`);
    this.emit();

    await win.loadURL(`https://www.twitch.tv/${encodeURIComponent(channel.login)}`);
    await this.injectPlayerOptimization();
  }

  updateChannelMetadata(channel: LiveChannel): void {
    if (!this.status.active) return;
    if (this.status.channelLogin !== channel.login) return;
    this.status.viewersCount = channel.viewersCount;
    this.status.streamTitle = channel.title;
    this.status.gameName = channel.gameName;
    this.emit();
  }

  async checkPlayerHealth(): Promise<{
    playing: boolean;
    readyState: number;
    videoHeight: number;
  }> {
    if (!this.win || this.win.isDestroyed() || !this.status.active) {
      return { playing: false, readyState: 0, videoHeight: 0 };
    }

    try {
      const result = (await this.win.webContents.executeJavaScript(
        `(() => {
          const dismissSelectors = [
            'button[data-a-target="content-classification-gate-overlay-start-broadcast-button"]',
            'button[data-a-target="player-overlay-mature-accept"]',
            'button[data-a-target="consent-banner-accept"]'
          ];
          for (const sel of dismissSelectors) {
            const btn = document.querySelector(sel);
            if (btn) btn.click();
          }

          const collapseBtn = document.querySelector('button[data-a-target="right-column__toggle-collapse-btn"]');
          if (collapseBtn && !document.querySelector('[data-a-target="right-column-chat-bar"]')?.classList?.contains('collapsed')) {
            const aria = (collapseBtn.getAttribute('aria-label') || '').toLowerCase();
            if (aria.includes('collapse') || aria.includes('접기')) {
              collapseBtn.click();
            }
          }

          const video = document.querySelector('video');
          if (!video) return { playing: false, readyState: 0, videoHeight: 0 };
          if (video.muted) video.muted = false;
          if (video.volume === 0) video.volume = 0.5;
          if (video.paused) video.play().catch(() => {});
          return {
            playing: !video.paused && video.readyState >= 2,
            readyState: video.readyState || 0,
            videoHeight: video.videoHeight || 0
          };
        })()`,
        true,
      )) as { playing: boolean; readyState: number; videoHeight: number };

      this.status.videoPlaying = Boolean(result.playing);
      this.status.videoQuality =
        result.videoHeight > 0 ? `${result.videoHeight}p` : '160p30';
      this.emit();
      return result;
    } catch {
      return { playing: false, readyState: 0, videoHeight: 0 };
    }
  }

  setPreviewVisible(visible?: boolean): boolean {
    if (!this.status.active && visible !== false) {
      return false;
    }
    if (!this.win || this.win.isDestroyed()) {
      if (!this.status.active) return false;
    }
    const win = this.ensureWindow();
    const next = typeof visible === 'boolean' ? visible : !win.isVisible();
    if (next) {
      win.show();
      win.focus();
    } else {
      win.hide();
    }
    this.status.previewVisible = next;
    this.emit();
    return next;
  }

  async stop(): Promise<void> {
    this.status = {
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
    };
    if (this.win && !this.win.isDestroyed()) {
      this.win.hide();
      try {
        await this.win.loadURL('about:blank');
      } catch {
        // Ignore
      }
    }
    this.emit();
  }

  destroy(): void {
    this.isDestroying = true;
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = null;
  }
}
