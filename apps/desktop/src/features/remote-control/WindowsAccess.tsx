import { useCallback, useEffect, useState } from 'react';
import { ArrowClockwise, ShieldCheck, ShieldChevron } from '@phosphor-icons/react';
import type { CoveWindowsAccess } from '../../../electron/remote-control-activation';

const localBridge = () => typeof window === 'undefined' ? undefined : window.coveRemoteControl;

export function useWindowsAccess() {
  const bridge = localBridge();
  const supported = !!(bridge?.supported && bridge.getWindowsAccess);
  const [access, setAccess] = useState<CoveWindowsAccess | 'checking'>(supported ? 'checking' : 'unsupported');
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => {
    setAccess('checking');
    setAttempt(previous => previous + 1);
  }, []);
  useEffect(() => {
    if (!supported || !bridge?.getWindowsAccess) return;
    let live = true;
    void bridge.getWindowsAccess().then(
      value => { if (live) setAccess(value); },
      () => { if (live) setAccess('unavailable'); },
    );
    return () => { live = false; };
  }, [attempt, bridge, supported]);
  return { access, retry };
}

export function AdministratorBadge() {
  const { access } = useWindowsAccess();
  if (access !== 'administrator') return null;
  return (
    <span className="cove-admin-badge" title="退出 Cove 后正常打开，即可恢复普通权限">
      <ShieldCheck weight="fill" size={14} />管理员
    </span>
  );
}

export function WindowsAccessAction({ variant, controlled, disabled }: {
  variant: 'menu' | 'settings' | 'notice';
  controlled?: boolean;
  disabled?: boolean;
}) {
  const { access, retry } = useWindowsAccess();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const reopen = localBridge()?.reopenAsAdministrator;
  if (!reopen || access === 'unsupported' || access === 'checking') return null;
  const elevated = access === 'administrator';
  const unavailable = access === 'unavailable';
  if (variant === 'notice' && elevated) return null;
  const label = elevated ? '已获管理员权限'
    : controlled && variant !== 'menu' ? '请先停止远控'
    : pending ? '等待本机确认…'
    : unavailable ? '重新检测权限' : '以管理员身份重启';
  const detail = elevated ? '退出 Cove 后正常打开可恢复普通权限'
    : controlled ? '请先停止远控，再以管理员身份重启 Cove'
    : unavailable ? '无法确认 Windows 权限，请重试或检查安装'
    : '用于远控任务管理器等高权限窗口';
  const Icon = elevated ? ShieldCheck : unavailable ? ArrowClockwise : ShieldChevron;
  const activate = async () => {
    if (pending || controlled || disabled || elevated) return;
    setError('');
    if (unavailable) { retry(); return; }
    setPending(true);
    try {
      const result = await reopen();
      if (!result.ok && result.reason) setError(result.reason);
    } catch {
      setError('无法重新打开 Cove，请稍后重试。');
    } finally { setPending(false); }
  };
  const action = (
    <button type="button" className={`windows-access-action access-${variant}${elevated ? ' is-elevated' : ''}`}
      disabled={disabled || pending || controlled || elevated} aria-busy={pending}
      title={detail} onClick={event => { if (event.isTrusted) void activate(); }}>
      <Icon size={variant === 'menu' ? 18 : 16} weight={elevated ? 'fill' : 'regular'} />
      {variant === 'menu' && controlled && !elevated
        ? <span>{label}<small>请先停止远控</small></span>
        : label}
    </button>
  );
  return <>
    {variant === 'settings' ? (
      <div className="settings-toggle-card windows-access-setting">
        <span><b>远控权限</b>{error
          ? <small className="access-error-note" role="alert">{error}</small>
          : <small>{detail}</small>}</span>
        {action}
      </div>
    ) : action}
    {variant !== 'settings' && error && <p className="windows-access-error" role="alert">{error}</p>}
  </>;
}
