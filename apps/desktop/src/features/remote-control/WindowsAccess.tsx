import { useCallback, useEffect, useState } from 'react';
import { ArrowClockwise, ShieldCheck, ShieldChevron, Trash } from '@phosphor-icons/react';
import type { CoveUacServiceStatus, CoveWindowsAccess } from '../../../electron/remote-control-activation';

const localBridge = () => typeof window === 'undefined' ? undefined : window.coveRemoteControl;
const uacStatusChangedEvent = 'cove-uac-service-changed';
const emptyUacStatus: CoveUacServiceStatus = {
  supported: false,
  binaryAvailable: false,
  installed: false,
  running: false,
  pipeReady: false,
  needsUpdate: false,
  exeAuthorized: false,
  ready: false,
};

export function useUacServiceStatus() {
  const bridge = localBridge();
  const supported = Boolean(bridge?.supported && bridge.getUacServiceStatus);
  const [status, setStatus] = useState<CoveUacServiceStatus>(
    supported ? { ...emptyUacStatus, supported: true } : emptyUacStatus,
  );
  const [loading, setLoading] = useState(supported);
  const [revision, setRevision] = useState(0);

  const refresh = useCallback(() => {
    setRevision(value => value + 1);
  }, []);

  useEffect(() => {
    if (!supported || !bridge?.getUacServiceStatus) return;
    let active = true;
    setLoading(true);
    void bridge.getUacServiceStatus().then(
      next => { if (active) { setStatus(next); setLoading(false); } },
      () => { if (active) { setStatus({ ...emptyUacStatus, supported: true }); setLoading(false); } },
    );
    return () => { active = false; };
  }, [bridge, revision, supported]);

  useEffect(() => {
    if (!supported) return;
    const onChanged = () => setRevision(value => value + 1);
    window.addEventListener(uacStatusChangedEvent, onChanged);
    return () => window.removeEventListener(uacStatusChangedEvent, onChanged);
  }, [supported]);

  return { status, loading, refresh };
}

export function UacServiceSettingsCard({ controlled }: { controlled?: boolean }) {
  const bridge = localBridge();
  const { status, loading, refresh } = useUacServiceStatus();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  if (!status.supported || !bridge?.installUacService) return null;

  const install = async () => {
    if (busy || controlled) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await bridge.installUacService!();
      if (result.ok) {
        setNotice(status.installed ? 'UAC 安全桌面服务已更新并运行。' : 'UAC 安全桌面服务已启用并运行。');
        window.dispatchEvent(new Event(uacStatusChangedEvent));
      } else if (!result.cancelled) {
        setError(result.reason ?? '无法启用 UAC 安全桌面服务，请稍后重试。');
        refresh();
      }
    } catch {
      setError('无法启用 UAC 安全桌面服务，请稍后重试。');
    } finally {
      setBusy(false);
    }
  };

  const uninstall = async () => {
    if (busy || controlled || !bridge.uninstallUacService) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await bridge.uninstallUacService();
      if (result.ok) {
        setNotice('已停用并卸载 Cove UAC 安全桌面服务。');
        window.dispatchEvent(new Event(uacStatusChangedEvent));
      } else if (!result.cancelled) {
        setError(result.reason ?? '无法卸载 UAC 安全桌面服务。');
        refresh();
      }
    } catch {
      setError('无法卸载 UAC 安全桌面服务。');
    } finally {
      setBusy(false);
    }
  };

  const stateLabel = loading
    ? '检测中…'
    : !status.binaryAvailable
      ? '缺少组件'
      : status.ready
        ? '已就绪'
        : status.installed && (status.needsUpdate || !status.exeAuthorized)
          ? '需要更新授权'
          : status.installed && status.running
            ? '通道未就绪'
            : status.installed
              ? '未运行'
              : '未启用';

  return (
    <section className="uac-service-card">
      <div className="uac-service-header">
        <div>
          <h3>
            <ShieldCheck size={18} weight={status.ready ? 'fill' : 'regular'} />
            Cove 原生 UAC 安全桌面远控
          </h3>
          <p>
            内置 Windows 系统服务，不依赖外部远控软件。保持系统 UAC 和安全桌面全程开启；
            仅当你在远控审批弹窗中明确勾选允许时，指定的控制者才可在原 Cove 画面中看到真实 UAC 提示并手动选择「是」或「否」。
          </p>
        </div>
        <span className={`uac-status-pill ${status.ready ? 'is-ready' : 'is-inactive'}`}>
          {stateLabel}
        </span>
      </div>
      <ul className="uac-service-guarantees">
        <li>权限严格绑定当前一对一会话，断线、锁屏、撤权或退出后立即失效，不回放旧输入。</li>
        <li>在普通桌面与 UAC 安全桌面内，均可按 <b>Ctrl + Alt + Shift + X</b> 立即终止远控。</li>
      </ul>
      {error && <p className="field-error" role="alert">{error}</p>}
      {notice && <p className="uac-service-notice" role="status">{notice}</p>}
      <div className="uac-service-actions">
        {!status.ready && (
          <button
            type="button"
            className="primary-wide"
            disabled={busy || loading || controlled || !status.binaryAvailable}
            onClick={event => { if (event.isTrusted) void install(); }}
          >
            {busy ? '等待 Windows 确认…' : status.installed ? '更新并重新启用服务' : '启用 UAC 安全桌面服务'}
          </button>
        )}
        {status.installed && (
          <button
            type="button"
            disabled={busy || loading || controlled}
            onClick={event => { if (event.isTrusted) void uninstall(); }}
          >
            <Trash size={14} /> 停用并卸载
          </button>
        )}
        <button type="button" disabled={busy || loading} onClick={() => refresh()}>
          <ArrowClockwise size={14} /> 刷新状态
        </button>
      </div>
    </section>
  );
}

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
