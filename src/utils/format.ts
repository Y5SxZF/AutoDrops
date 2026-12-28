import type {
  AppSettings,
  ClaimedHistoryItem,
  DropCampaign,
  GameEventDrop,
} from '../../shared/types';

export function isTarkovName(name: string | null | undefined): boolean {
  const n = (name ?? '').trim().toLowerCase();
  return n === 'escape from tarkov' || n.startsWith('escape from tarkov:');
}

export function isCampaignEnabledUI(
  campaign: DropCampaign,
  settings: AppSettings,
): boolean {
  if (settings.disabledCampaignIds.includes(campaign.id)) return false;
  if (settings.enabledCampaignIds.includes(campaign.id)) return true;
  if (settings.tarkovWatchlistAutoStart && isTarkovName(campaign.game.name)) {
    return true;
  }
  const gn = campaign.game.name.trim().toLowerCase();
  return settings.enabledGameNames.some((g) => g.trim().toLowerCase() === gn);
}

export function computeUniqueAwardedDrops(
  claimHistory: ClaimedHistoryItem[],
  gameEventDrops: GameEventDrop[],
): { totalUnique: number; uniqueGameEventDrops: GameEventDrop[] } {
  const claimedIds = new Set<string>();
  const claimedGameNameKeys = new Set<string>();

  for (const item of claimHistory) {
    if (item.dropId) claimedIds.add(item.dropId);
    const gameKey = item.gameName.trim().toLowerCase();
    if (item.dropName) {
      claimedGameNameKeys.add(`${gameKey}::${item.dropName.trim().toLowerCase()}`);
    }
    if (item.benefitName) {
      claimedGameNameKeys.add(`${gameKey}::${item.benefitName.trim().toLowerCase()}`);
    }
  }

  const uniqueGameEventDrops = gameEventDrops.filter((ged) => {
    if (claimedIds.has(ged.id)) return false;
    const key = `${ged.gameName.trim().toLowerCase()}::${ged.name.trim().toLowerCase()}`;
    return !claimedGameNameKeys.has(key);
  });

  return {
    totalUnique: claimHistory.length + uniqueGameEventDrops.length,
    uniqueGameEventDrops,
  };
}

export function formatRemainingTime(endAt: string | null): string {
  if (!endAt) return '기한 미정';
  const diffMs = Date.parse(endAt) - Date.now();
  if (!Number.isFinite(diffMs)) return '기한 미정';
  if (diffMs <= 0) return '종료됨';
  const totalMin = Math.floor(diffMs / 60000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}일 ${hours}시간 남음`;
  if (hours > 0) return `${hours}시간 ${mins}분 남음`;
  return `${mins}분 남음`;
}

export function formatDateTime(iso: string | null): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleString('ko-KR', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatTimeOnly(iso: string | null): string {
  if (!iso) return '--:--:--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  return d.toLocaleTimeString('ko-KR', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatViewers(count: number): string {
  if (count >= 10000) return `${(count / 10000).toFixed(1)}만명`;
  return `${count.toLocaleString('ko-KR')}명`;
}
