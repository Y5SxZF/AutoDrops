import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Trash2 } from 'lucide-react';
import type { AppSettings, AppSnapshot } from '../../shared/types';
import { formatTimeOnly } from '../utils/format';

interface SettingsLogsViewProps {
  snapshot: AppSnapshot;
  onUpdateSettings: (partial: Partial<AppSettings>) => Promise<AppSettings | undefined>;
  onClearLogs: () => void;
}

function normalizeChannelList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const clean = part.trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function SettingsLogsView({
  snapshot,
  onUpdateSettings,
  onClearLogs,
}: SettingsLogsViewProps) {
  const { settings, logs } = snapshot;
  const [preferredText, setPreferredText] = useState(
    settings.preferredChannels.join(', '),
  );
  const [blockedText, setBlockedText] = useState(
    settings.blockedChannels.join(', '),
  );
  const [filtersDirty, setFiltersDirty] = useState(false);
  const [filtersSaved, setFiltersSaved] = useState(false);
  const [filtersSaving, setFiltersSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const savedTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const preferredJoined = settings.preferredChannels.join(', ');
  const blockedJoined = settings.blockedChannels.join(', ');
  const prevPreferredRef = useRef(preferredJoined);
  const prevBlockedRef = useRef(blockedJoined);

  useEffect(() => {
    const externalChanged =
      prevPreferredRef.current !== preferredJoined ||
      prevBlockedRef.current !== blockedJoined;
    prevPreferredRef.current = preferredJoined;
    prevBlockedRef.current = blockedJoined;
    if (externalChanged && !filtersDirty) {
      setPreferredText(preferredJoined);
      setBlockedText(blockedJoined);
    }
  }, [preferredJoined, blockedJoined, filtersDirty]);

  useEffect(
    () => () => {
      if (savedTimerRef.current) {
        window.clearTimeout(savedTimerRef.current);
      }
      if (copyTimerRef.current) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const saveChannelFilters = async () => {
    const preferredChannels = normalizeChannelList(preferredText);
    const blockedChannels = normalizeChannelList(blockedText);
    setFiltersSaving(true);
    try {
      const updated = await onUpdateSettings({ preferredChannels, blockedChannels });
      if (!updated) return;
      const nextPref = updated.preferredChannels.join(', ');
      const nextBlocked = updated.blockedChannels.join(', ');
      prevPreferredRef.current = nextPref;
      prevBlockedRef.current = nextBlocked;
      setPreferredText(nextPref);
      setBlockedText(nextBlocked);
      setFiltersDirty(false);
      setFiltersSaved(true);
      if (savedTimerRef.current) {
        window.clearTimeout(savedTimerRef.current);
      }
      savedTimerRef.current = window.setTimeout(() => {
        savedTimerRef.current = null;
        setFiltersSaved(false);
      }, 2000);
    } finally {
      setFiltersSaving(false);
    }
  };

  const copyLogs = async () => {
    const text = logs
      .map((l) => `[${formatTimeOnly(l.timestamp)}] [${l.level.toUpperCase()}] ${l.message}`)
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (copyTimerRef.current) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <>
      <div className="page-header">
        <div>
          <h2 className="page-title">설정 & 로그</h2>
          <p className="page-desc">
            백그라운드 실행, 자동 수령 주기, 스트리머 필터 및 실시간 동작 로그를 관리합니다.
          </p>
        </div>
      </div>

      <div className="settings-grid">
        <section className="card">
          <h3 className="section-title" style={{ marginBottom: 8 }}>
            일반 & 백그라운드
          </h3>
          <div className="setting-item">
            <div>
              <div className="setting-label">창 닫기 시 시스템 트레이로 최소화</div>
              <div className="setting-desc">
                X 버튼을 눌러도 종료하지 않고 백그라운드에서 드롭스를 계속 수령합니다.
              </div>
            </div>
            <input
              type="checkbox"
              checked={settings.minimizeToTray}
              onChange={(e) =>
                onUpdateSettings({ minimizeToTray: e.target.checked })
              }
            />
          </div>

          <div className="setting-item">
            <div>
              <div className="setting-label">Windows 시작 시 자동 실행</div>
              <div className="setting-desc">
                패키징된 EXE 실행 환경에서 부팅 시 자동으로 실행합니다.
              </div>
            </div>
            <input
              type="checkbox"
              checked={settings.autoStartWithWindows}
              onChange={(e) =>
                onUpdateSettings({ autoStartWithWindows: e.target.checked })
              }
            />
          </div>

          <div className="setting-item">
            <div>
              <div className="setting-label">드롭스 수령 시 데스크톱 알림</div>
              <div className="setting-desc">
                보상을 자동으로 수령하면 Windows 알림으로 알려줍니다.
              </div>
            </div>
            <input
              type="checkbox"
              checked={settings.notifyOnClaim}
              onChange={(e) =>
                onUpdateSettings({ notifyOnClaim: e.target.checked })
              }
            />
          </div>
        </section>

        <section className="card">
          <h3 className="section-title" style={{ marginBottom: 8 }}>
            파밍 엔진 설정
          </h3>
          <div className="setting-item">
            <div>
              <div className="setting-label">드롭스 자동 수령 (Auto-Claim)</div>
              <div className="setting-desc">
                시청 시간 달성 즉시 Twitch 인벤토리에서 자동으로 보상을 받습니다.
              </div>
            </div>
            <input
              type="checkbox"
              checked={settings.autoClaim}
              onChange={(e) => onUpdateSettings({ autoClaim: e.target.checked })}
            />
          </div>

          <div className="setting-item">
            <div>
              <div className="setting-label">타르코프 드롭스 자동 우선 활성화</div>
              <div className="setting-desc">
                새 Escape from Tarkov 캠페인이 감지되면 자동으로 큐에 추가합니다.
              </div>
            </div>
            <input
              type="checkbox"
              checked={settings.tarkovWatchlistAutoStart}
              onChange={(e) =>
                onUpdateSettings({ tarkovWatchlistAutoStart: e.target.checked })
              }
            />
          </div>

          <div className="setting-item">
            <div>
              <div className="setting-label">구독 전용 드롭스 목록에서 숨기기</div>
              <div className="setting-desc">
                무료 시청으로 받을 수 없는 유료 구독 보상을 UI 목록에서 숨깁니다.
              </div>
            </div>
            <input
              type="checkbox"
              checked={settings.hideSubOnlyDrops}
              onChange={(e) =>
                onUpdateSettings({ hideSubOnlyDrops: e.target.checked })
              }
            />
          </div>

          <div className="setting-item">
            <div>
              <div className="setting-label">인벤토리 동기화 주기</div>
              <div className="setting-desc">
                진행도와 수령 가능 상태를 확인하는 간격입니다.
              </div>
            </div>
            <select
              className="select-input"
              value={settings.syncIntervalSec}
              onChange={(e) =>
                onUpdateSettings({ syncIntervalSec: Number(e.target.value) })
              }
            >
              <option value={30}>30초</option>
              <option value={60}>60초 (권장)</option>
              <option value={120}>120초</option>
            </select>
          </div>
        </section>
      </div>

      <section className="card">
        <div className="section-head">
          <h3 className="section-title">스트리머 필터</h3>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {filtersSaved && (
              <span className="badge badge-emerald">
                <Check size={12} />
                <span>저장됨</span>
              </span>
            )}
            {filtersDirty && !filtersSaved && (
              <span className="badge badge-amber">변경사항 있음</span>
            )}
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={filtersSaving}
              onClick={() => void saveChannelFilters()}
            >
              {filtersSaving ? '저장 중...' : '필터 저장'}
            </button>
          </div>
        </div>
        <div className="settings-grid">
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span className="setting-label">선호 스트리머 (쉼표로 구분)</span>
            <input
              type="text"
              className="text-input"
              value={preferredText}
              placeholder="예: pestily, lvndmark, fps_shaka"
              onChange={(e) => {
                setPreferredText(e.target.value);
                setFiltersDirty(true);
                setFiltersSaved(false);
              }}
            />
            <span className="setting-desc">
              허용된 채널 중 여기에 적은 스트리머가 방송 중이면 우선 시청합니다.
            </span>
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span className="setting-label">차단 스트리머 (쉼표로 구분)</span>
            <input
              type="text"
              className="text-input"
              value={blockedText}
              placeholder="예: channel_to_skip"
              onChange={(e) => {
                setBlockedText(e.target.value);
                setFiltersDirty(true);
                setFiltersSaved(false);
              }}
            />
            <span className="setting-desc">
              여기에 적은 채널은 자동 선택에서 제외됩니다.
            </span>
          </label>
        </div>
      </section>

      <section className="card">
        <div className="section-head">
          <h3 className="section-title">실시간 활동 로그 ({logs.length})</h3>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className="btn btn-sm" onClick={() => void copyLogs()}>
              <Copy size={13} />
              <span>{copied ? '복사됨' : '복사'}</span>
            </button>
            <button type="button" className="btn btn-sm" onClick={onClearLogs}>
              <Trash2 size={13} />
              <span>비우기</span>
            </button>
          </div>
        </div>
        <div className="log-console" role="log" aria-live="polite">
          {logs.length === 0 ? (
            <div style={{ color: '#64748b', padding: 8 }}>아직 기록된 로그가 없습니다.</div>
          ) : (
            logs.map((entry) => (
              <div key={entry.id} className="log-line">
                <span className="log-time mono">{formatTimeOnly(entry.timestamp)}</span>
                <span className={`log-${entry.level}`}>{entry.message}</span>
              </div>
            ))
          )}
        </div>
      </section>
    </>
  );
}
