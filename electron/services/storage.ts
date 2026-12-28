import fs from 'node:fs';
import path from 'node:path';
import type { AppSettings, ClaimedHistoryItem } from '../../shared/types';

export const MIN_SYNC_INTERVAL_SEC = 30;
export const MAX_SYNC_INTERVAL_SEC = 3600;

export const DEFAULT_SETTINGS: AppSettings = {
  minimizeToTray: true,
  autoStartWithWindows: false,
  notifyOnClaim: true,
  syncIntervalSec: 60,
  autoClaim: true,
  hideSubOnlyDrops: false,
  tarkovWatchlistAutoStart: true,
  preferredChannels: ['pestily', 'lvndmark'],
  blockedChannels: [],
  enabledCampaignIds: [],
  disabledCampaignIds: [],
  campaignPriorityOrder: [],
  enabledGameNames: ['Escape from Tarkov'],
};

function sanitizeStringArray(
  value: unknown,
  fallback: string[],
  normalizeLower = false,
): string[] {
  if (!Array.isArray(value)) return [...fallback];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const cleaned = normalizeLower ? item.trim().toLowerCase() : item.trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

export function sanitizeSettingsPartial(raw: unknown): Partial<AppSettings> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const input = raw as Record<string, unknown>;
  const out: Partial<AppSettings> = {};

  if (typeof input.minimizeToTray === 'boolean') out.minimizeToTray = input.minimizeToTray;
  if (typeof input.autoStartWithWindows === 'boolean') {
    out.autoStartWithWindows = input.autoStartWithWindows;
  }
  if (typeof input.notifyOnClaim === 'boolean') out.notifyOnClaim = input.notifyOnClaim;
  if (typeof input.autoClaim === 'boolean') out.autoClaim = input.autoClaim;
  if (typeof input.hideSubOnlyDrops === 'boolean') {
    out.hideSubOnlyDrops = input.hideSubOnlyDrops;
  }
  if (typeof input.tarkovWatchlistAutoStart === 'boolean') {
    out.tarkovWatchlistAutoStart = input.tarkovWatchlistAutoStart;
  }
  if (typeof input.syncIntervalSec === 'number' && Number.isFinite(input.syncIntervalSec)) {
    out.syncIntervalSec = Math.min(
      MAX_SYNC_INTERVAL_SEC,
      Math.max(MIN_SYNC_INTERVAL_SEC, Math.round(input.syncIntervalSec)),
    );
  }
  if (Array.isArray(input.preferredChannels)) {
    out.preferredChannels = sanitizeStringArray(input.preferredChannels, [], true);
  }
  if (Array.isArray(input.blockedChannels)) {
    out.blockedChannels = sanitizeStringArray(input.blockedChannels, [], true);
  }
  if (Array.isArray(input.enabledCampaignIds)) {
    out.enabledCampaignIds = sanitizeStringArray(input.enabledCampaignIds, []);
  }
  if (Array.isArray(input.disabledCampaignIds)) {
    out.disabledCampaignIds = sanitizeStringArray(input.disabledCampaignIds, []);
  }
  if (Array.isArray(input.campaignPriorityOrder)) {
    out.campaignPriorityOrder = sanitizeStringArray(input.campaignPriorityOrder, []);
  }
  if (Array.isArray(input.enabledGameNames)) {
    out.enabledGameNames = sanitizeStringArray(input.enabledGameNames, []);
  }

  return out;
}

export function sanitizeFullSettings(raw: unknown): AppSettings {
  const partial = sanitizeSettingsPartial(raw);
  return {
    ...DEFAULT_SETTINGS,
    ...partial,
    preferredChannels: partial.preferredChannels ?? [...DEFAULT_SETTINGS.preferredChannels],
    blockedChannels: partial.blockedChannels ?? [...DEFAULT_SETTINGS.blockedChannels],
    enabledCampaignIds: partial.enabledCampaignIds ?? [],
    disabledCampaignIds: partial.disabledCampaignIds ?? [],
    campaignPriorityOrder: partial.campaignPriorityOrder ?? [],
    enabledGameNames: partial.enabledGameNames ?? [...DEFAULT_SETTINGS.enabledGameNames],
  };
}

function sleepSync(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // Tiny bounded backoff for Windows AV EPERM/EBUSY rename locks
  }
}

export class StorageService {
  private readonly dataDir: string;
  private readonly settingsPath: string;
  private readonly historyPath: string;

  constructor(userDataPath: string) {
    this.dataDir = path.join(userDataPath, 'autodrops-data');
    this.settingsPath = path.join(this.dataDir, 'settings.json');
    this.historyPath = path.join(this.dataDir, 'history.json');
    fs.mkdirSync(this.dataDir, { recursive: true });
  }

  private writeAtomic(filePath: string, data: unknown): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const uniqueSuffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    const tmpPath = `${filePath}.${uniqueSuffix}.tmp`;
    const serialized = JSON.stringify(data, null, 2);

    try {
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      let lastErr: unknown;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          fs.renameSync(tmpPath, filePath);
          return;
        } catch (err: any) {
          lastErr = err;
          const code = err?.code;
          if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
            sleepSync(25 * (attempt + 1));
            continue;
          }
          break;
        }
      }

      // Fallback when Windows AV temporarily locks atomic rename targets
      try {
        fs.copyFileSync(tmpPath, filePath);
        return;
      } catch (copyErr) {
        console.warn(`[AutoDrops] Failed to persist ${path.basename(filePath)}:`, lastErr ?? copyErr);
      }
    } catch (err) {
      console.warn(`[AutoDrops] Failed to write temp file for ${path.basename(filePath)}:`, err);
    } finally {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  private readJson<T>(filePath: string, fallback: T): T {
    try {
      if (!fs.existsSync(filePath)) return fallback;
      const raw = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  loadSettings(): AppSettings {
    const saved = this.readJson<unknown>(this.settingsPath, {});
    return sanitizeFullSettings(saved);
  }

  saveSettings(settings: AppSettings): void {
    this.writeAtomic(this.settingsPath, sanitizeFullSettings(settings));
  }

  loadHistory(): ClaimedHistoryItem[] {
    const saved = this.readJson<unknown>(this.historyPath, []);
    if (!Array.isArray(saved)) return [];
    return saved
      .filter(
        (item): item is ClaimedHistoryItem =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as any).id === 'string' &&
          typeof (item as any).dropId === 'string',
      )
      .slice(0, 500);
  }

  saveHistory(history: ClaimedHistoryItem[]): void {
    const trimmed = history.slice(0, 500);
    this.writeAtomic(this.historyPath, trimmed);
  }
}
