import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Download,
  ExternalLink,
  FileText,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  X,
} from 'lucide-react';
import packageInfo from '../../../../package.json';
import {
  OFFICIAL_RELEASE_URL,
  requiresClientUpgrade,
  type ClientUpgradeRequirement,
} from '../clientVersion';
import { getServerDownloadUrl, SERVER_DOWNLOAD_LINKS_ENABLED } from '../serverUpdateUrl';
import {
  UPDATE_CENTER_OPEN_EVENT,
  UPDATE_STEPS,
  formatTransferPercent,
  isUpdateBusy,
  openUpdateDetails,
  openUpdateSettings,
  updateHasDetails,
  updateStepIndex,
  updateWaitWarning,
  updateDownloadNotice,
  type UpdateState,
} from '../update';
import '../../../styles/ui-v2.css';
import type { UpdateSettings } from '../../../../electron/update-settings-types';
import { normalizeUpdateServerUrl } from '../../../../electron/update-server-url';
import { readPrefillPreference, UpdateSourceSettings } from './UpdateSourceSettings';

const initialState: UpdateState = { status: 'idle' };

function statusTitle(state: UpdateState): string {
  switch (state.status) {
    case 'checking':
      return '正在检查更新';
    case 'available':
      return '正在准备下载';
    case 'downloading':
      return '正在传输安装包';
    case 'finalizing':
      return '传输完成，正在校验';
    case 'downloaded':
      return '更新已就绪';
    case 'installing':
      return '正在启动安装程序';
    case 'not-available':
      return 'Cove 已是最新版本';
    case 'error':
      return '更新未完成';
    case 'disabled':
      return '暂时无法检查更新';
    default:
      return 'Cove 更新';
  }
}

function compactStatusMessage(state: UpdateState): string {
  switch (state.status) {
    case 'checking':
      return '正在检查可用的新版本。';
    case 'available':
      return state.version ? `发现 v${state.version}，准备下载。` : '发现新版本，准备下载。';
    case 'downloading':
      return state.percent == null
        ? '正在下载更新包。'
        : `正在下载更新包 · ${formatTransferPercent(state.percent)}`;
    case 'finalizing':
      return '下载完成，正在校验并准备安装。';
    case 'downloaded':
      return '更新包已经准备好，可以重启更新。';
    case 'installing':
      return '安装程序启动后，Cove 将退出并完成更新。';
    case 'not-available':
      return '当前已经是最新版本。';
    case 'disabled':
      return state.message ?? '当前环境没有提供应用内更新服务。';
    case 'error':
      return state.message ?? '更新失败，可以重试或查看详细信息。';
    default:
      return '检查是否有可用的新版本。';
  }
}

function bytes(value?: number): string {
  if (value == null || !Number.isFinite(value)) return '未知';
  return value >= 1024 * 1024
    ? `${(value / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(0, value / 1024).toFixed(1)} KB`;
}

function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

function statusTone(state: UpdateState): 'error' | 'success' | 'progress' | 'neutral' {
  if (state.status === 'error' || state.status === 'disabled') return 'error';
  if (state.status === 'downloaded' || state.status === 'not-available') return 'success';
  if (isUpdateBusy(state.status)) return 'progress';
  return 'neutral';
}

function StatusIcon({ state }: { state: UpdateState }) {
  const tone = statusTone(state);
  return (
    <span className={`update-status-icon tone-${tone}`} aria-hidden="true">
      {state.status === 'error' || state.status === 'disabled' ? (
        <AlertCircle size={19} />
      ) : state.status === 'downloaded' || state.status === 'not-available' ? (
        <CheckCircle2 size={19} />
      ) : state.status === 'downloading' ? (
        <Download size={19} />
      ) : isUpdateBusy(state.status) ? (
        <LoaderCircle size={19} className="update-status-spin" />
      ) : (
        <RefreshCw size={19} />
      )}
    </span>
  );
}

