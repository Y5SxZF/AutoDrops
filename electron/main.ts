import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeImage,
  shell,
  Tray,
} from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AppSnapshot } from '../shared/types';
import { MinerController } from './services/minerController';
import { sanitizeSettingsPartial } from './services/storage';

// Prevent Chromium from throttling background playback or timers
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const isSmokeTest = process.argv.includes('--smoke-test');

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let miner: MinerController | null = null;
let isQuitting = false;
let shownTrayHint = false;

function resolveAssetPath(filename: string): string {
  // Compiled file sits in dist-electron/electron/main.js -> project root is ../../
  return path.resolve(__dirname, '..', '..', 'assets', filename);
}

function resolveRendererHtml(): string {
  return path.resolve(__dirname, '..', '..', 'dist', 'index.html');
}

function isAllowedMainNavigation(urlStr: string): boolean {
  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl && !isSmokeTest) {
    try {
      return new URL(urlStr).origin === new URL(devUrl).origin;
    } catch {
      return false;
    }
  }
  try {
    const allowed = pathToFileURL(resolveRendererHtml());
    const target = new URL(urlStr);
    if (target.protocol !== 'file:') return false;
    return process.platform === 'win32'
      ? target.pathname.toLowerCase() === allowed.pathname.toLowerCase()
      : target.pathname === allowed.pathname;
  } catch {
    return false;
  }
}

function isNonEmptyId(value: unknown, maxLen = 256): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen;
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function rebuildTrayMenu(isMining: boolean): void {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    {
      label: '대시보드 열기',
      click: () => showMainWindow(),
    },
    { type: 'separator' },
    {
      label: isMining ? '자동 드롭스 중지' : '자동 드롭스 시작',
      click: () => {
        if (!miner) return;
        if (isMining) void miner.stopMining();
        else void miner.startMining();
      },
    },
    {
      label: '시청 창 미리보기 토글',
      click: () => {
        miner?.togglePreview();
      },
    },
    {
      label: '지금 동기화',
      click: () => {
        void miner?.syncNow(false);
      },
    },
    { type: 'separator' },
    {
      label: '종료',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray(): void {
  if (isSmokeTest) return;
  const trayIconPath = resolveAssetPath('tray.png');
  const icon = nativeImage.createFromPath(trayIconPath);
  tray = new Tray(icon.isEmpty() ? resolveAssetPath('icon.ico') : icon);
  tray.setToolTip('AutoDrops — 대기 중');
  tray.on('double-click', () => showMainWindow());
  rebuildTrayMenu(false);
}

function createMainWindow(): BrowserWindow {
  const iconPath = resolveAssetPath('icon.ico');
  const win = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 980,
    minHeight: 680,
    title: 'AutoDrops — 트위치 드롭스 자동 수령기',
    backgroundColor: '#0b0e14',
    icon: iconPath,
    autoHideMenuBar: true,
    show: !isSmokeTest,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.on('show', () => {
    if (miner && !win.isDestroyed()) {
      win.webContents.send('autodrops:state', miner.getSnapshot());
    }
  });

  win.on('restore', () => {
    if (miner && !win.isDestroyed()) {
      win.webContents.send('autodrops:state', miner.getSnapshot());
    }
  });

  win.on('close', (e) => {
    if (isQuitting || isSmokeTest) return;
    const settings = miner?.getSettings();
    if (settings?.minimizeToTray) {
      e.preventDefault();
      win.hide();
      if (!shownTrayHint && tray) {
        shownTrayHint = true;
        try {
          tray.displayBalloon({
            title: 'AutoDrops 백그라운드 실행 중',
            content: '트레이 아이콘을 더블 클릭하면 다시 열 수 있습니다.',
          });
        } catch {
          // Windows toast balloon optional
        }
      }
    }
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
    if (!isQuitting && !isSmokeTest && !miner?.getSettings().minimizeToTray) {
      isQuitting = true;
      app.quit();
    }
  });

  win.webContents.on('will-navigate', (e, url) => {
    if (!isAllowedMainNavigation(url)) {
      e.preventDefault();
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:') {
        void shell.openExternal(url);
      }
    } catch {
      // Ignore invalid URL
    }
    return { action: 'deny' };
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl && !isSmokeTest) {
    void win.loadURL(devUrl);
  } else {
    void win.loadFile(resolveRendererHtml());
  }

  return win;
}

function registerIpcHandlers(): void {
  ipcMain.handle('autodrops:getSnapshot', () => {
    if (!miner) throw new Error('MinerController not initialized');
    return miner.getSnapshot();
  });
  ipcMain.handle('autodrops:login', () =>
    miner ? miner.login() : { ok: false, message: '초기화되지 않았습니다.' },
  );
  ipcMain.handle('autodrops:logout', () =>
    miner ? miner.logout() : { ok: false },
  );
  ipcMain.handle('autodrops:syncNow', () =>
    miner ? miner.syncNow(false) : { ok: false, message: '초기화되지 않았습니다.' },
  );
  ipcMain.handle('autodrops:startMining', () =>
    miner ? miner.startMining() : { ok: false, message: '초기화되지 않았습니다.' },
  );
  ipcMain.handle('autodrops:stopMining', () =>
    miner ? miner.stopMining() : { ok: false },
  );
  ipcMain.handle('autodrops:togglePreview', (_e, visible?: unknown) => {
    if (visible !== undefined && typeof visible !== 'boolean') {
      return { ok: false, visible: false };
    }
    return miner ? miner.togglePreview(visible) : { ok: false, visible: false };
  });
  ipcMain.handle('autodrops:claimDrop', (_e, dropInstanceID: unknown) => {
    if (!isNonEmptyId(dropInstanceID)) {
      return { ok: false, message: '유효하지 않은 드롭스 ID입니다.' };
    }
    return miner
      ? miner.claimDropManual(dropInstanceID)
      : { ok: false, message: '초기화되지 않았습니다.' };
  });
  ipcMain.handle('autodrops:updateSettings', (_e, rawPartial: unknown) => {
    if (!miner) throw new Error('MinerController not initialized');
    const clean = sanitizeSettingsPartial(rawPartial);
    const next = miner.updateSettings(clean);
    if (typeof clean.autoStartWithWindows === 'boolean' && app.isPackaged) {
      try {
        app.setLoginItemSettings({
          openAtLogin: next.autoStartWithWindows,
          path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath,
        });
      } catch {
        // Ignore OS login item error
      }
    }
    return next;
  });
  ipcMain.handle(
    'autodrops:toggleCampaign',
    (_e, campaignId: unknown, enabled: unknown) => {
      if (!miner) throw new Error('MinerController not initialized');
      if (!isNonEmptyId(campaignId) || typeof enabled !== 'boolean') {
        return miner.getSettings();
      }
      return miner.toggleCampaign(campaignId, enabled);
    },
  );
  ipcMain.handle(
    'autodrops:moveCampaignPriority',
    (_e, campaignId: unknown, direction: unknown, targetCampaignId?: unknown) => {
      if (!miner) throw new Error('MinerController not initialized');
      if (
        !isNonEmptyId(campaignId) ||
        (direction !== 'up' && direction !== 'down')
      ) {
        return miner.getSettings();
      }
      const targetId = isNonEmptyId(targetCampaignId) ? targetCampaignId : undefined;
      return miner.moveCampaignPriority(campaignId, direction, targetId);
    },
  );
  ipcMain.handle('autodrops:ensureCampaignDetails', (_e, campaignId: unknown) => {
    if (!isNonEmptyId(campaignId)) {
      return { ok: false, message: '유효하지 않은 캠페인 ID입니다.' };
    }
    return miner
      ? miner.ensureCampaignDetails(campaignId)
      : { ok: false, message: '초기화되지 않았습니다.' };
  });
  ipcMain.handle('autodrops:prioritizeTarkovOnly', () => {
    if (!miner) throw new Error('MinerController not initialized');
    return miner.prioritizeTarkovOnly();
  });
  ipcMain.handle('autodrops:openExternal', async (_e, url: unknown) => {
    if (typeof url !== 'string' || url.length > 2048) return false;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:') {
        await shell.openExternal(url);
        return true;
      }
    } catch {
      // Ignore invalid URL
    }
    return false;
  });
  ipcMain.handle('autodrops:clearLogs', () => {
    miner?.clearLogs();
  });
}

