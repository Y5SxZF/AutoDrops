import { useEffect, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, KeyRound, RefreshCw, X } from 'lucide-react';
import type { DeviceAuthState } from '../../shared/types';

interface DeviceAuthDialogProps {
  open: boolean;
  deviceAuth: DeviceAuthState;
  onClose: () => void;
  onRetry: () => void;
  onLoginWithToken: (token: string) => Promise<{ ok: boolean; message?: string } | undefined>;
  onOpenExternal: (url: string) => void;
}

export function DeviceAuthDialog({
  open,
  deviceAuth,
  onClose,
  onRetry,
  onLoginWithToken,
  onOpenExternal,
}: DeviceAuthDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [copied, setCopied] = useState(false);
  const [manualToken, setManualToken] = useState('');
  const [manualBusy, setManualBusy] = useState(false);
  const [manualError, setManualError] = useState<string | null>(null);
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        dialog.showModal();
      }
      setManualError(null);
      setCopied(false);
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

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

  useEffect(() => {
    if (!open || deviceAuth.status !== 'pending' || !deviceAuth.expiresAt) return;
    const timer = window.setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open, deviceAuth.status, deviceAuth.expiresAt]);

  useEffect(() => {
    if (open && deviceAuth.status === 'success') {
      const timer = window.setTimeout(() => onClose(), 700);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [open, deviceAuth.status, onClose]);

  const copyCode = async (): Promise<void> => {
    if (!deviceAuth.userCode) return;
    try {
      await navigator.clipboard.writeText(deviceAuth.userCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleCopyAndOpen = async (): Promise<void> => {
    await copyCode();
    onOpenExternal(deviceAuth.verificationUri ?? 'https://www.twitch.tv/activate');
  };

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualToken.trim()) return;
    setManualBusy(true);
    setManualError(null);
    try {
      const res = await onLoginWithToken(manualToken.trim());
      if (res?.ok) {
        setManualToken('');
      } else {
        setManualError(res?.message ?? '토큰 로그인에 실패했습니다.');
      }
    } finally {
      setManualBusy(false);
    }
  };

  const remainingSec =
    deviceAuth.expiresAt && deviceAuth.status === 'pending'
      ? Math.max(0, deviceAuth.expiresAt - nowSec)
      : 0;
  const remMin = Math.floor(remainingSec / 60);
  const remS = remainingSec % 60;

  return (
    <dialog
      ref={dialogRef}
      className="detail-dialog"
      style={{ width: 'min(520px, 92vw)' }}
      aria-labelledby="device-auth-title"
      {...({ closedby: 'any' } as Record<string, string>)}
      onClose={() => {
        if (dialogRef.current) {
          dialogRef.current.returnValue = '';
        }
        onClose();
      }}
    >
      <div className="dialog-head">
        <div>
          <div className="campaign-game" style={{ color: '#c4b5fd' }}>
            TV Device OAuth
          </div>
          <h1 id="device-auth-title" className="dialog-title">
            Twitch 기기 로그인
          </h1>
          <div className="setting-desc" style={{ marginTop: 4 }}>
            비밀번호를 저장하지 않고 브라우저에서 안전하게 승인합니다.
          </div>
        </div>
        <form method="dialog">
          <button type="submit" className="btn btn-sm" aria-label="닫기">
            <X size={16} />
          </button>
        </form>
      </div>

      <div className="dialog-body">
        {deviceAuth.status === 'pending' && deviceAuth.userCode ? (
          <>
            <div className="code-big mono">{deviceAuth.userCode}</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-twitch"
                style={{ flex: 1 }}
                autoFocus
                onClick={() => void handleCopyAndOpen()}
              >
                <ExternalLink size={15} />
                <span>코드 복사 &amp; twitch.tv/activate 열기</span>
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => void copyCode()}
              >
                {copied ? <Check size={15} /> : <Copy size={15} />}
                <span>{copied ? '복사됨' : '복사'}</span>
              </button>
            </div>
            <div
              className="setting-desc mono"
              style={{ textAlign: 'center' }}
            >
              승인 대기 중 · 남은 시간 {remMin}:{String(remS).padStart(2, '0')}
            </div>
          </>
        ) : deviceAuth.status === 'success' ? (
          <div className="empty-state" style={{ color: '#34d399', borderColor: 'rgb(16 185 129 / 0.4)' }}>
            로그인 완료! 잠시 후 창이 닫힙니다.
          </div>
        ) : deviceAuth.status === 'expired' || deviceAuth.status === 'error' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="empty-state" style={{ color: '#fca5a5', borderColor: 'rgb(239 68 68 / 0.4)' }}>
              {deviceAuth.message || '인증 코드를 발급받지 못했습니다.'}
            </div>
            <button
              type="button"
              className="btn btn-primary"
              autoFocus
              onClick={onRetry}
            >
              <RefreshCw size={15} />
              <span>새 코드 발급</span>
            </button>
          </div>
        ) : (
          <div className="empty-state">인증 코드를 발급받는 중...</div>
        )}

        <details className="details-box">
          <summary style={{ cursor: 'pointer', fontSize: 12, color: '#94a3b8' }}>
            <KeyRound size={12} style={{ verticalAlign: 'middle', marginRight: 6 }} />
            고급: OAuth 토큰 직접 입력
          </summary>
          <form
            onSubmit={(e) => void handleManualSubmit(e)}
            style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 10 }}
          >
            <input
              type="password"
              className="text-input"
              placeholder="OAuth access token 붙여넣기"
              value={manualToken}
              onChange={(e) => setManualToken(e.target.value)}
            />
            {manualError && (
              <div style={{ color: '#fca5a5', fontSize: 12 }}>{manualError}</div>
            )}
            <button
              type="submit"
              className="btn btn-sm"
              disabled={manualBusy || !manualToken.trim()}
            >
              {manualBusy ? '확인 중...' : '토큰으로 로그인'}
            </button>
          </form>
        </details>
      </div>

      <div className="dialog-foot">
        <span className="setting-desc">
          {deviceAuth.message || '기기 인증 대기 중'}
        </span>
        <form method="dialog">
          <button type="submit" className="btn">
            닫기
          </button>
        </form>
      </div>
    </dialog>
  );
}
