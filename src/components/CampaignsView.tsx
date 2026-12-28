import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Info, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { AppSnapshot, DropCampaign } from '../../shared/types';
import {
  formatRemainingTime,
  isCampaignEnabledUI,
  isTarkovName,
} from '../utils/format';

type FilterMode = 'all' | 'tarkov' | 'free' | 'active' | 'upcoming';

interface CampaignsViewProps {
  snapshot: AppSnapshot;
  onToggleCampaign: (campaignId: string, enabled: boolean) => void;
  onMovePriority: (
    campaignId: string,
    direction: 'up' | 'down',
    targetCampaignId?: string,
  ) => void;
  onSelectCampaign: (campaign: DropCampaign) => void;
}

export function CampaignsView({
  snapshot,
  onToggleCampaign,
  onMovePriority,
  onSelectCampaign,
}: CampaignsViewProps) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<FilterMode>('all');

  const isFiltered = filter !== 'all' || search.trim().length > 0;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return snapshot.campaigns.filter((c) => {
      if (filter === 'tarkov' && !isTarkovName(c.game.name)) return false;
      if (filter === 'free' && !c.drops.some((d) => d.isWatchable)) return false;
      if (filter === 'active' && c.status !== 'ACTIVE') return false;
      if (filter === 'upcoming' && c.status !== 'UPCOMING') return false;
      if (q) {
        const hay = `${c.game.name} ${c.game.displayName} ${c.name}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [snapshot.campaigns, search, filter]);

  return (
    <>
      <div className="page-header">
        <div>
          <h2 className="page-title">캠페인 목록</h2>
          <p className="page-desc">
            Escape from Tarkov를 포함한 모든 Twitch 드롭스 캠페인을 자유롭게 켜고 우선순위를 조정할 수 있습니다.
            {isFiltered ? ' (필터 해제 시 우선순위 이동 가능)' : ''}
          </p>
        </div>
        <span className="badge mono">표시 중 {filtered.length}개</span>
      </div>

      <div className="toolbar">
        <input
          type="search"
          className="search-input"
          placeholder="게임명 또는 캠페인 검색 (예: Tarkov, Rust, Valorant)..."
          aria-label="캠페인 검색"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <div className="pill-group" role="group" aria-label="캠페인 필터">
          {(
            [
              ['all', '전체'],
              ['tarkov', '타르코프'],
              ['free', '무료 시청 가능'],
              ['active', '진행 중'],
              ['upcoming', '예정됨'],
            ] as Array<[FilterMode, string]>
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`filter-pill ${filter === id ? 'active' : ''}`}
              onClick={() => setFilter(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="empty-state">
          조건에 일치하는 드롭스 캠페인이 없습니다.
        </div>
      ) : (
        <div className="campaign-grid">
          {filtered.map((camp, idx) => {
            const isTarkov = isTarkovName(camp.game.name);
            const enabled = isCampaignEnabledUI(camp, snapshot.settings);
            const watchable = camp.drops.filter((d) => d.isWatchable);
            const subOnly = camp.drops.filter((d) => d.isSubOnly);
            const doneCount = watchable.filter((d) => d.isClaimed).length;
            const totalMin = watchable.reduce(
              (sum, d) => sum + d.requiredMinutesWatched,
              0,
            );
            const curMin = watchable.reduce(
              (sum, d) =>
                sum + Math.min(d.currentMinutesWatched, d.requiredMinutesWatched),
              0,
            );
            const pct = totalMin > 0 ? Math.round((curMin / totalMin) * 100) : 0;
            const prevCamp = idx > 0 ? filtered[idx - 1] : undefined;
            const nextCamp = idx < filtered.length - 1 ? filtered[idx + 1] : undefined;

            return (
              <article
                key={camp.id}
                className={`campaign-card ${isTarkov ? 'tarkov' : ''}`}
              >
                <div className="campaign-top">
                  {camp.game.boxArtURL ? (
                    <img src={camp.game.boxArtURL} alt="" className="boxart-md" />
                  ) : (
                    <div className="boxart-md" aria-hidden="true" />
                  )}
                  <div className="campaign-meta">
                    <div className="campaign-game">
                      {camp.game.displayName}
                      {isTarkov ? ' ★' : ''}
                    </div>
                    <h3 className="campaign-name" title={camp.name}>
                      {camp.name}
                    </h3>
                    <div className="badge-row">
                      <span
                        className={`badge ${
                          camp.status === 'ACTIVE'
                            ? 'badge-emerald'
                            : 'badge-info'
                        }`}
                      >
                        {camp.status === 'ACTIVE'
                          ? '진행 중'
                          : camp.status === 'UPCOMING'
                            ? '예정됨'
                            : camp.status}
                      </span>
                      {snapshot.isLoggedIn && (camp.isAccountConnected || !camp.isPublicPreview) && (
                        <span
                          className={`badge ${
                            camp.isAccountConnected
                              ? 'badge-emerald'
                              : 'badge-danger'
                          }`}
                        >
                          {camp.isAccountConnected ? (
                            <>
                              <ShieldCheck size={11} />
                              <span>연동됨</span>
                            </>
                          ) : (
                            <>
                              <ShieldAlert size={11} />
                              <span>미연동</span>
                            </>
                          )}
                        </span>
                      )}
                      {subOnly.length > 0 && !snapshot.settings.hideSubOnlyDrops && (
                        <span className="badge badge-twitch">
                          구독 전용 {subOnly.length}개 포함
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <div>
                  <div
                    className="setting-desc mono"
                    style={{ display: 'flex', justifyContent: 'space-between' }}
                  >
                    <span>
                      무료 시청 보상 {doneCount}/{watchable.length}
                      {totalMin > 0 ? ` · ${pct}%` : ''}
                    </span>
                    <span>{formatRemainingTime(camp.endAt)}</span>
                  </div>
                  <div className="progress-track">
                    <div
                      className={`progress-fill ${isTarkov ? 'amber' : ''}`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>

                <div className="campaign-footer">
                  <label className="switch-label">
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={(e) =>
                        onToggleCampaign(camp.id, e.target.checked)
                      }
                    />
                    <span>자동 파밍</span>
                  </label>

                  <div style={{ display: 'flex', gap: 5 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={isFiltered || idx === 0}
                      onClick={() => onMovePriority(camp.id, 'up', prevCamp?.id)}
                      title={
                        isFiltered
                          ? '전체 목록에서만 우선순위를 변경할 수 있습니다'
                          : '우선순위 위로'
                      }
                      aria-label="우선순위 위로"
                    >
                      <ArrowUp size={13} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={isFiltered || idx === filtered.length - 1}
                      onClick={() => onMovePriority(camp.id, 'down', nextCamp?.id)}
                      title={
                        isFiltered
                          ? '전체 목록에서만 우선순위를 변경할 수 있습니다'
                          : '우선순위 아래로'
                      }
                      aria-label="우선순위 아래로"
                    >
                      <ArrowDown size={13} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => onSelectCampaign(camp)}
                    >
                      <Info size={13} />
                      <span>상세</span>
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </>
  );
}