function bootstrap(): void {
  if (!isSmokeTest) {
    const gotLock = app.requestSingleInstanceLock();
    if (!gotLock) {
      app.exit(0);
      return;
    }
  }

  app.on('second-instance', () => {
    showMainWindow();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    miner?.destroy();
    tray?.destroy();
  });

  app.on('window-all-closed', () => {
    if (isSmokeTest) return;
    if (process.platform !== 'darwin' && !miner?.getSettings().minimizeToTray) {
      app.quit();
    }
  });

  void app.whenReady().then(async () => {
    app.setAppUserModelId('com.autodrops.app');

    let lastTrayMiningState = false;
    miner = new MinerController(
      app.getPath('userData'),
      (snapshot: AppSnapshot) => {
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
          mainWindow.webContents.send('autodrops:state', snapshot);
        }
      },
      (tooltip: string, isMining: boolean) => {
        if (tray) {
          tray.setToolTip(tooltip);
          if (isMining !== lastTrayMiningState) {
            lastTrayMiningState = isMining;
            rebuildTrayMenu(isMining);
          }
        }
      },
    );

    registerIpcHandlers();
    createTray();
    mainWindow = createMainWindow();

    if (isSmokeTest) {
      try {
        const preview = await miner.refreshPublicTarkovPreview();
        await new Promise<void>((resolve, reject) => {
          if (!mainWindow) {
            reject(new Error('MainWindow not created'));
            return;
          }
          const timer = setTimeout(() => reject(new Error('Renderer load timed out')), 15000);
          if (!mainWindow.webContents.isLoading()) {
            clearTimeout(timer);
            resolve();
            return;
          }
          mainWindow.webContents.once('did-finish-load', () => {
            clearTimeout(timer);
            resolve();
          });
        });

        const rootLen = (await mainWindow.webContents.executeJavaScript(
          'document.getElementById("root")?.innerHTML?.length || 0',
        )) as number;

        console.log(
          `SMOKE_TEST_PASS tarkovCampaigns=${preview.campaignsCount} tarkovStreams=${preview.streamsCount} rootHtmlLen=${rootLen}`,
        );
        miner.destroy();
        mainWindow.destroy();
        process.exit(rootLen > 0 ? 0 : 1);
      } catch (err) {
        console.error('SMOKE_TEST_FAIL', err);
        miner?.destroy();
        mainWindow?.destroy();
        process.exit(1);
      }
      return;
    }

    void miner.initialize();
  });
}

bootstrap();