function UpdateProgress({
  state,
  clock,
  compact = false,
}: {
  state: UpdateState;
  clock: number;
  compact?: boolean;
}) {
  const stepIndex = updateStepIndex(state);
  const warning = updateWaitWarning(state, clock);
  const downloadNotice = updateDownloadNotice(state);
  const stageMs = clock - (state.stageStartedAt ?? clock);
  const sinceActivity = clock - (state.lastActivityAt ?? clock);
  const recentSpeed = sinceActivity < 5000 ? state.bytesPerSecond : undefined;
  const eta =
    state.status === 'downloading' &&
    recentSpeed &&
    recentSpeed > 0 &&
    state.total != null &&
    state.transferred != null
      ? Math.ceil(Math.max(0, state.total - state.transferred) / recentSpeed) * 1000
      : null;
  const transferring = state.status === 'downloading';
  const showTransfer = state.percent != null && stepIndex >= 2;
  const indeterminate =
    state.status === 'checking' ||
    state.status === 'available' ||
    state.status === 'finalizing' ||
    state.status === 'installing';
  const stepLabel = stepIndex >= 0 ? UPDATE_STEPS[stepIndex].label : '检查更新';

  if (compact) {
    if (!showTransfer && !indeterminate) return null;
    return (
      <div className="update-status-progress">
        {downloadNotice && <p className="update-stage-time" role="status">{downloadNotice}</p>}
        <div
          className="update-progress-track"
          role="progressbar"
          aria-label={transferring ? '安装包传输进度' : stepLabel}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={indeterminate ? undefined : state.percent}
        >
          <span
            className={indeterminate ? 'indeterminate' : ''}
            style={indeterminate ? undefined : { width: `${state.percent ?? 0}%` }}
          />
        </div>
        {showTransfer && (
          <div className="update-progress-caption">
            <span>
              {formatTransferPercent(state.percent)} · {bytes(state.transferred)} /{' '}
              {bytes(state.total)}
            </span>
            {transferring && (
              <span>{eta != null ? `剩余约 ${duration(eta)}` : '计算剩余时间…'}</span>
            )}
          </div>
        )}
      </div>
    );
  }

  // 详情卡片只在确有进度、阶段或错误可展示时出现；空闲、最新版本或更新服务
  // 不可用等状态下不应留下一个空白框。
  if (!updateHasDetails(state, clock)) return null;

  return (
    <div className="update-details-progress">
      {downloadNotice && <p className="update-warning" role="status">{downloadNotice}</p>}
      {state.fallbackCode && <p className="update-stage-time">回退原因：{state.fallbackCode}</p>}
      {stepIndex >= 0 && (
        <ol className="update-step-list" aria-label="更新阶段">
          {UPDATE_STEPS.map((step, index) => {
            const current = index === stepIndex;
            const failed = current && state.status === 'error';
            const complete = index < stepIndex || (current && state.status === 'downloaded');
            return (
              <li
                key={step.status}
                aria-current={current ? 'step' : undefined}
                className={failed ? 'failed' : complete ? 'complete' : current ? 'current' : ''}
              >
                <span>
                  {failed ? (
                    <AlertCircle size={14} />
                  ) : complete ? (
                    <Check size={14} />
                  ) : current && isUpdateBusy(state.status) ? (
                    <LoaderCircle size={14} className="update-status-spin" />
                  ) : (
                    index + 1
                  )}
                </span>
                {step.label}
              </li>
            );
          })}
        </ol>
      )}

      {(showTransfer || indeterminate) && (
        <div className="update-detail-transfer">
          <div
            className="update-progress-track"
            role="progressbar"
            aria-label={transferring ? '安装包传输进度' : stepLabel}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={indeterminate ? undefined : state.percent}
          >
            <span
              className={indeterminate ? 'indeterminate' : ''}
              style={indeterminate ? undefined : { width: `${state.percent ?? 0}%` }}
            />
          </div>
          {showTransfer && (
            <div className="update-progress-caption">
              <span>
                已传输 {bytes(state.transferred)} / {bytes(state.total)}
              </span>
              <span>{formatTransferPercent(state.percent)}（传输）</span>
            </div>
          )}
          {transferring && (
            <div className="update-progress-caption muted">
              <span>{recentSpeed != null ? `${bytes(recentSpeed)}/s` : '速度：等待新数据'}</span>
              <span>{eta != null ? `预计剩余 ${duration(eta)}` : '预计剩余：计算中'}</span>
            </div>
          )}
        </div>
      )}

      {isUpdateBusy(state.status) && (
        <p className="update-stage-time">当前阶段已用时 {duration(stageMs)}</p>
      )}
      {warning && (
        <p className="update-warning" role="status">
          {warning}
        </p>
      )}
      {state.status === 'error' && <p className="update-error-stage">失败阶段：{stepLabel}</p>}
      {state.errorDetail && (
        <details className="update-error-detail">
          <summary>错误详情{state.errorCode ? ` · ${state.errorCode}` : ''}</summary>
          <pre>{state.errorDetail}</pre>
        </details>
      )}
      {stepIndex >= 0 && state.status !== 'downloaded' && (
        <p className="update-details-note">
          {state.status === 'installing'
            ? '安装过程由系统安装程序接管。'
            : '切换页面不会中断更新。安装包校验完成后即可重启更新。'}
        </p>
      )}
    </div>
  );
}

