import { useEffect, useRef } from 'react';
import { ExternalLink, X } from 'lucide-react';
import type { DropCampaign } from '../../shared/types';
import { formatDateTime } from '../utils/format';

interface CampaignDetailDialogProps {
  campaign: DropCampaign | null;
  hideSubOnlyDrops: boolean;
  claimingIds: Set<string>;
  onClose: () => void;
  onClaimDrop: (dropInstanceID: string) => void;
  onOpenExternal: (url: string) => void;
}

export function CampaignDetailDialog({
  campaign,
  hideSubOnlyDrops,
  claimingIds,
  onClose,
  onClaimDrop,
  onOpenExternal,
}: CampaignDetailDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (campaign) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [campaign]);

  // Light-dismiss fallback for browsers without closedby support
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;

    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      );
    };
    const onDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e)) dialog.close();
    };
    dialog.addEventListener('pointerdown', onDown);
    dialog.addEventListener('pointerup', onUp);
    return () => {
      dialog.removeEventListener('pointerdown', onDown);
      dialog.removeEventListener('pointerup', onUp);
    };
  }, []);

  const visibleDrops = campaign
    ? campaign.drops.filter((d) => !(hideSubOnlyDrops && d.isSubOnly))
    : [];

  return (
    <dialog
      ref={dialogRef}
      className="detail-dialog"
      aria-labelledby="campaign-dialog-title"
      {...({ closedby: 'any' } as Record<string, string>)}
      onClose={() => {
        if (dialogRef.current) {
          dialogRef.current.returnValue = '';
        }
        onClose();
      }}
    >
      {campaign && (
        <>
          <div className="dialog-head">
            <div>
              <div className="campaign-game">{campaign.game.displayName}</div>
              <h1 id="campaign-dialog-title" className="dialog-title">
                {campaign.name}
              </h1>
              <div className="setting-desc" style={{ marginTop: 4 }}>
                기간: {formatDateTime(campaign.startAt)} ~{' '}
                {formatDateTime(campaign.endAt)}
              </div>
            </div>
            <form method="dialog">
              <button
                type="submit"
                className="btn btn-sm"
                aria-label="닫기"
                autoFocus
              >
                <X size={16} />
              </button>
            </form>
          </div>

          <div className="dialog-body">
            {campaign.description && (
              <p style={{ margin: 0, color: '#cbd5e1', fontSize: 13 }}>
                {campaign.description}
              </p>
            )}

            <div>
              <h2 className="section-title" style={{ marginBottom: 8 }}>
                보상 목록 ({visibleDrops.length}개)
              </h2>
              <div className="list-stack">
                {visibleDrops.length === 0 ? (
                  <div className="empty-state">
                    상세 보상 정보가 아직 로드되지 않았습니다. 로그인 후 동기화해 주세요.
                  </div>
                ) : (
                  visibleDrops.map((drop) => {
                    const imgSrc =
                      drop.benefits[0]?.imageUrl || campaign.game.boxArtURL;
                    const isClaiming =
                      Boolean(drop.dropInstanceID) &&
                      claimingIds.has(drop.dropInstanceID!);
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
                        key={drop.id}
                        className={`drop-row ${
                          drop.isSubOnly
                            ? 'sub-only'
                            : drop.isClaimable
                              ? 'claimable'
                              : ''
                        }`}
                      >
                        {imgSrc ? (
                          <img src={imgSrc} alt="" className="drop-thumb" />
                        ) : (
                          <div className="drop-thumb" aria-hidden="true" />
                        )}
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 8,
                              flexWrap: 'wrap',
                            }}
                          >
                            <span style={{ fontWeight: 700 }}>{drop.name}</span>
                            {drop.isSubOnly ? (
                              <span className="badge badge-twitch">
                                구독 {drop.requiredSubs}회 전용 (자동 파밍 제외)
                              </span>
                            ) : drop.isClaimed ? (
                              <span className="badge badge-emerald">수령 완료</span>
                            ) : drop.isClaimable ? (
                              <span className="badge badge-emerald">수령 가능!</span>
                            ) : (
                              <span className="badge badge-info mono">
                                {drop.requiredMinutesWatched}분 시청
                              </span>
                            )}
                            {drop.preconditionDropIds.length > 0 &&
                              !drop.hasPreconditionsMet && (
                                <span className="badge badge-amber">
                                  선행 드롭스 필요
                                </span>
                              )}
                          </div>
                          {drop.isWatchable && (
                            <>
                              <div className="progress-track">
                                <div
                                  className="progress-fill"
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                              <div className="setting-desc mono" style={{ marginTop: 4 }}>
                                {drop.currentMinutesWatched} /{' '}
                                {drop.requiredMinutesWatched}분 ({pct}%)
                              </div>
                            </>
                          )}
                        </div>
                        {drop.isClaimable && drop.dropInstanceID && (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={isClaiming}
                            onClick={() => onClaimDrop(drop.dropInstanceID!)}
                          >
                            {isClaiming ? '수령 중...' : '지금 받기'}
                          </button>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            <div>
              <h2 className="section-title" style={{ marginBottom: 8 }}>
                참여 가능 채널
              </h2>
              {campaign.allowIsEnabled && campaign.allowedChannels.length > 0 ? (
                <div className="channel-chips">
                  {campaign.allowedChannels.map((ch) => (
                    <button
                      key={`${ch.id}-${ch.login}`}
                      type="button"
                      className="channel-chip"
                      onClick={() =>
                        onOpenExternal(`https://www.twitch.tv/${ch.login}`)
                      }
                    >
                      <span>{ch.displayName}</span>
                      <ExternalLink size={11} />
                    </button>
                  ))}
                </div>
              ) : (
                <div className="setting-desc">
                  <strong>{campaign.game.displayName}</strong> 카테고리의 모든{' '}
                  <strong>DropsEnabled</strong> 라이브 채널에서 진행됩니다.
                </div>
              )}
            </div>
          </div>

          <div className="dialog-foot">
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {campaign.detailsURL && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => onOpenExternal(campaign.detailsURL)}
                >
                  <ExternalLink size={13} />
                  <span>공식 안내</span>
                </button>
              )}
              {campaign.accountLinkURL && (
                <button
                  type="button"
                  className="btn btn-sm btn-amber"
                  onClick={() => onOpenExternal(campaign.accountLinkURL)}
                >
                  <ExternalLink size={13} />
                  <span>계정 연동 페이지</span>
                </button>
              )}
            </div>
            <form method="dialog">
              <button type="submit" className="btn">
                닫기
              </button>
            </form>
          </div>
        </>
      )}
    </dialog>
  );
}
