import { useCallback, useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { AppSettings, AppSnapshot, DropCampaign } from '../shared/types';
import { CampaignDetailDialog } from './components/CampaignDetailDialog';
import { CampaignsView } from './components/CampaignsView';
import { DashboardView } from './components/DashboardView';
import { DeviceAuthDialog } from './components/DeviceAuthDialog';
import { InventoryView } from './components/InventoryView';
import { SettingsLogsView } from './components/SettingsLogsView';
import { Sidebar, type NavTab } from './components/Sidebar';

interface ToastState {
  id: number;
  type: 'error' | 'success' | 'info';
  message: string;
}

export function App() {
  const [snapshot, setSnapshot] = useState<AppSnapshot | null>(null);
  const [initError, setInitError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<NavTab>('dashboard');
  const [selectedCampaignId, setSelectedCampaignId] = useState<string | null>(
    null,
  );
  const [loginDialogOpen, setLoginDialogOpen] = useState(false);
  const [claimingIds, setClaimingIds] = useState<Set<string>>(() => new Set());
  const [toast, setToast] = useState<ToastState | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const requestedDetailIdsRef = useRef<Set<string>>(new Set());

  const showToast = useCallback(
    (type: ToastState['type'], message: string) => {
      if (toastTimerRef.current) {
        window.clearTimeout(toastTimerRef.current);
      }
      setToast({ id: Date.now(), type, message });
      toastTimerRef.current = window.setTimeout(() => {
        toastTimerRef.current = null;
        setToast(null);
      }, 4500);
    },
    [],
  );

  const loadSnapshot = useCallback(() => {
    setInitError(null);
    return window.autoDrops
      .getSnapshot()
      .then((snap) => {
        if (snap) setSnapshot(snap);
        else setInitError('초기 상태를 불러오지 못했습니다.');
      })
      .catch((err) => {
        setInitError(String(err instanceof Error ? err.message : err));
      });
  }, []);

  useEffect(() => {
    let mounted = true;
    void window.autoDrops
      .getSnapshot()
      .then((snap) => {
        if (!mounted) return;
        if (snap) setSnapshot(snap);
        else setInitError('초기 상태를 불러오지 못했습니다.');
      })
      .catch((err) => {
        if (!mounted) return;
        setInitError(String(err instanceof Error ? err.message : err));
      });

    const unsubscribe = window.autoDrops.onStateUpdate((next) => {
      if (mounted) setSnapshot(next);
    });
    return () => {
      mounted = false;
      unsubscribe();
      if (toastTimerRef.current) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const runAction = useCallback(
    async <T,>(
      fn: () => Promise<T>,
      opts?: {
        onErrorPrefix?: string;
        showResultToast?: boolean;
      },
    ): Promise<T | undefined> => {
      try {
        const res = await fn();
        if (
          res &&
          typeof res === 'object' &&
          'ok' in res &&
          (res as { ok?: unknown }).ok === false
        ) {
          const msg = (res as { message?: string }).message ?? '요청 처리에 실패했습니다.';
          showToast('error', msg);
        } else if (
          opts?.showResultToast &&
          res &&
          typeof res === 'object' &&
          'message' in res &&
          typeof (res as { message?: unknown }).message === 'string' &&
          (res as { message: string }).message
        ) {
          showToast('success', (res as { message: string }).message);
        }
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(
          'error',
          opts?.onErrorPrefix ? `${opts.onErrorPrefix}: ${msg}` : msg,
        );
        return undefined;
      }
    },
    [showToast],
  );

  const handleClaimDrop = useCallback(
    async (dropInstanceID: string) => {
      setClaimingIds((prev) => {
        if (prev.has(dropInstanceID)) return prev;
        const next = new Set(prev);
        next.add(dropInstanceID);
        return next;
      });
      try {
        await runAction(() => window.autoDrops.claimDrop(dropInstanceID), {
          onErrorPrefix: '수령 요청 실패',
          showResultToast: true,
        });
      } finally {
        setClaimingIds((prev) => {
          if (!prev.has(dropInstanceID)) return prev;
          const next = new Set(prev);
          next.delete(dropInstanceID);
          return next;
        });
      }
    },
    [runAction],
  );

  const currentUserId = snapshot?.user?.id ?? null;
  const currentLoggedIn = snapshot?.isLoggedIn ?? false;

  useEffect(() => {
    requestedDetailIdsRef.current.clear();
  }, [currentLoggedIn, currentUserId]);

  const handleSelectCampaign = useCallback(
    (camp: DropCampaign) => {
      setSelectedCampaignId(camp.id);
      if (
        snapshot?.isLoggedIn &&
        camp.drops.length === 0 &&
        !requestedDetailIdsRef.current.has(camp.id)
      ) {
        requestedDetailIdsRef.current.add(camp.id);
        void runAction(() => window.autoDrops.ensureCampaignDetails(camp.id), {
          onErrorPrefix: '캠페인 상세 조회 실패',
        }).then((res) => {
          if (!res?.ok) {
            requestedDetailIdsRef.current.delete(camp.id);
          }
        });
      }
    },
    [snapshot?.isLoggedIn, runAction],
  );

  if (initError) {
    return (
      <div
        style={{
          height: '100%',
          display: 'grid',
          placeItems: 'center',
          padding: 24,
          textAlign: 'center',
        }}
      >
        <div className="card" style={{ maxWidth: 420 }}>
          <h2 style={{ marginTop: 0, fontSize: 18 }}>초기화 오류</h2>
          <p className="setting-desc" style={{ marginBottom: 16 }}>
            {initError}
          </p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void loadSnapshot()}
          >
            다시 시도
          </button>
        </div>
      </div>
    );
  }

  if (!snapshot) {
    return (
      <div
        style={{
          height: '100%',
          display: 'grid',
          placeItems: 'center',
          color: '#94a3b8',
        }}
      >
        AutoDrops 초기화 중...
      </div>
    );
  }

  const selectedCampaign: DropCampaign | null = selectedCampaignId
    ? snapshot.campaigns.find((c) => c.id === selectedCampaignId) ?? null
    : null;

  const handleUpdateSettings = (partial: Partial<AppSettings>) =>
    runAction(() => window.autoDrops.updateSettings(partial), {
      onErrorPrefix: '설정 저장 실패',
    });

  const handleOpenLogin = () => {
    setLoginDialogOpen(true);
    void runAction(() => window.autoDrops.startDeviceAuth(), {
      onErrorPrefix: '기기 로그인 시작 실패',
    });
  };

  const handleCloseLogin = () => {
    setLoginDialogOpen(false);
    if (snapshot.deviceAuth.status === 'pending') {
      void window.autoDrops.cancelDeviceAuth();
    }
  };

  return (
    <div className="app-shell">
      <Sidebar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        snapshot={snapshot}
        onLogin={handleOpenLogin}
        onLogout={() =>
          void runAction(() => window.autoDrops.logout(), {
            onErrorPrefix: '로그아웃 실패',
          })
        }
        onSync={() =>
          void runAction(() => window.autoDrops.syncNow(), {
            onErrorPrefix: '동기화 실패',
          })
        }
      />

      <main className="main-content">
        {activeTab === 'dashboard' && (
          <DashboardView
            snapshot={snapshot}
            onStart={() =>
              void runAction(() => window.autoDrops.startMining(), {
                onErrorPrefix: '파밍 시작 실패',
              })
            }
            onStop={() =>
              void runAction(() => window.autoDrops.stopMining(), {
                onErrorPrefix: '파밍 중지 실패',
              })
            }
            onLogin={handleOpenLogin}
            onSync={() =>
              void runAction(() => window.autoDrops.syncNow(), {
                onErrorPrefix: '동기화 실패',
              })
            }
            onPrioritizeTarkov={() =>
              void runAction(() => window.autoDrops.prioritizeTarkovOnly(), {
                onErrorPrefix: '우선순위 변경 실패',
              })
            }
            onSelectCampaign={handleSelectCampaign}
            onOpenExternal={(url) =>
              void runAction(() => window.autoDrops.openExternal(url), {
                onErrorPrefix: '외부 링크 열기 실패',
              })
            }
          />
        )}

        {activeTab === 'campaigns' && (
          <CampaignsView
            snapshot={snapshot}
            onToggleCampaign={(id, enabled) =>
              void runAction(() => window.autoDrops.toggleCampaign(id, enabled), {
                onErrorPrefix: '캠페인 설정 실패',
              })
            }
            onMovePriority={(id, dir, targetId) =>
              void runAction(
                () => window.autoDrops.moveCampaignPriority(id, dir, targetId),
                { onErrorPrefix: '우선순위 이동 실패' },
              )
            }
            onSelectCampaign={handleSelectCampaign}
          />
        )}

        {activeTab === 'inventory' && (
          <InventoryView
            snapshot={snapshot}
            claimingIds={claimingIds}
            onClaimDrop={(instanceId) => void handleClaimDrop(instanceId)}
          />
        )}

        {activeTab === 'settings' && (
          <SettingsLogsView
            snapshot={snapshot}
            onUpdateSettings={handleUpdateSettings}
            onClearLogs={() =>
              void runAction(() => window.autoDrops.clearLogs(), {
                onErrorPrefix: '로그 초기화 실패',
              })
            }
          />
        )}
      </main>

      <CampaignDetailDialog
        campaign={selectedCampaign}
        hideSubOnlyDrops={snapshot.settings.hideSubOnlyDrops}
        claimingIds={claimingIds}
        onClose={() => setSelectedCampaignId(null)}
        onClaimDrop={(instanceId) => void handleClaimDrop(instanceId)}
        onOpenExternal={(url) =>
          void runAction(() => window.autoDrops.openExternal(url), {
            onErrorPrefix: '외부 링크 열기 실패',
          })
        }
      />

      <DeviceAuthDialog
        open={loginDialogOpen}
        deviceAuth={snapshot.deviceAuth}
        onClose={handleCloseLogin}
        onRetry={() =>
          void runAction(() => window.autoDrops.startDeviceAuth(), {
            onErrorPrefix: '기기 로그인 재시도 실패',
          })
        }
        onLoginWithToken={(token) =>
          runAction(() => window.autoDrops.loginWithToken(token), {
            onErrorPrefix: '토큰 로그인 실패',
          })
        }
        onOpenExternal={(url) =>
          void runAction(() => window.autoDrops.openExternal(url), {
            onErrorPrefix: '외부 링크 열기 실패',
          })
        }
      />

      {toast && (
        <div
          className={`toast-banner toast-${toast.type}`}
          role="status"
          aria-live="polite"
        >
          <span>{toast.message}</span>
          <button
            type="button"
            className="toast-close"
            onClick={() => setToast(null)}
            aria-label="알림 닫기"
          >
            <X size={14} />
          </button>
        </div>
      )}
    </div>
  );
}

export default App;
