import { useMemo } from 'react';
import {
  Crosshair,
  ExternalLink,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Square,
  Zap,
} from 'lucide-react';
import type { AppSnapshot, DropCampaign } from '../../shared/types';
import {
  computeUniqueAwardedDrops,
  formatRemainingTime,
  formatTimeOnly,
  formatViewers,
  isCampaignEnabledUI,
  isTarkovName,
} from '../utils/format';

interface DashboardViewProps {
  snapshot: AppSnapshot;
  onStart: () => void;
  onStop: () => void;
  onLogin: () => void;
  onSync: () => void;
  onPrioritizeTarkov: () => void;
  onSelectCampaign: (campaign: DropCampaign) => void;
  onOpenExternal: (url: string) => void;
}

export function DashboardView({
  snapshot,
  onStart,
  onStop,
  onLogin,
  onSync,
  onPrioritizeTarkov,
  onSelectCampaign,
  onOpenExternal,
}: DashboardViewProps) {
  const { miner, campaigns, settings, tarkovLiveChannels, claimHistory, gameEventDrops } =
    snapshot;

  const {
    activeCampaign,
    activeDrop,
    tarkovActive,
    tarkovLinked,
    tarkovFreeDrops,
    tarkovSubDrops,
    enabledQueue,
    claimableCount,
  } = useMemo(() => {
    const activeCamp =
      campaigns.find((c) => c.id === miner.currentCampaignId) ?? null;
    const activeD =
      activeCamp?.drops.find((d) => d.id === miner.currentDropId) ?? null;

    const tarkovAll = campaigns.filter((c) => isTarkovName(c.game.name));
    const tarkovAct = tarkovAll.filter((c) => c.status === 'ACTIVE');

    return {
      activeCampaign: activeCamp,
      activeDrop: activeD,
      tarkovActive: tarkovAct,
      tarkovLinked: tarkovAll.some((c) => c.isAccountConnected),
      tarkovFreeDrops: tarkovAct.flatMap((c) =>
        c.drops.filter((d) => d.isWatchable),
      ),
      tarkovSubDrops: tarkovAct.flatMap((c) =>
        c.drops.filter((d) => d.isSubOnly),
      ),
      enabledQueue: campaigns.filter(
        (c) => c.status === 'ACTIVE' && isCampaignEnabledUI(c, settings),
      ),
      claimableCount: campaigns.reduce(
        (sum, c) => sum + c.drops.filter((d) => d.isClaimable).length,
        0,
      ),
    };
  }, [campaigns, miner.currentCampaignId, miner.currentDropId, settings]);

  const { totalUnique: uniqueClaimedCount } = useMemo(
    () => computeUniqueAwardedDrops(claimHistory, gameEventDrops),
    [claimHistory, gameEventDrops],
  );

  const activeDropImg =
    activeDrop?.benefits[0]?.imageUrl || activeCampaign?.game.boxArtURL || '';

  const dropPct =
    activeDrop && activeDrop.requiredMinutesWatched > 0
      ? Math.min(
          100,
          Math.round(
            (activeDrop.currentMinutesWatched / activeDrop.requiredMinutesWatched) *
              100,
          ),
        )
      : 0;

  const etaMin =
    activeDrop && activeDrop.requiredMinutesWatched > activeDrop.currentMinutesWatched
      ? activeDrop.requiredMinutesWatched - activeDrop.currentMinutesWatched
      : 0;

  return (
    <>
      <div className="page-header">
        <div>
          <h2 className="page-title">대시보드</h2>
          <p className="page-desc">
            초경량 무영상(Streamless) 자동 적립 · 영상 트래픽 0B · 타르코프(Escape from Tarkov) 기본 우선 지원
          </p>
        </div>
        <div className="hero-controls">
          <button
            type="button"
            className="btn btn-sm"
            disabled={snapshot.isSyncing}
            onClick={onSync}
          >
            <RefreshCw size={14} className={snapshot.isSyncing ? 'spin' : ''} />
            <span>{snapshot.isSyncing ? '동기화 중...' : '지금 동기화'}</span>
          </button>
          {miner.lastSyncAt && (
            <span className="badge mono">
              마지막 동기화 {formatTimeOnly(miner.lastSyncAt)}
            </span>
          )}
        </div>
      </div>

      {/* Hero Booster Control Card */}
      <section className="hero-card" aria-label="자동 드롭스 제어">
        <div className="hero-top">
          <div className="hero-status-group">
            <div className="badge-row">
              <span
                className={`badge ${
                  miner.phase === 'probing'
                    ? 'badge-amber'
                    : miner.running
                      ? 'badge-emerald'
                      : 'badge-info'
                }`}
              >
                {miner.phase === 'probing'
                  ? '신규 드롭스 자동 탐색 중'
                  : miner.running
                    ? '자동 파밍 가동 중'
                    : '대기 상태'}
              </span>
              <span className="badge badge-info">무영상 · 0B</span>
              {miner.watcher.active && (
                <>
                  <span className="badge badge-twitch mono">
                    HLS {miner.watcher.hlsStatus ?? '대기'}
                  </span>
                  <span className="badge badge-emerald mono">
                    Beacon {miner.watcher.beaconStatus ?? '대기'}
                  </span>
                </>
              )}
              {settings.autoClaim && (
                <span className="badge badge-emerald">자동 수령 ON</span>
              )}
            </div>
            <h3 className="hero-title">
              {miner.watcher.active && miner.watcher.channelDisplayName
                ? `${miner.watcher.channelDisplayName} 적립 중 · ${miner.watcher.gameName ?? ''}`
                : miner.running
                  ? miner.statusText
                  : '영상 재생 없이 가볍게 트위치 드롭스를 자동 수령하세요'}
            </h3>
            <p className="hero-subtitle">
              {miner.watcher.active
                ? `${miner.watcher.streamTitle ?? ''} · 시청자 ${formatViewers(miner.watcher.viewersCount)}`
                : '공유기·안드로이드와 동일한 160p30 멀티청크 HLS HEAD + GQL sendSpadeEvents/Beacon 방식으로 영상 다운로드 없이 시청 시간을 적립합니다.'}
            </p>
          </div>

          <div className="hero-controls">
            {miner.watcher.active && miner.watcher.channelLogin && (
              <button
                type="button"
                className="btn"
                onClick={() =>
                  onOpenExternal(`https://www.twitch.tv/${miner.watcher.channelLogin}`)
                }
              >
                <ExternalLink size={16} />
                <span>브라우저에서 열기</span>
              </button>
            )}

            {!snapshot.isLoggedIn ? (
              <button
                type="button"
                className="btn btn-twitch btn-hero"
                onClick={onLogin}
              >
                <Zap size={18} />
                <span>Twitch 로그인 후 시작</span>
              </button>
            ) : miner.running ? (
              <button
                type="button"
                className="btn btn-danger btn-hero"
                onClick={onStop}
              >
                <Square size={18} />
                <span>자동 드롭스 중지</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary btn-hero"
                onClick={onStart}
              >
                <Play size={18} />
                <span>자동 드롭스 시작</span>
              </button>
            )}
          </div>
        </div>

        {activeDrop && activeCampaign && (
          <div className="active-drop-box">
            {activeDropImg ? (
              <img src={activeDropImg} alt="" className="drop-thumb" />
            ) : (
              <div className="drop-thumb" aria-hidden="true" />
            )}
            <div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <div style={{ fontWeight: 700 }}>
                  {activeCampaign.game.displayName} — {activeDrop.name}
                </div>
                <span className="mono" style={{ fontWeight: 800, color: '#34d399' }}>
                  {dropPct}%
                </span>
              </div>
              <div className="progress-track">
                <div
                  className="progress-fill"
                  style={{ width: `${dropPct}%` }}
                />
              </div>
              <div
                className="setting-desc mono"
                style={{ marginTop: 6, display: 'flex', justifyContent: 'space-between' }}
              >
                <span>
                  {activeDrop.currentMinutesWatched} / {activeDrop.requiredMinutesWatched}분 시청 완료
                </span>
                <span>{etaMin > 0 ? `약 ${etaMin}분 남음` : '수령 대기 중'}</span>
              </div>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onSelectCampaign(activeCampaign)}
            >
              상세
            </button>
          </div>
        )}
      </section>

      {/* Escape from Tarkov Dedicated Banner */}
      <section className="tarkov-banner" aria-label="Escape from Tarkov 드롭스 현황">
        <div className="tarkov-header">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <h3 className="tarkov-title">
              <Crosshair size={18} />
              <span>Escape from Tarkov 드롭스 상태</span>
              {tarkovActive.length > 0 ? (
                <span className="badge badge-amber">
                  진행 중 {tarkovActive.length}개 캠페인
                </span>
              ) : (
                <span className="badge">현재 대기 중</span>
              )}
            </h3>
            <div className="badge-row">
              {snapshot.isLoggedIn ? (
                tarkovLinked ? (
                  <span className="badge badge-emerald">
                    <ShieldCheck size={12} />
                    <span>BSG 타르코프 계정 연동됨</span>
                  </span>
                ) : (
                  <span className="badge badge-danger">
                    <ShieldAlert size={12} />
                    <span>BSG 계정 연동 확인 필요 (미연동 시 인게임 수령 불가)</span>
                  </span>
                )
              ) : (
                <span className="badge badge-info">
                  로그인 전 실시간 공개 드롭스 미리보기 표시 중
                </span>
              )}
              <span className="badge badge-emerald mono">
                무료 시청 보상 {tarkovFreeDrops.length}개
              </span>
              {tarkovSubDrops.length > 0 && (
                <span className="badge badge-twitch mono">
                  구독 전용 보상 {tarkovSubDrops.length}개 (자동 제외)
                </span>
              )}
            </div>
          </div>

          <div className="hero-controls">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() =>
                onOpenExternal('https://www.escapefromtarkov.com/profile')
              }
            >
              <ExternalLink size={13} />
              <span>BSG 프로필 연동</span>
            </button>
            <button
              type="button"
              className="btn btn-sm btn-amber"
              onClick={onPrioritizeTarkov}
            >
              <Crosshair size={13} />
              <span>타르코프만 우선 파밍</span>
            </button>
          </div>
        </div>

        {tarkovActive.length > 0 && (
          <div className="list-stack">
            {tarkovActive.map((camp) => {
              const freeCount = camp.drops.filter((d) => d.isWatchable).length;
              const subCount = camp.drops.filter((d) => d.isSubOnly).length;
              return (
                <div
                  key={camp.id}
                  className="queue-row"
                  style={{ background: 'rgb(11 14 20 / 0.55)' }}
                >
                  {camp.game.boxArtURL ? (
                    <img src={camp.game.boxArtURL} alt="" className="boxart-sm" />
                  ) : (
                    <div className="boxart-sm" aria-hidden="true" />
                  )}
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 700 }} className="truncate">
                      {camp.name}
                    </div>
                    <div className="setting-desc">
                      무료 시청 {freeCount}개 · 구독 전용 {subCount}개 ·{' '}
                      {formatRemainingTime(camp.endAt)}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => onSelectCampaign(camp)}
                  >
                    상세 보기
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Stats */}
      <section className="stats-grid" aria-label="요약 통계">
        <div className="stat-card">
          <div className="stat-label">활성 파밍 큐</div>
          <div className="stat-value mono">{enabledQueue.length}개</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">수령 대기 보상</div>
          <div
            className="stat-value mono"
            style={{ color: claimableCount > 0 ? '#34d399' : undefined }}
          >
            {claimableCount}개
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">누적 획득 기록 (중복 제외)</div>
          <div className="stat-value mono">{uniqueClaimedCount}개</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">타르코프 Drops 방송</div>
          <div className="stat-value mono" style={{ color: '#fbbf24' }}>
            {tarkovLiveChannels.length}개
          </div>
        </div>
      </section>

      <div className="dash-columns">
        {/* Queue */}
        <section className="card">
          <div className="section-head">
            <h3 className="section-title">우선순위 파밍 큐</h3>
            <span className="badge mono">{enabledQueue.length}개 활성</span>
          </div>
          {enabledQueue.length === 0 ? (
            <div className="empty-state">
              현재 활성화된 진행 중 캠페인이 없습니다. 캠페인 목록 탭에서 원하는 게임을 켜 주세요.
            </div>
          ) : (
            <div className="list-stack">
              {enabledQueue.slice(0, 6).map((camp, idx) => {
                const watchable = camp.drops.filter((d) => d.isWatchable);
                const done = watchable.filter((d) => d.isClaimed).length;
                return (
                  <div key={camp.id} className="queue-row">
                    <span
                      className="badge mono"
                      style={{ minWidth: 28, justifyContent: 'center' }}
                    >
                      #{idx + 1}
                    </span>
                    {camp.game.boxArtURL ? (
                      <img src={camp.game.boxArtURL} alt="" className="boxart-sm" />
                    ) : (
                      <div className="boxart-sm" aria-hidden="true" />
                    )}
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontWeight: 700, fontSize: 13 }} className="truncate">
                        {camp.game.displayName} — {camp.name}
                      </div>
                      <div className="setting-desc">
                        무료 보상 {done}/{watchable.length} 완료 ·{' '}
                        {formatRemainingTime(camp.endAt)}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => onSelectCampaign(camp)}
                    >
                      보기
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Live Tarkov Channels */}
        <section className="card">
          <div className="section-head">
            <h3 className="section-title">실시간 타르코프 DropsEnabled 방송</h3>
            <span className="badge badge-amber mono">
              TOP {Math.min(6, tarkovLiveChannels.length)}
            </span>
          </div>
          {tarkovLiveChannels.length === 0 ? (
            <div className="empty-state">
              실시간 타르코프 DropsEnabled 방송을 불러오는 중입니다.
            </div>
          ) : (
            <div className="list-stack">
              {tarkovLiveChannels.slice(0, 6).map((ch) => (
                <div key={ch.id} className="queue-row">
                  <span className="live-dot" aria-hidden="true" />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        gap: 8,
                        fontWeight: 700,
                        fontSize: 13,
                      }}
                    >
                      <span className="truncate">{ch.displayName}</span>
                      <span className="mono" style={{ color: '#94a3b8', fontSize: 12 }}>
                        {formatViewers(ch.viewersCount)}
                      </span>
                    </div>
                    <div className="setting-desc truncate">{ch.title}</div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() =>
                      onOpenExternal(`https://www.twitch.tv/${ch.login}`)
                    }
                    title="브라우저에서 열기"
                    aria-label={`${ch.displayName} 방송 열기`}
                  >
                    <ExternalLink size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </>
  );
}
