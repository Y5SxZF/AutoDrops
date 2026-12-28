import { useMemo } from 'react';
import {
  Droplets,
  Gift,
  LayoutDashboard,
  ListChecks,
  LogIn,
  LogOut,
  RefreshCw,
  Settings,
} from 'lucide-react';
import type { AppSnapshot } from '../../shared/types';

export type NavTab = 'dashboard' | 'campaigns' | 'inventory' | 'settings';

interface SidebarProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  snapshot: AppSnapshot;
  onLogin: () => void;
  onLogout: () => void;
  onSync: () => void;
}

export function Sidebar({
  activeTab,
  onSelectTab,
  snapshot,
  onLogin,
  onLogout,
  onSync,
}: SidebarProps) {
  const claimableCount = useMemo(
    () =>
      snapshot.campaigns.reduce(
        (sum, c) => sum + c.drops.filter((d) => d.isClaimable).length,
        0,
      ),
    [snapshot.campaigns],
  );

  const isRunning = snapshot.miner.running;
  const isWaiting =
    snapshot.miner.phase === 'waiting_for_campaign' || snapshot.miner.phase === 'probing';

  return (
    <aside className="sidebar">
      <div className="brand">
        <div className="brand-mark" aria-hidden="true">
          <Droplets size={22} />
        </div>
        <div>
          <h1 className="brand-title">AutoDrops</h1>
          <p className="brand-sub">타르코프 · 트위치 자동 드롭스</p>
        </div>
      </div>

      <div className={`engine-pill ${isRunning ? 'active' : ''}`}>
        <span
          className={`status-dot ${isRunning ? (isWaiting ? 'waiting' : 'running') : ''}`}
          aria-hidden="true"
        />
        <span className="truncate">
          {!isRunning
            ? '엔진 대기 중'
            : snapshot.miner.phase === 'watching'
              ? '무영상 적립 중'
              : snapshot.miner.phase === 'probing'
                ? '신규 드롭스 탐색 중'
                : snapshot.miner.phase === 'claiming'
                  ? '보상 자동 수령 중'
                  : snapshot.miner.phase === 'waiting_for_campaign'
                    ? '새 캠페인 대기 중'
                    : '동기화 · 탐색 중'}
        </span>
      </div>

      <nav aria-label="주 메뉴" className="nav-list">
        <button
          type="button"
          className="nav-item"
          aria-current={activeTab === 'dashboard' ? 'page' : undefined}
          onClick={() => onSelectTab('dashboard')}
        >
          <LayoutDashboard size={18} />
          <span>대시보드</span>
        </button>

        <button
          type="button"
          className="nav-item"
          aria-current={activeTab === 'campaigns' ? 'page' : undefined}
          onClick={() => onSelectTab('campaigns')}
        >
          <ListChecks size={18} />
          <span>캠페인 목록</span>
          {snapshot.campaigns.length > 0 && (
            <span
              className="nav-badge mono"
              style={{
                background: 'rgb(255 255 255 / 0.08)',
                borderColor: 'rgb(148 163 184 / 0.25)',
                color: '#cbd5e1',
              }}
            >
              {snapshot.campaigns.length}
            </span>
          )}
        </button>

        <button
          type="button"
          className="nav-item"
          aria-current={activeTab === 'inventory' ? 'page' : undefined}
          onClick={() => onSelectTab('inventory')}
        >
          <Gift size={18} />
          <span>인벤토리 & 기록</span>
          {claimableCount > 0 && <span className="nav-badge mono">{claimableCount}</span>}
        </button>

        <button
          type="button"
          className="nav-item"
          aria-current={activeTab === 'settings' ? 'page' : undefined}
          onClick={() => onSelectTab('settings')}
        >
          <Settings size={18} />
          <span>설정 & 로그</span>
        </button>
      </nav>

      <div className="account-card">
        {snapshot.isLoggedIn ? (
          <>
            <div className="account-row">
              {snapshot.user?.avatarUrl ? (
                <img src={snapshot.user.avatarUrl} alt="" className="avatar" />
              ) : (
                <div className="avatar" aria-hidden="true">
                  {(snapshot.user?.displayName ?? 'T').slice(0, 1).toUpperCase()}
                </div>
              )}
              <div className="account-meta">
                <div className="account-name">
                  {snapshot.user?.displayName ?? 'Twitch 사용자'}
                </div>
                <div className="account-sub">
                  @{snapshot.user?.login ?? 'connected'}
                </div>
              </div>
            </div>
            <div className="account-actions">
              <button
                type="button"
                className="btn btn-sm"
                style={{ flex: 1 }}
                disabled={snapshot.isSyncing}
                onClick={onSync}
              >
                <RefreshCw size={13} className={snapshot.isSyncing ? 'spin' : ''} />
                <span>{snapshot.isSyncing ? '동기화...' : '동기화'}</span>
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={onLogout}
                title="로그아웃"
                aria-label="로그아웃"
              >
                <LogOut size={13} />
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="account-sub">
              Twitch 계정을 연결하면 모든 드롭스 진행도와 자동 수령이 활성화됩니다.
            </div>
            <button type="button" className="btn btn-twitch" onClick={onLogin}>
              <LogIn size={15} />
              <span>Twitch 기기 로그인</span>
            </button>
          </>
        )}
      </div>
    </aside>
  );
}