export function UpdateCenter({
  embedded = false,
  allowDetails = true,
  serverURL,
  requiredUpgrade,
  onRetryVersion,
}: {
  embedded?: boolean;
  serverURL?: string;
  allowDetails?: boolean;
  requiredUpgrade?: ClientUpgradeRequirement;
  onRetryVersion?: () => Promise<unknown>;
}) {
  const [state, setState] = useState<UpdateState>(initialState);
  const [open, setOpen] = useState(false);
  const [clock, setClock] = useState(Date.now);
  const [actionError, setActionError] = useState('');
  const [settings, setSettings] = useState<UpdateSettings | null>(null);
  const [settingsError, setSettingsError] = useState('');
  const manualCheckRef = useRef(false);
  const dismissedRef = useRef(false);
  const popoverRef = useRef<HTMLElement | null>(null);
  const previousStatusRef = useRef(state.status);
  const requiredCheckRef = useRef('');

  const checkNow = useCallback(async (recheckVersion = true, source: 'preferred' | 'github' | 'automatic' = 'preferred') => {
    manualCheckRef.current = true;
    dismissedRef.current = false;
    setActionError('');
    if (!embedded) setOpen(true);
    // A user retry can confirm a server rollback. Failure keeps the existing
    // gate; it must not delay the first automatic update discovery.
    if (recheckVersion && requiredUpgrade) {
      try { await onRetryVersion?.(); } catch { /* A failed probe does not lift the gate or prevent a download retry. */ }
    }
    const updater = window.coveUpdater;
    if (!updater) {
      setState({ status: 'disabled', message: '当前环境没有提供应用内更新服务。' });
      return;
    }
    try {
      setState(await (source === 'github' ? updater.checkGithub()
        : source === 'automatic' ? updater.checkAutomatically() : updater.checkNow()));
    } catch (cause) {
      setState({
        status: 'error',
        failedStage: 'checking',
        message: cause instanceof Error ? cause.message : '检查更新失败，请稍后重试。',
      });
    }
  }, [embedded, onRetryVersion, requiredUpgrade]);

  // Profile shortcuts and compact retries have no visible URL field. Ask for
  // confirmation in the source form before using a suggested chat server.
  const checkFromShortcut = useCallback(async () => {
    if (readPrefillPreference() && normalizeUpdateServerUrl(serverURL)) {
      try {
        const current = await window.coveUpdater?.getSettings();
        if (!current?.serverUrl) {
          if (allowDetails) openUpdateDetails();
          else openUpdateSettings();
          return;
        }
      } catch {
        setActionError('读取更新设置失败，请打开更新设置后重试。');
        setOpen(true);
        return;
      }
    }
    await checkNow();
  }, [allowDetails, checkNow, serverURL]);

  useEffect(() => {
    let active = true;
    const updater = window.coveUpdater;
    if (!updater?.getSettings) {
      setSettingsError('请重启客户端后使用更新设置。');
      return;
    }
    void updater.getSettings().then(value => { if (active) setSettings(value); })
      .catch(() => { if (active) setSettingsError('读取更新设置失败，请关闭后重试。'); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (embedded || !requiredUpgrade || !settings?.automaticEnabled) {
      requiredCheckRef.current = '';
      return;
    }
    const key = `${requiredUpgrade.serverURL}|${requiredUpgrade.minimumClientVersion}`;
    if (requiredCheckRef.current === key) return;
    requiredCheckRef.current = key;
    void checkNow(false, 'automatic');
  }, [checkNow, embedded, requiredUpgrade, settings?.automaticEnabled]);

  useEffect(() => {
    const updater = window.coveUpdater;
    let active = true;
    if (updater) {
      void updater
        .getState()
        .then((next) => {
          if (!active) return;
          setState(next);
          if (
            !embedded &&
            [
              'available',
              'downloading',
              'finalizing',
              'downloaded',
              'installing',
              'error',
            ].includes(next.status)
          )
            setOpen(true);
        })
        .catch(() => undefined);
    }
    const unsubscribe = updater?.onState((next) => {
      setState(next);
      const important =
        next.status !== previousStatusRef.current &&
        (next.status === 'downloaded' || next.status === 'error');
      previousStatusRef.current = next.status;
      if (
        !embedded &&
        (important ||
          (!dismissedRef.current &&
            ['available', 'downloading', 'finalizing', 'installing'].includes(next.status)) ||
          (manualCheckRef.current && ['not-available', 'error', 'disabled'].includes(next.status)))
      ) {
        setOpen(true);
      }
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [embedded]);

  useEffect(() => {
    if (embedded) return;
    const handleOpen = () => { void checkFromShortcut(); };
    window.addEventListener(UPDATE_CENTER_OPEN_EVENT, handleOpen);
    return () => window.removeEventListener(UPDATE_CENTER_OPEN_EVENT, handleOpen);
  }, [checkFromShortcut, embedded]);

  useEffect(() => {
    if ((!embedded && !open) || !isUpdateBusy(state.status)) return;
    setClock(Date.now());
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [embedded, open, state.status]);

  // 点击更新浮窗以外的任何位置即关闭，和其余弹窗保持一致。
  useEffect(() => {
    if (embedded || !open || requiredUpgrade) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && popoverRef.current?.contains(target)) return;
      dismissedRef.current = true;
      manualCheckRef.current = false;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [embedded, open, requiredUpgrade]);

  const installNow = async () => {
    setActionError('');
    if (requiredUpgrade && (!state.version || requiresClientUpgrade(requiredUpgrade, state.version))) {
      setActionError('下载的版本尚未满足服务器要求，请下载所需正式版本。');
      return;
    }
    try {
      const updater = window.coveUpdater;
      if (!updater) throw new Error('当前环境没有安装服务。');
      const accepted = await updater.installNow();
      setState(await updater.getState());
      if (!accepted) setActionError('安装请求未成功，请检查当前阶段和错误详情。');
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : '无法启动安装，请查看更新日志。');
    }
  };

  const openLog = async () => {
    setActionError('');
    try {
      if (!(await window.coveUpdater?.openLog?.()))
        setActionError('暂时无法打开更新日志，或日志文件尚未创建。');
    } catch {
      setActionError('打开更新日志失败。日志通常位于 %APPDATA%/cove-client/updater.log。');
    }
  };

  const openRelease = async (source: 'github' | 'cloud') => {
    setActionError('');
    const githubBase = 'https://github.com/LumineTraveller/Cove/releases';
    const url =
      source === 'cloud'
        ? getServerDownloadUrl(settings?.serverUrl ?? '')
        : state.version && /^\d+\.\d+\.\d+$/.test(state.version)
        ? `${githubBase}/tag/v${state.version}`
        : githubBase;
    if (!url) {
      setActionError('服务器下载地址无效，无法打开下载页面。');
      return;
    }
    try {
      if (window.coveShell) {
        if (!(await window.coveShell.openExternal(url))) throw new Error();
      } else window.open(url, '_blank', 'noopener,noreferrer');
    } catch {
      setActionError('无法打开发布页，请稍后再试。');
    }
  };

  const openRequiredDownload = async () => {
    setActionError('');
    const url = requiredUpgrade?.downloadUrl ?? OFFICIAL_RELEASE_URL;
    try {
      if (window.coveShell) {
        if (!(await window.coveShell.openExternal(url))) throw new Error();
      } else window.open(url, '_blank', 'noopener,noreferrer');
    } catch { setActionError('无法打开下载入口，请稍后再试。'); }
  };

  const closeStatus = () => {
    if (requiredUpgrade) return;
    dismissedRef.current = true;
    manualCheckRef.current = false;
    setOpen(false);
  };
  const showDetails = () => {
    closeStatus();
    openUpdateDetails();
  };
  const retryLabel = state.status === 'not-available' ? '重新检查' : '检查更新';
  const currentVersion = `Cove v${packageInfo.version}`;
  const targetVersion = state.version && state.version !== packageInfo.version ? ` → v${state.version}` : '';
  const busy = isUpdateBusy(state.status);
  const readyForInstall = state.status === 'downloaded' || state.status === 'installing';
  const installable = !requiredUpgrade || Boolean(state.version && !requiresClientUpgrade(requiredUpgrade, state.version));
  const upgradeNotice = requiredUpgrade ? (
    <p className="update-warning" role="alert">
      服务器要求 Cove {requiredUpgrade.minimumClientVersion} 或更高版本，已暂停连接。
      登录记录已保留；下载完成后请选择重启并更新。
      {state.status === 'not-available' && '当前更新源尚未提供所需版本，请重试或手动下载。'}
      {state.status === 'downloaded' && !installable && '当前下载包尚未满足要求，请使用正式下载入口。'}
    </p>
  ) : null;

  if (!embedded && !open && !requiredUpgrade) return null;

  if (embedded) {
    return (
      <section className="update-center-details" aria-label="Cove 更新详情">
        {!readyForInstall && (
          <UpdateSourceSettings settings={settings} currentServerUrl={serverURL} busy={busy} loadError={settingsError}
            onSaved={setSettings} onCheck={() => checkNow()} />
        )}
        <div className="update-details-summary">
          <StatusIcon state={state} />
          <div className="update-details-summary-copy" aria-live="polite">
            <strong>{requiredUpgrade ? '需要更新 Cove' : statusTitle(state)}</strong>
            <small>
              {currentVersion}
              {targetVersion}
              {state.sourceLabel ? ` · ${state.sourceLabel}` : ''}
            </small>
            <p>{state.message ?? compactStatusMessage(state)}</p>
          </div>
        </div>

        {upgradeNotice}

        {readyForInstall && (
          <div className="update-details-actions">
            {state.status === 'downloaded' && installable && (
              <button
                type="button"
                className="update-primary-action"
                onClick={() => {
                  void installNow();
                }}
              >
                <RotateCcw size={16} />
                重启并更新
              </button>
            )}
            {state.status === 'installing' && (
              <button type="button" className="update-primary-action" disabled>
                <LoaderCircle size={16} className="update-status-spin" />
                正在启动安装…
              </button>
            )}
          </div>
        )}
        {actionError && (
          <p className="update-action-error" role="alert">
            {actionError}
          </p>
        )}

        <UpdateProgress state={state} clock={clock} />
        <details className="update-manual-tools">
          <summary>排查与手动下载</summary>
          <div>
            {!readyForInstall && (
              <button type="button" disabled={busy || !settings} onClick={() => void checkNow(true, 'github')}>
                <Download size={14} />仅用 GitHub 检查并下载
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                void openLog();
              }}
            >
              <FileText size={14} />
              打开更新日志
            </button>
            <button
              type="button"
              onClick={() => {
                void openRelease('github');
              }}
            >
              <ExternalLink size={14} />
              GitHub 发布页
            </button>
            {SERVER_DOWNLOAD_LINKS_ENABLED && Boolean(settings?.serverUrl) && (
              <button
                type="button"
                onClick={() => {
                  void openRelease('cloud');
                }}
              >
                <ExternalLink size={14} />
                从服务器下载
              </button>
            )}
          </div>
          <p>
            分享错误详情或 updater.log 可帮助定位停在何处。手动下载请选择 Windows 客户端 .exe
            安装包；这不会取消当前后台更新。
          </p>
        </details>
      </section>
    );
  }

  return (
    <aside className="update-status-popover" aria-label="Cove 更新状态" ref={popoverRef}>
      <div className="update-status-heading">
        <StatusIcon state={state} />
        <div className="update-status-heading-copy" aria-live="polite">
          <strong>{requiredUpgrade ? '需要更新 Cove' : statusTitle(state)}</strong>
          <small>
            {currentVersion}
            {targetVersion}
            {state.sourceLabel ? ` · ${state.sourceLabel}` : ''}
          </small>
        </div>
        {!requiredUpgrade && <button
          type="button"
          className="update-status-close"
          onClick={closeStatus}
          aria-label="关闭更新提示"
        >
          <X size={16} />
        </button>}
      </div>
      <p className="update-status-message">{compactStatusMessage(state)}</p>
      {upgradeNotice}
      <UpdateProgress state={state} clock={clock} compact />
      {actionError && (
        <p className="update-action-error" role="alert">
          {actionError}
        </p>
      )}
      <div className="update-status-actions">
        {state.status === 'downloaded' && installable && (
          <button
            type="button"
            className="update-primary-action"
            onClick={() => {
              void installNow();
            }}
          >
            <RotateCcw size={15} />
            重启并更新
          </button>
        )}
        {state.status === 'installing' && (
          <button type="button" className="update-primary-action" disabled>
            <LoaderCircle size={15} className="update-status-spin" />
            正在安装…
          </button>
        )}
        {['error', 'not-available', 'idle', 'disabled'].includes(state.status) && (
          <button
            type="button"
            className="update-secondary-action"
            onClick={() => {
              void checkFromShortcut();
            }}
          >
            <RefreshCw size={15} />
            {retryLabel}
          </button>
        )}
        {allowDetails && (
          <button type="button" className="update-details-action" onClick={showDetails}>
            <FileText size={15} />
            详细信息
          </button>
        )}
        {!allowDetails && (
          <button type="button" className="update-details-action" aria-haspopup="dialog" onClick={openUpdateSettings}>
            <FileText size={15} />更新设置
          </button>
        )}
        {requiredUpgrade && (
          <>
            <button type="button" className="update-secondary-action" onClick={() => void openRequiredDownload()}>
              <ExternalLink size={15} />正式下载入口
            </button>
            <button type="button" className="update-details-action" onClick={() => void openRelease('github')}>
              GitHub 发布页
            </button>
          </>
        )}
      </div>
    </aside>
  );
}
