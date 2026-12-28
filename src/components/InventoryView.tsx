import { useMemo, useRef, useState } from 'react';
import { CheckCircle2, Gift } from 'lucide-react';
import type { AppSnapshot } from '../../shared/types';
import { computeUniqueAwardedDrops, formatDateTime } from '../utils/format';

interface InventoryViewProps {
  snapshot: AppSnapshot;
  claimingIds: Set<string>;
  onClaimDrop: (dropInstanceID: string) => void;
}

type InventoryTab = 'progress' | 'history';

export function InventoryView({
  snapshot,
  claimingIds,
  onClaimDrop,
}: InventoryViewProps) {
  const [tab, setTab] = useState<InventoryTab>('progress');
  const progressTabRef = useRef<HTMLButtonElement>(null);
  const historyTabRef = useRef<HTMLButtonElement>(null);

  const { claimable, watching } = useMemo(() => {
    const items = snapshot.campaigns.flatMap((campaign) =>
      campaign.drops
        .filter((drop) => {
          if (drop.isClaimed) return false;
          if (snapshot.settings.hideSubOnlyDrops && drop.isSubOnly) return false;
          // Always surface claimable drops (even on expired campaigns);
          // only show active campaigns in the watching/waiting section.
          if (drop.isClaimable) return true;
          if (campaign.status !== 'ACTIVE') return false;
          return (
            drop.isWatchable ||
            drop.currentMinutesWatched > 0 ||
            (drop.isSubOnly && !snapshot.settings.hideSubOnlyDrops)
          );
        })
        .map((drop) => ({ campaign, drop })),
    );

    return {
      claimable: items.filter((i) => i.drop.isClaimable),
      watching: items.filter((i) => !i.drop.isClaimable),
    };
  }, [snapshot.campaigns, snapshot.settings.hideSubOnlyDrops]);

  const { totalUnique, uniqueGameEventDrops } = useMemo(
    () =>
      computeUniqueAwardedDrops(
        snapshot.claimHistory,
        snapshot.gameEventDrops,
      ),
    [snapshot.claimHistory, snapshot.gameEventDrops],
  );

  const handleTabKeyDown = (e: React.KeyboardEvent, current: InventoryTab) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const next: InventoryTab = current === 'progress' ? 'history' : 'progress';
      setTab(next);
      (next === 'progress' ? progressTabRef : historyTabRef).current?.focus();
    }
  };

  return (
    <>
      <div className="page-header">
        <div>
          <h2 className="page-title">인벤토리 & 기록</h2>
          <p className="page-desc">
            수령 가능한 드롭스를 자동/수동으로 받고 획득 완료 기록을 확인합니다.
          </p>
        </div>
        <span className="badge badge-emerald mono">
          자동 수령 {snapshot.settings.autoClaim ? 'ON' : 'OFF'}
        </span>
      </div>

      <div className="card" style={{ paddingTop: 6 }}>
        <div role="tablist" aria-label="인벤토리 탭" className="tablist">
          <button
            ref={progressTabRef}
            type="button"
            role="tab"
            id="inv-progress-tab"
            className="tab-btn"
            aria-selected={tab === 'progress'}
            tabIndex={tab === 'progress' ? 0 : -1}
            onClick={() => setTab('progress')}
            onKeyDown={(e) => handleTabKeyDown(e, 'progress')}
          >
            진행 중 / 수령 가능 ({claimable.length + watching.length})
          </button>
          <button
            ref={historyTabRef}
            type="button"
            role="tab"
            id="inv-history-tab"
            className="tab-btn"
            aria-selected={tab === 'history'}
            tabIndex={tab === 'history' ? 0 : -1}
            onClick={() => setTab('history')}
            onKeyDown={(e) => handleTabKeyDown(e, 'history')}
          >
            획득 완료 기록 ({totalUnique})
          </button>
        </div>

        <div
          role="tabpanel"
          aria-labelledby="inv-progress-tab"
          hidden={tab !== 'progress'}
        >
          <div className="tab-panel-inner">
            {claimable.length > 0 && (
              <div>
                <h3 className="section-title" style={{ marginBottom: 8, color: '#34d399' }}>
                  지금 수령 가능 ({claimable.length}개)
                </h3>
                <div className="list-stack">
                  {claimable.map(({ campaign, drop }) => {
                    const imgSrc =
                      drop.benefits[0]?.imageUrl || campaign.game.boxArtURL;
                    const isClaiming =
                      Boolean(drop.dropInstanceID) &&
                      claimingIds.has(drop.dropInstanceID!);
                    return (
                      <div key={`${campaign.id}-${drop.id}`} className="drop-row claimable">
                        {imgSrc ? (
                          <img src={imgSrc} alt="" className="drop-thumb" />
                        ) : (
                          <div className="drop-thumb" aria-hidden="true" />
                        )}
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div className="campaign-game">{campaign.game.displayName}</div>
                          <div style={{ fontWeight: 700 }}>{drop.name}</div>
                          <div className="setting-desc">{campaign.name}</div>
                        </div>
                        {drop.dropInstanceID && (
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={isClaiming}
                            onClick={() => onClaimDrop(drop.dropInstanceID!)}
                          >
                            <Gift size={14} />
                            <span>{isClaiming ? '수령 중...' : '지금 받기'}</span>
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div>
              <h3 className="section-title" style={{ marginBottom: 8 }}>
                시청 대기 / 진행 중 ({watching.length}개)
              </h3>
              {watching.length === 0 ? (
                <div className="empty-state">
                  현재 진행 중인 무료 시청 드롭스가 없습니다.
                </div>
              ) : (
                <div className="list-stack">
                  {watching.map(({ campaign, drop }) => {
                    const imgSrc =
                      drop.benefits[0]?.imageUrl || campaign.game.boxArtURL;
                    const pct =
                      drop.requiredMinutesWatched > 0
                        ? Math.min(
                            100,
                            Math.round(
                              (drop.currentMinutesWatched /
                                drop.requiredMinutesWatched) *
                                100,
                            ),
                          )
                        : 0;
                    return (
                      <div
                        key={`${campaign.id}-${drop.id}`}
                        className={`drop-row ${drop.isSubOnly ? 'sub-only' : ''}`}
                      >
                        {imgSrc ? (
                          <img src={imgSrc} alt="" className="drop-thumb" />
                        ) : (
                          <div className="drop-thumb" aria-hidden="true" />
                        )}
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                            <span style={{ fontWeight: 700 }}>
                              {campaign.game.displayName} — {drop.name}
                            </span>
                            {drop.isSubOnly ? (
                              <span className="badge badge-twitch">구독 전용</span>
                            ) : (
                              <span className="badge mono">{pct}%</span>
                            )}
                          </div>
                          {drop.isWatchable && (
                            <>
                              <div className="progress-track">
                                <div className="progress-fill" style={{ width: `${pct}%` }} />
                              </div>
                              <div className="setting-desc mono" style={{ marginTop: 4 }}>
                                {drop.currentMinutesWatched} / {drop.requiredMinutesWatched}분
                              </div>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>

        <div
          role="tabpanel"
          aria-labelledby="inv-history-tab"
          hidden={tab !== 'history'}
        >
          <div className="tab-panel-inner">
            {snapshot.claimHistory.length > 0 && (
              <div>
                <h3 className="section-title" style={{ marginBottom: 8 }}>
                  AutoDrops 수령 기록 ({snapshot.claimHistory.length}개)
                </h3>
                <div className="list-stack">
                  {snapshot.claimHistory.map((item) => (
                    <div key={item.id} className="drop-row">
                      {item.imageUrl ? (
                        <img src={item.imageUrl} alt="" className="drop-thumb" />
                      ) : (
                        <div className="drop-thumb" aria-hidden="true" />
                      )}
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="campaign-game">{item.gameName}</div>
                        <div style={{ fontWeight: 700 }}>{item.dropName}</div>
                        <div className="setting-desc">{item.campaignName}</div>
                      </div>
                      <div style={{ textAlign: 'right' }}>
                        <span className="badge badge-emerald">
                          <CheckCircle2 size={11} />
                          <span>{item.source === 'auto' ? '자동 수령' : '수동 수령'}</span>
                        </span>
                        <div className="setting-desc mono" style={{ marginTop: 4 }}>
                          {formatDateTime(item.claimedAt)}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div>
              <h3 className="section-title" style={{ marginBottom: 8 }}>
                기타 Twitch 계정 획득 내역 ({uniqueGameEventDrops.length}개)
              </h3>
              {uniqueGameEventDrops.length === 0 ? (
                <div className="empty-state">
                  {snapshot.isLoggedIn
                    ? '중복되지 않은 추가 Twitch 획득 내역이 없습니다.'
                    : 'Twitch 계정에 로그인하면 기존 획득 내역이 표시됩니다.'}
                </div>
              ) : (
                <div className="list-stack">
                  {uniqueGameEventDrops.map((ged) => (
                    <div key={ged.id} className="drop-row">
                      {ged.imageUrl ? (
                        <img src={ged.imageUrl} alt="" className="drop-thumb" />
                      ) : (
                        <div className="drop-thumb" aria-hidden="true" />
                      )}
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="campaign-game">{ged.gameName}</div>
                        <div style={{ fontWeight: 700 }}>{ged.name}</div>
                        <div className="setting-desc mono">수량: {ged.totalCount}개</div>
                      </div>
                      <span className="badge mono">
                        {formatDateTime(ged.lastAwardedAt)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
