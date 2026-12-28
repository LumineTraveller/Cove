import {
  ArrowRight,
  Clock3,
  Copy,
  Headphones,
  LoaderCircle,
  LockKeyhole,
  LogIn,
  Mail,
  MessageCircle,
  Minus,
  MonitorPlay,
  Server,
  Sparkles,
  Square,
  UserRound,
  WifiOff,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import {
  clearAccountSession,
  disconnectAccountSession,
  enrichRememberedLoginIdentities,
  forgetRememberedLogin,
  loginAccount,
  normalizeLoginServer,
  readAccountSession,
  readRememberedLogins,
  registerAccount,
  rememberAccountSession,
  rememberAccountSessionResolved,
  validAccountEmail,
  type RememberedLogin,
} from '../features/accounts/accountAuth';
import { ServerCertificateToggle } from '../features/connection/components/ServerCertificateToggle';
import { createConnectionDeadline } from '../features/connection/connectionDeadline';
import {
  hasServerCertificateException,
  saveServerCertificateException,
} from '../features/connection/serverCertificate';
import {
  clearServerAccessToken,
  clearRememberedServerAccess,
  ensureServerAccess,
  forgetServerAccess,
  hasServerAccessForAccount,
  normalizeServerSecurityURL,
  readServerSecurityStatus,
  rememberServerAccess,
  requiresServerAccessRecovery,
  restoreServerAccess,
  serverFetch,
  type ServerSecurityStatus,
} from '../features/connection/serverSecurity';
import { createSessionRegistration } from '../features/connection/sessionRegistration';
import {
  applyServerAccessToSocket,
  getClientId,
  getServerURL,
  socket,
} from '../features/connection/socket';
import {
  clearProfile,
  MAX_PERSISTED_AVATAR_DATA_URL_LENGTH,
  persistProfile,
  readProfile,
} from '../features/profiles/profile';
import ChatRoomV2 from '../features/rooms/ChatRoomV2';
import RoomList from '../features/rooms/RoomList';
import {
  applyTheme,
  readTheme,
  THEME_STORAGE_KEY,
  type AppTheme,
} from '../features/settings/theme';
import { UpdateCenter } from '../features/updates/components/UpdateCenter';
import { LoginUpdateSettings } from '../features/updates/components/LoginUpdateSettings';
import {
  CLIENT_UPGRADE_EVENT,
  createClientVersionGate,
  fetchClientVersionPolicy,
  type ClientUpgradeRequirement,
} from '../features/updates/clientVersion';
import type { UserProfile } from '../types';
import { clearAccountPasswords, passwordMemoryStatus, readAccountPassword, removeAccountPassword,
  saveAuthenticatedAccountPassword, PASSWORD_MEMORY_UNAVAILABLE, PASSWORD_MEMORY_FAILED } from '../features/accounts/accountPasswordMemory';
import '../features/accounts/accountPasswordMemory.css';
import { createStartupLoginCheck } from '../features/accounts/startupLogin';
import { AdministratorBadge } from '../features/remote-control/WindowsAccess';

const checkStartupLogin = createStartupLoginCheck({
  restore: restoreServerAccess,
  status: (server, signal) => readServerSecurityStatus(server, signal),
  reject: forgetServerAccess,
});

const DEFAULT_SERVER =
  import.meta.env.VITE_COVE_DEFAULT_SERVER || import.meta.env.VITE_SERVER_URL || 'http://localhost:3001';
// Engine.IO detects a half-open connection after its ping interval and timeout.
// Keep retrying past that window and the server's 5s disconnect grace period.
const SESSION_RETRY_LIMIT = 28;
type ConnectionProblem = 'timeout' | 'registration' | 'registration-timeout' | 'session-in-use' | null;
type ServerSecurityProbe =
  | { phase: 'idle' | 'checking' | 'invalid' | 'unavailable'; status?: undefined }
  | { phase: 'ready'; status: ServerSecurityStatus };

function describeSocketDisconnect(reason: string): string {
  const explanation =
    reason === 'ping timeout'
      ? 'Socket.IO 心跳超时；可能是网络丢包/切换，也可能是代理或服务端未及时响应'
      : reason === 'transport close'
      ? '底层网络传输已关闭；可能是网络切换、代理断开或服务端关闭连接'
      : reason === 'transport error'
      ? '底层网络传输发生错误'
      : reason === 'io server disconnect'
      ? '服务器主动断开了 Socket.IO 信令连接（不是普通网络超时）'
      : reason === 'io client disconnect'
      ? '客户端代码主动关闭了 Socket.IO 信令连接'
      : 'Socket.IO 信令连接断开';
  return `${explanation}（${reason || '未提供原因'}）`;
}

function describeSocketConnectError(cause: Error & { data?: { code?: string } }): string {
  const code = cause.data?.code;
  return `Socket.IO 握手失败${code ? `（${code}）` : ''}：${cause.message || '未提供错误信息'}`;
}

function WindowTitleBar({ showBrand = true }: { showBrand?: boolean }) {
  const [maximized, setMaximized] = useState(false);
  const windowApi = window.coveWindow;

  useEffect(() => {
    if (!windowApi) return;
    void windowApi.isMaximized().then(setMaximized);
    return windowApi.onState(setMaximized);
  }, [windowApi]);

  const toggleMaximize = () => {
    if (!windowApi) return;
    void windowApi.toggleMaximize().then(setMaximized);
  };

  return (
    <div
      className={`cove-window-titlebar ${maximized ? 'is-maximized' : ''}`}
      onDoubleClick={toggleMaximize}
    >
      {showBrand && (
        <span className="cove-window-brand">
          <img src="./assets/cove-icon.png" alt="" aria-hidden="true" />
          <span className="cove-window-title">Cove</span>
        </span>
      )}
      <div className="cove-window-controls">
        <AdministratorBadge />
        <button
          type="button"
          onClick={() => void windowApi?.minimize()}
          aria-label="最小化"
          title="最小化"
        >
          <Minus size={15} />
        </button>
        <button
          type="button"
          onClick={toggleMaximize}
          aria-label={maximized ? '还原窗口' : '最大化'}
          title={maximized ? '还原窗口' : '最大化'}
        >
          {maximized ? <Copy size={13} /> : <Square size={13} />}
        </button>
        <button
          type="button"
          className="close"
          onClick={() => void windowApi?.close()}
          aria-label="关闭窗口"
          title="关闭窗口"
        >
          <X size={16} />
        </button>
      </div>
    </div>
  );
}

export default function App() {
  const [rememberedLogins, setRememberedLogins] = useState(readRememberedLogins);
  const [theme, setTheme] = useState<AppTheme>(readTheme);
  const [profile, setProfile] = useState<UserProfile>(
    () => readAccountSession(getServerURL())?.profile ?? readProfile(),
  );
  const serverUrl = localStorage.getItem('cove_server_url') ?? '';
  const [connected, setConnected] = useState<boolean | null>(null);
  const [startupState, setStartupState] = useState<'checking' | 'ready' | 'login' | 'offline'>('checking');
  const [startupRetry, setStartupRetry] = useState(0);
  const startupGeneration = useRef(0);
  const authAttempt = useRef(0);
  const [draftName, setDraftName] = useState('');
  const [draftEmail, setDraftEmail] = useState(
    () =>
      rememberedLogins.find((entry) => entry.serverUrl === normalizeLoginServer(getServerURL()))
        ?.email ??
      rememberedLogins[0]?.email ??
      '',
  );
  const [draftPassword, setDraftPassword] = useState('');
  const [rememberPassword, setRememberPassword] = useState(false);
  const [passwordMemoryAvailable, setPasswordMemoryAvailable] = useState(false);
  const [passwordMemoryNotice, setPasswordMemoryNotice] = useState('');
  const passwordFillGeneration = useRef(0);
  const passwordMemoryResultRevision = useRef(0);
  const serverRestoreAbort = useRef<AbortController | null>(null);
  const securityProbeAbort = useRef<AbortController | null>(null);
  const [passwordRestoreVersion, setPasswordRestoreVersion] = useState(0);
  useEffect(() => {
    let active = true;
    const revision = ++passwordMemoryResultRevision.current;
    void passwordMemoryStatus().then(result => {
      if (active && revision === passwordMemoryResultRevision.current) {
        setPasswordMemoryAvailable(result.available);
        if (!result.available) setPasswordMemoryNotice(PASSWORD_MEMORY_UNAVAILABLE);
      }
    });
    return () => { active = false; passwordFillGeneration.current += 1; };
  }, []);
  const invalidatePasswordFill = () => {
    authAttempt.current += 1;
    serverRestoreAbort.current?.abort();
    // An edit during submission must also cancel a pending password exchange.
    // Ordinary email edits leave the server probe and manual server fields alone.
    if (authPending) {
      securityProbeAbort.current?.abort();
      clearServerAccessToken(draftUrl);
      setSecurityProbeRetry(value => value + 1);
    }
    setAuthPending(false);
    passwordFillGeneration.current += 1;
    setRememberPassword(false);
    setDraftPassword('');
  };
  const [draftServerPassword, setDraftServerPassword] = useState('');
  const [draftBootstrapToken, setDraftBootstrapToken] = useState('');
  const [serverSecurityProbe, setServerSecurityProbe] = useState<ServerSecurityProbe>({
    phase: 'idle',
  });
  const [serverUnlockRequired, setServerUnlockRequired] = useState(false);
  const [securityProbeRetry, setSecurityProbeRetry] = useState(0);
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [showServerHistory, setShowServerHistory] = useState(false);
  const [authPending, setAuthPending] = useState(false);
  const [authError, setAuthError] = useState('');
  const [draftUrl, setDraftUrl] = useState(
    () =>
      localStorage.getItem('cove_server_url') ?? rememberedLogins[0]?.serverUrl ?? DEFAULT_SERVER,
  );
  const normalizedDraftServer = normalizeServerSecurityURL(draftUrl);
  const previousDraftServer = useRef(normalizedDraftServer);
  const draftEmailRef = useRef(draftEmail);
  draftEmailRef.current = draftEmail;
  const changeDraftServerURL = (value: string) => {
    if (normalizeServerSecurityURL(value) !== normalizedDraftServer) {
      invalidatePasswordFill();
      securityProbeAbort.current?.abort();
      clearServerAccessToken(draftUrl);
    }
    setDraftUrl(value);
  };
  const [allowUntrustedCertificate, setAllowUntrustedCertificate] = useState(() =>
    hasServerCertificateException(localStorage.getItem('cove_server_url') ?? DEFAULT_SERVER),
  );
  const [editingServer, setEditingServer] = useState(false);
  const [initialConnectionPending, setInitialConnectionPending] = useState(false);
  const [connectionProblem, setConnectionProblem] = useState<ConnectionProblem>(null);
  const retryRegistrationRef = useRef<(() => void) | null>(null);
  const [connectionDiagnostic, setConnectionDiagnostic] = useState<string | null>(null);
  const [connectionRetryVersion, setConnectionRetryVersion] = useState(0);
  const [requiredUpgrades, setRequiredUpgrades] = useState<Record<string, ClientUpgradeRequirement>>({});
  const versionGateRef = useRef<ReturnType<typeof createClientVersionGate> | null>(null);
  if (!versionGateRef.current) {
    versionGateRef.current = createClientVersionGate({
      fetchPolicy: fetchClientVersionPolicy,
      onRequired: requirement => setRequiredUpgrades(current => ({ ...current, [requirement.serverURL]: requirement })),
      onSupported: (url) => setRequiredUpgrades(current => {
        if (!current[url]) return current;
        const next = { ...current };
        delete next[url];
        return next;
      }),
    });
  }
  const serverURL = getServerURL();
  const accountSession = readAccountSession(serverURL);
  const needLogin = startupState === 'login' || !profile.username || !serverUrl || !accountSession || serverUnlockRequired;
  const activeAccount = readAccountSession();
  const resumeAccount = authMode === 'login' && activeAccount &&
    normalizeLoginServer(activeAccount.serverUrl) === normalizeLoginServer(draftUrl) &&
    activeAccount.email.toLowerCase() === draftEmail.trim().toLowerCase()
      ? activeAccount : null;
  useEffect(() => {
    const generation = ++startupGeneration.current;
    let active = true;
    setStartupState('checking');
    // Only the explicitly active account qualifies. History is never an
    // instruction to sign in after logout, forgetting, or switching accounts.
    const saved = readAccountSession();
    const candidate = saved?.serverUrl === normalizeLoginServer(getServerURL()) ? saved : null;
    void (async () => {
      if (candidate) {
        try {
          await window.coveSecurity?.setServerCertificateException(
            candidate.serverUrl, candidate.allowInvalidServerCertificate === true,
          );
        } catch { /* The normal request will report a certificate failure. */ }
      }
      const result = await checkStartupLogin(candidate);
      if (!active || generation !== startupGeneration.current) return;
      if (result === 'server-required') {
        setServerUnlockRequired(true);
        setServerSecurityProbe(current => current.phase === 'ready'
          ? { phase: 'ready', status: { ...current.status, authorized: false } } : current);
        setAuthError('服务器认证已过期或被撤销，请重新验证服务器密码。');
        setStartupState('login');
      } else setStartupState(result);
    })();
    return () => { active = false; };
  }, [startupRetry]);
  useEffect(() => {
    const server = normalizedDraftServer;
    if (!needLogin || authMode !== 'login' || !server || !validAccountEmail(draftEmail)) return;
    let active = true;
    const generation = ++passwordFillGeneration.current;
    // Debounce scope edits, but never overwrite a password typed while IPC is pending.
    const timer = window.setTimeout(() => {
      if (!active || generation !== passwordFillGeneration.current) return;
      const revision = ++passwordMemoryResultRevision.current;
      void readAccountPassword(server, draftEmail).then(result => {
        if (revision === passwordMemoryResultRevision.current) setPasswordMemoryAvailable(result.available);
        if (!active || generation !== passwordFillGeneration.current) return;
        setPasswordMemoryNotice(!result.available ? PASSWORD_MEMORY_UNAVAILABLE : !result.ok ? PASSWORD_MEMORY_FAILED : '');
        if (result.ok && result.password) {
          setDraftPassword(result.password);
          setRememberPassword(true);
          // Only a successfully restored account (or explicit history selection)
          // asks to restore its server grant. Typing an email never probes it.
          setSecurityProbeRetry(value => value + 1);
        }
      });
    }, 150);
    return () => { active = false; window.clearTimeout(timer); };
  }, [normalizedDraftServer, draftEmail, authMode, needLogin, passwordRestoreVersion]);
  const updateServerURL =
    needLogin || editingServer ? normalizeServerSecurityURL(draftUrl) : serverURL;
  const activeUpgrade = requiredUpgrades[normalizeServerSecurityURL(updateServerURL)];
  const upgradeBlocked = Boolean(requiredUpgrades[normalizeServerSecurityURL(serverURL)]);
  const retryVersionPolicy = useCallback(async () => {
    const url = normalizeServerSecurityURL(updateServerURL);
    if (url) await versionGateRef.current!.check(url);
  }, [updateServerURL]);

  useEffect(() => {
    const onUpgrade = (event: Event) => {
      const requirement = (event as CustomEvent<ClientUpgradeRequirement>).detail;
      const url = normalizeServerSecurityURL(requirement?.serverURL ?? '');
      if (url) versionGateRef.current?.observe(url, requirement);
    };
    window.addEventListener(CLIENT_UPGRADE_EVENT, onUpgrade);
    return () => window.removeEventListener(CLIENT_UPGRADE_EVENT, onUpgrade);
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // 即使本地存储不可用，本次运行仍保持主题切换。
    }
  }, [theme]);

  useEffect(() => {
    let active = true;
    void enrichRememberedLoginIdentities()
      .then((entries) => {
        if (active) setRememberedLogins(entries);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (previousDraftServer.current === normalizedDraftServer) return;
    previousDraftServer.current = normalizedDraftServer;
    setDraftServerPassword('');
    setDraftBootstrapToken('');
  }, [normalizedDraftServer]);

  useEffect(() => {
    if (startupState !== 'login') return;
    const normalizedServerUrl = normalizedDraftServer;
    if (!normalizedServerUrl && !draftUrl.trim()) {
      setServerSecurityProbe({ phase: 'idle' });
      return;
    }
    if (!normalizedServerUrl) {
      setServerSecurityProbe({ phase: 'invalid' });
      return;
    }

    let active = true;
    const restoreController = new AbortController();
    const probeController = new AbortController();
    serverRestoreAbort.current = restoreController;
    securityProbeAbort.current = probeController;
    setServerSecurityProbe({ phase: 'checking' });
    const timer = window.setTimeout(() => {
      void (async () => {
        await restoreServerAccess(normalizedServerUrl, draftEmailRef.current, restoreController.signal);
        if (!active) return null;
        return readServerSecurityStatus(normalizedServerUrl, probeController.signal);
      })()
        .then((status) => {
          if (!active || !status) return;
          setServerSecurityProbe({ phase: 'ready', status });
          versionGateRef.current?.observe(normalizedServerUrl, status.versionPolicy);
        })
        .catch(() => {
          if (active) setServerSecurityProbe({ phase: 'unavailable' });
        });
    }, 300);
    return () => {
      active = false;
      restoreController.abort();
      probeController.abort();
      window.clearTimeout(timer);
    };
  }, [normalizedDraftServer, Boolean(draftUrl.trim()), startupState, securityProbeRetry]);

  const handleThemeChange = useCallback((next: AppTheme) => {
    // Capture the old surface BEFORE React changes theme-dependent gradients
    // and controls. Commit both CSS tokens and React state in the snapshot update.
    applyTheme(next, () => flushSync(() => setTheme(next)));
  }, []);

  useEffect(() => {
    if (upgradeBlocked) {
      setConnected(false);
      setInitialConnectionPending(false);
      return;
    }
    if (startupState !== 'ready' || needLogin || editingServer) return;
    let active = true;
    let sessionRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let sessionRetryAttempt = 0;
    setConnected(null);
    setInitialConnectionPending(true);
    setConnectionProblem(null);
    setConnectionDiagnostic(null);
    let lastConnectError: string | null = null;

    const deadline = createConnectionDeadline(() => {
      if (!active) return;
      socket.disconnect();
      setConnected(false);
      setInitialConnectionPending(false);
      setConnectionProblem('timeout');
      setConnectionDiagnostic(
        lastConnectError
          ? `30 秒内未能建立信令连接；最后一次握手错误：${lastConnectError}`
          : '30 秒内未能建立 Socket.IO 信令连接，未收到服务器连接确认',
      );
      setEditingServer(true);
    });

    // During a short transport outage Socket.IO can establish the replacement
    // connection before the server has processed the old socket's disconnect.
    // Retry through the server's disconnect grace window. If SESSION_IN_USE
    // persists, surface the conflict without clearing credentials: the code
    // only proves that a same-token socket is marked connected, not why it is.
    const scheduleSessionRetry = (): boolean => {
      if (!active || sessionRetryAttempt >= SESSION_RETRY_LIMIT) return false;
      // A duplicated acknowledgement from the same connection is already
      // covered by the pending retry; never fall through to logout here.
      if (sessionRetryTimer) return true;
      sessionRetryAttempt += 1;
      const delay = Math.min(2_500, 250 * 2 ** (sessionRetryAttempt - 1));
      setConnected(null);
      setInitialConnectionPending(true);
      setConnectionProblem(null);
      socket.disconnect();
      setConnectionDiagnostic(
        `账号登记返回 SESSION_IN_USE；正在等待旧信令连接释放并重试（${sessionRetryAttempt}/${SESSION_RETRY_LIMIT}）。`,
      );
      sessionRetryTimer = setTimeout(() => {
        sessionRetryTimer = null;
        if (active) socket.connect();
      }, delay);
      return true;
    };

    const registration = createSessionRegistration({
      isConnected: () => active && socket.connected,
      // Keep the last transport failure visible while the replacement socket
      // is registering; clear it only after registration succeeds.
      onPending: () => {
        setConnected(null);
        setConnectionProblem(current => current === 'registration-timeout' ? null : current);
      },
      send: (acknowledge) => {
        const currentProfile = readAccountSession(serverURL)?.profile ?? readProfile();
        applyServerAccessToSocket(serverURL);
        socket.timeout(8_000).emit(
          'user:register',
          {
            username: currentProfile.username,
            avatarUrl: currentProfile.avatarUrl,
            clientId: getClientId(),
            authToken: readAccountSession(serverURL)?.token,
            platform: 'desktop',
            remoteControlSupported: window.coveRemoteControl?.supported === true,
          },
          acknowledge,
        );
      },
      onTransientError: (error) => {
        setConnectionDiagnostic(`已连接服务器，但登录登记确认未收到：${error.message}`);
        console.warn('[connection] 登录登记确认暂未收到:', error.message);
      },
      onExhausted: (error) => {
        deadline.complete();
        setConnected(false);
        setInitialConnectionPending(false);
        setConnectionProblem('registration-timeout');
        setConnectionDiagnostic(`登录登记确认重试已暂停：${error.message}。本机登录记录已保留，可再次尝试登记。`);
      },
      onSuccess: (response) => {
        setConnected(true);
        if (response.profile?.username) {
          const syncedProfile: UserProfile = {
            username: response.profile.username,
            avatarUrl: response.profile.avatarUrl ?? null,
          };
          setProfile(syncedProfile);
          persistProfile(syncedProfile);
          const session = readAccountSession(serverURL);
          if (session) rememberAccountSession({ ...session, profile: syncedProfile });
        }
        sessionRetryAttempt = 0;
        if (sessionRetryTimer) {
          clearTimeout(sessionRetryTimer);
          sessionRetryTimer = null;
        }
        deadline.complete();
        setInitialConnectionPending(false);
        setConnectionProblem(null);
        setConnectionDiagnostic(null);
      },
      onRejected: (response) => {
        if (response.code === 'CLIENT_VERSION_TOO_OLD' && pauseForUpgrade(response)) return;
        setConnected(false);
        socket.disconnect();
        setInitialConnectionPending(false);
        setConnectionDiagnostic(
          `服务器拒绝账号登记${response.code ? `（${response.code}）` : ''}：${
            response.error ?? '未提供原因'
          }`,
        );
        if (response.code === 'ACCOUNT_SESSION_INVALID' || response.code === 'ACCOUNT_AUTH_REQUIRED' ||
            response.code === 'ACCOUNT_SWITCH_FORBIDDEN' || response.error?.includes('登录已失效')) {
          clearAccountSession(serverURL);
          clearProfile();
          setProfile({ username: '', avatarUrl: null });
          setAuthError(response.error || '账号认证已失效，请重新登录账号。');
          setStartupState('login');
          return;
        }
        if (response.code === 'SESSION_IN_USE') {
          // The active Socket.IO peer may not be declared dead until its ping
          // timeout expires; don't let the shorter initial-connect deadline cut
          // off this bounded stale-socket recovery window.
          deadline.complete();
          if (scheduleSessionRetry()) return;
          // SESSION_IN_USE only means a same-token socket is still marked
          // connected. That may be a stale half-open socket after a network
          // outage; it does not prove a fresh login happened elsewhere.
          setConnectionProblem('session-in-use');
          setConnectionDiagnostic(
            '服务端在多次重试后仍返回 SESSION_IN_USE：它认为同一登录令牌对应的旧信令连接仍在线。这不等同于“另一台设备刚刚登录”；本机登录凭据已保留。',
          );
          console.warn('[connection] SESSION_IN_USE 重试耗尽；保留本地账号会话，等待手动重试');
          setEditingServer(false);
          return;
        }
        setConnectionProblem('registration');
        setEditingServer(true);
      },
    });
    const retryRegistration = () => {
      if (!active || !socket.connected) return;
      registration.cancel();
      registration.start();
    };
    retryRegistrationRef.current = retryRegistration;
    const register = () => {
      lastConnectError = null;
      registration.start();
    };
    const pauseForUpgrade = (payload: unknown) => {
      const result = versionGateRef.current!.observe(normalizeServerSecurityURL(serverURL), payload);
      if (result.status !== 'required') return false;
      registration.cancel();
      deadline.cancel();
      if (sessionRetryTimer) {
        clearTimeout(sessionRetryTimer);
        sessionRetryTimer = null;
      }
      socket.disconnect();
      setConnected(false);
      setInitialConnectionPending(false);
      setConnectionDiagnostic(`服务器要求 Cove ${result.policy.minimumClientVersion} 或更高版本，请完成更新。登录记录已保留。`);
      return true;
    };
    const disconnect = (reason: string) => {
      registration.cancel();
      if (active) {
        setConnected(false);
        const summary = describeSocketDisconnect(reason);
        setConnectionDiagnostic(
          lastConnectError ? `${summary}；最近的握手错误：${lastConnectError}` : summary,
        );
      }
    };
    const requireServerUnlock = (message?: string) => {
      if (!active) return;
      clearServerAccessToken(serverURL);
      setDraftServerPassword('');
      setDraftBootstrapToken('');
      setAuthError(message || '服务器访问令牌已失效，请重新验证服务器密码。');
      setConnected(false);
      setInitialConnectionPending(false);
      setServerUnlockRequired(true);
      setStartupState('login');
      setServerSecurityProbe(current => current.phase === 'ready'
        ? { phase: 'ready', status: { ...current.status, authorized: false } } : current);
      socket.disconnect();
      setConnectionDiagnostic(`服务器访问验证失败：${message || '访问令牌无效或已过期'}`);
    };
    const connectError = (cause: Error & { data?: { code?: string; minimumClientVersion?: string } }) => {
      if (!active) return;
      lastConnectError = describeSocketConnectError(cause);
      setConnectionDiagnostic(lastConnectError);
      if (cause.data?.code === 'CLIENT_VERSION_TOO_OLD' && pauseForUpgrade(cause.data)) return;
      if (requiresServerAccessRecovery(cause.data?.code)) {
        requireServerUnlock(cause.message);
        return;
      }
      setConnected(false);
    };
    const serverAccessInvalid = (notice?: { code?: string; message?: string }) => {
      if (requiresServerAccessRecovery(notice?.code)) requireServerUnlock(notice?.message);
    };
    const sessionReplaced = () => {
      if (!active) return;
      console.warn('[connection] 收到 account:session-replaced；服务端通知当前账号会话被替换');
      if (sessionRetryTimer) {
        clearTimeout(sessionRetryTimer);
        sessionRetryTimer = null;
      }
      clearAccountSession(serverURL);
      clearProfile();
      socket.disconnect();
      setProfile({ username: '', avatarUrl: null });
      setConnected(false);
      setStartupState('login');
      setAuthError(
        '服务器发来 account:session-replaced 通知，表示当前账号会话被新登录替换。若你没有在其他设备登录，请检查是否有第二个 Cove 实例或不同服务器地址实际指向同一服务。',
      );
      setEditingServer(false);
    };
    socket.on('connect', register);
    socket.on('disconnect', disconnect);
    socket.on('connect_error', connectError);
    socket.on('server:access-invalid', serverAccessInvalid);
    socket.on('account:session-replaced', sessionReplaced);
    const connectToServer = async () => {
      try {
        await window.coveSecurity?.setServerCertificateException(
          serverURL,
          hasServerCertificateException(serverURL),
        );
      } catch (error) {
        console.warn('[security] 无法配置服务器证书例外:', error);
      }
      if (!active) return;
      const versionCheck = await versionGateRef.current!.check(normalizeServerSecurityURL(serverURL));
      if (!active) return;
      if (versionCheck.status === 'required') {
        pauseForUpgrade(versionCheck.policy);
        return;
      }
      applyServerAccessToSocket(serverURL);
      socket.connect();
      if (socket.connected) register();
    };
    void connectToServer();
    return () => {
      active = false;
      if (retryRegistrationRef.current === retryRegistration) retryRegistrationRef.current = null;
      registration.cancel();
      deadline.cancel();
      if (sessionRetryTimer) clearTimeout(sessionRetryTimer);
      socket.off('connect', register);
      socket.off('disconnect', disconnect);
      socket.off('connect_error', connectError);
      socket.off('server:access-invalid', serverAccessInvalid);
      socket.off('account:session-replaced', sessionReplaced);
      socket.disconnect();
    };
  }, [connectionRetryVersion, editingServer, needLogin, serverURL, startupState, upgradeBlocked]);

  const handleLogin = async () => {
    if (activeUpgrade || authPending) return;
    const attempt = ++authAttempt.current;
    const username = draftName.trim();
    const securityEnabled =
      serverSecurityProbe.phase === 'ready' && serverSecurityProbe.status.enabled;
    const bootstrapRequired = securityEnabled && !serverSecurityProbe.status.configured;
    if (
      serverSecurityProbe.phase !== 'ready' ||
      !validAccountEmail(draftEmail) ||
      (!resumeAccount && draftPassword.length < 8) ||
      (securityEnabled && (serverUnlockRequired || !serverSecurityProbe.status.authorized || !hasServerAccessForAccount(draftUrl, draftEmail)) && draftServerPassword.length < 8) ||
      (bootstrapRequired &&
        (!serverSecurityProbe.status.bootstrapAvailable || !draftBootstrapToken.trim())) ||
      !draftUrl.trim() ||
      (authMode === 'register' && !username)
    )
      return;
    const nextServerUrl = normalizeServerSecurityURL(draftUrl || DEFAULT_SERVER);
    if (!nextServerUrl) {
      setAuthError(
        '服务器地址无效，请使用 http:// 或 https:// 地址，且不要包含账号、查询参数或片段',
      );
      setAuthPending(false);
      return;
    }
    setAuthPending(true);
    setAuthError('');
    serverRestoreAbort.current?.abort();
    securityProbeAbort.current?.abort();
    if (!hasServerAccessForAccount(nextServerUrl, draftEmail)) clearServerAccessToken(nextServerUrl);
    try {
      await window.coveSecurity?.setServerCertificateException(
        nextServerUrl,
        allowUntrustedCertificate,
      );
      if (attempt !== authAttempt.current) return;
      const versionCheck = await versionGateRef.current!.check(nextServerUrl);
      if (attempt !== authAttempt.current) return;
      if (versionCheck.status === 'required') {
        setAuthPending(false);
        return;
      }
      await ensureServerAccess({
        serverURL: nextServerUrl,
        password: draftServerPassword,
        bootstrapToken: draftBootstrapToken,
      });
      if (attempt !== authAttempt.current) return;
      setServerUnlockRequired(false);
      setServerSecurityProbe(current => current.phase === 'ready'
        ? { phase: 'ready', status: { ...current.status, authorized: securityEnabled } } : current);
      const result = resumeAccount ? {
        session: resumeAccount,
        profile: resumeAccount.profile ?? readProfile(),
      } :
        authMode === 'register'
          ? await registerAccount(nextServerUrl, draftEmail, draftPassword, username)
          : await loginAccount(nextServerUrl, draftEmail, draftPassword);
      if (attempt !== authAttempt.current) return;
      await rememberAccountSessionResolved({
        ...result.session,
        allowInvalidServerCertificate: allowUntrustedCertificate,
      }, () => attempt === authAttempt.current);
      if (attempt !== authAttempt.current) return;
      persistProfile(result.profile);
      localStorage.setItem('cove_server_url', result.session.serverUrl);
      saveServerCertificateException(nextServerUrl, allowUntrustedCertificate);
      const memory = resumeAccount ? { ok: true } : await saveAuthenticatedAccountPassword(nextServerUrl, result.session.email, draftPassword, rememberPassword);
      if (attempt !== authAttempt.current) return;
      if (!memory.ok) window.alert('无法安全记住账号密码，已继续登录；下次请手动填写。');
      const serverAccessRemembered = await rememberServerAccess(nextServerUrl, result.session.email);
      if (attempt !== authAttempt.current) return;
      if (securityEnabled && !serverAccessRemembered)
        window.alert('无法安全记住服务器认证，本次登录可继续；下次启动需重新验证服务器密码。');
      window.location.reload();
    } catch (error) {
      if (attempt !== authAttempt.current) return;
      setAuthError(error instanceof Error ? error.message : '账号请求失败');
      setAuthPending(false);
    }
  };

  const handleLogout = async () => {
    authAttempt.current += 1;
    startupGeneration.current += 1;
    serverRestoreAbort.current?.abort();
    securityProbeAbort.current?.abort();
    setDraftServerPassword('');
    setDraftBootstrapToken('');
    const session = readAccountSession(serverURL);
    if (session)
      void serverFetch(serverURL, '/api/auth/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: session.token }),
        keepalive: true,
      }).catch(() => {});
    socket.disconnect();
    clearServerAccessToken(serverURL);
    clearProfile();
    clearAccountSession(serverURL);
    setProfile({ username: '', avatarUrl: null });
    setStartupState('login');
    try { await forgetServerAccess(serverURL, session?.email); }
    catch { setAuthError('未能清除安全存储中的服务器认证，请重试退出登录。'); return; }
    window.location.reload();
  };

  const editServer = () => {
    invalidatePasswordFill();
    const previousDiagnostic = connectionDiagnostic;
    socket.disconnect();
    // Keep the failure that led here instead of replacing it with the expected
    // io client disconnect caused by opening the server editor.
    if (previousDiagnostic) setConnectionDiagnostic(previousDiagnostic);
    setDraftUrl(serverURL);
    setAllowUntrustedCertificate(hasServerCertificateException(serverURL));
    setInitialConnectionPending(false);
    setConnectionProblem(null);
    setEditingServer(true);
  };

  const retryServerConnection = () => {
    setConnectionRetryVersion((version) => version + 1);
  };

  const saveServerAndReconnect = () => {
    if (!draftUrl.trim()) return;
    const nextServerUrl = normalizeServerSecurityURL(draftUrl);
    if (!nextServerUrl) {
      setAuthError(
        '服务器地址无效，请使用 http:// 或 https:// 地址，且不要包含账号、查询参数或片段',
      );
      return;
    }
    clearServerAccessToken(serverURL);
    localStorage.setItem('cove_server_url', nextServerUrl);
    saveServerCertificateException(nextServerUrl, allowUntrustedCertificate);
    window.location.reload();
  };

  const handleProfileChange = useCallback((next: UserProfile) => {
    persistProfile(next);
    const session = readAccountSession(getServerURL());
    if (session) rememberAccountSession({ ...session, profile: next });
    setProfile(next);
    const hasLargeAvatar = Boolean(
      next.avatarUrl && next.avatarUrl.length > MAX_PERSISTED_AVATAR_DATA_URL_LENGTH,
    );
    if (hasLargeAvatar && session?.token) {
      // Keep multi-megabyte animated GIFs out of the real-time packet path.
      // Older Socket.IO proxies commonly close the connection when a single
      // profile packet exceeds their payload limit.
      void serverFetch(session.serverUrl, '/api/auth/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: session.token,
          username: next.username,
          avatarUrl: next.avatarUrl,
        }),
      })
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
        })
        .catch((error) => {
          console.warn('[profile] 大头像同步失败', error);
        });
      return;
    }
    if (socket.connected) socket.emit('user:update-profile', next);
  }, []);

  const selectRememberedLogin = (entry: RememberedLogin) => {
    if (authPending) return;
    setAuthMode('login');
    setDraftUrl(entry.serverUrl);
    setDraftEmail(entry.email);
    invalidatePasswordFill();
    setPasswordRestoreVersion(version => version + 1);
    setSecurityProbeRetry(value => value + 1);
    setAllowUntrustedCertificate(entry.allowInvalidServerCertificate === true);
    setAuthError('');
    setShowServerHistory(false);
  };

  const forgetLogin = async (entry: RememberedLogin) => {
    if (authPending) return;
    const selected = normalizeLoginServer(draftUrl) === normalizeLoginServer(entry.serverUrl) && draftEmail.trim().toLowerCase() === entry.email.trim().toLowerCase();
    authAttempt.current += 1;
    startupGeneration.current += 1;
    if (selected) {
      invalidatePasswordFill();
      securityProbeAbort.current?.abort();
      setDraftServerPassword('');
      setDraftBootstrapToken('');
      setServerSecurityProbe(current => current.phase === 'ready'
        ? { phase: 'ready', status: { ...current.status, authorized: false } }
        : { phase: 'unavailable' });
    }
    try { await forgetServerAccess(entry.serverUrl, entry.email); }
    catch { setPasswordMemoryNotice(PASSWORD_MEMORY_FAILED); return; }
    const generation = passwordFillGeneration.current;
    const removal = await removeAccountPassword(entry.serverUrl, entry.email);
    if (!removal.ok) {
      if (generation === passwordFillGeneration.current) setPasswordMemoryNotice(PASSWORD_MEMORY_FAILED);
      return;
    }
    const saved = entry.token ? entry : null;
    if (saved)
      void serverFetch(saved.serverUrl, '/api/auth/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: saved.token }),
        keepalive: true,
      }).catch(() => {});
    forgetRememberedLogin(entry.serverUrl, entry.accountId);
    setRememberedLogins(readRememberedLogins());
  };

  const loginVideoRef = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    if (!needLogin) return;
    const video = loginVideoRef.current;
    if (!video || !video.requestVideoFrameCallback) return;
    let callbackId = 0;
    const onFrame: VideoFrameRequestCallback = (_now, metadata) => {
      // This decorative clip has matching endpoints. Skip its duplicate tail
      // before native looping drains and restarts the decoder.
      if (
        Number.isFinite(video.duration) &&
        video.duration > 0.12 &&
        metadata.mediaTime >= video.duration - 0.06 &&
        !video.seeking
      ) {
        video.currentTime = 0;
      }
      callbackId = video.requestVideoFrameCallback(onFrame);
    };
    callbackId = video.requestVideoFrameCallback(onFrame);
    return () => video.cancelVideoFrameCallback(callbackId);
  }, [needLogin]);

  const serverSecurityStatus =
    serverSecurityProbe.phase === 'ready' ? serverSecurityProbe.status : null;
  const serverAccessAuthorized = serverSecurityStatus?.authorized === true &&
    hasServerAccessForAccount(normalizedDraftServer, draftEmail);
  const serverSecurityEnabled = serverSecurityStatus?.enabled === true;
  const serverSecurityConfigured = serverSecurityEnabled && serverSecurityStatus.configured;
  const serverSecurityUnconfigured = serverSecurityEnabled && !serverSecurityStatus.configured;
  const serverBootstrapAvailable =
    serverSecurityUnconfigured && serverSecurityStatus.bootstrapAvailable;
  const serverSecurityReady = serverSecurityProbe.phase === 'ready' && !activeUpgrade;
  const serverSecurityHint =
    serverSecurityProbe.phase === 'idle'
      ? '等待输入服务器地址'
      : serverSecurityProbe.phase === 'checking'
      ? '正在识别服务器状态…'
      : serverSecurityProbe.phase === 'invalid'
      ? '服务器地址格式无效'
      : serverSecurityProbe.phase === 'unavailable'
      ? '无法识别，请检查服务器是否启动'
      : serverSecurityConfigured
      ? '服务器已初始化，请输入已有的服务器访问密码'
      : serverBootstrapAvailable
      ? '检测到新服务器，请设置服务器访问密码'
      : '服务器尚未提供一次性初始化凭据，请联系管理员';

  if (startupState === 'checking' || startupState === 'offline') {
    return <main className="auth-page">
      <WindowTitleBar />
      <LoginUpdateSettings serverURL={updateServerURL} requiredUpgrade={activeUpgrade} onRetryVersion={retryVersionPolicy} />
      <UpdateCenter allowDetails={false} serverURL={updateServerURL} requiredUpgrade={activeUpgrade} onRetryVersion={retryVersionPolicy} />
      <div className="cove-connection-scrim"><div className="cove-connection-modal" role="status">
        {startupState === 'checking' ? <LoaderCircle size={24} className="animate-spin" /> : <WifiOff size={24} />}
        <h2>{startupState === 'checking' ? '正在恢复登录…' : '暂时无法连接服务器'}</h2>
        {startupState === 'offline' && <><p>登录凭证已保留，请检查网络后重试。</p>
          <button onClick={() => setStartupRetry(value => value + 1)}>重试连接</button></>}
        <button onClick={() => { startupGeneration.current += 1; authAttempt.current += 1; setStartupState('login'); }}>使用登录页面</button>
      </div></div>
    </main>;
  }

  if (needLogin) {
    return (
      <main className="auth-page">
        <WindowTitleBar showBrand={false} />
        <UpdateCenter allowDetails={false} serverURL={updateServerURL} requiredUpgrade={activeUpgrade} onRetryVersion={retryVersionPolicy} />
        <div className="auth-shell">
          <section className="auth-showcase" aria-label="Cove 产品介绍">
            <div className="auth-brand">
              <img src="./assets/cove-icon.png" alt="Cove" />
              <span>Cove</span>
              <LoginUpdateSettings inBrand serverURL={updateServerURL} requiredUpgrade={activeUpgrade} onRetryVersion={retryVersionPolicy} />
            </div>
            {/* 装饰性循环动画：静音、循环播放，且不进无障碍树。
                muted 必须保留 —— 否则 Electron 的自动播放会被拦下。 */}
            <div className="auth-showcase-media" aria-hidden="true">
              <video
                ref={loginVideoRef}
                src="./assets/cove-login-loop.mp4"
                autoPlay
                muted
                loop
                playsInline
                preload="auto"
                disablePictureInPicture
              />
            </div>
            <div className="auth-showcase-copy">
              <p className="auth-eyebrow">COVE · VOICE SPACE</p>
              <h1>把声音留在一起。</h1>
              <p>一个轻松聊天、加入语音，也能一起共享屏幕的空间。</p>
            </div>
            <div className="auth-feature-list">
              <div className="auth-feature-card">
                <span className="auth-feature-icon blue">
                  <Headphones size={20} />
                </span>
                <span>
                  <strong>自然加入语音</strong>
                  <small>和朋友随时聊两句</small>
                </span>
              </div>
              <div className="auth-feature-card">
                <span className="auth-feature-icon yellow">
                  <MonitorPlay size={20} />
                </span>
                <span>
                  <strong>一起看屏幕</strong>
                  <small>分享画面，不打断交流</small>
                </span>
              </div>
              <div className="auth-feature-card">
                <span className="auth-feature-icon purple">
                  <MessageCircle size={20} />
                </span>
                <span>
                  <strong>保留每次聊天</strong>
                  <small>文字、图片都在频道里</small>
                </span>
              </div>
            </div>
            <div className="auth-showcase-footer">
              <Sparkles size={16} /> 让每个频道，都有自己的声音。
            </div>
          </section>

          <section className="auth-panel">
            <div className="auth-panel-inner">
              <div className="auth-heading">
                <p>{authMode === 'login' ? '欢迎回来' : '从这里开始'}</p>
                <h2>{authMode === 'login' ? '登录 Cove' : '创建 Cove 账号'}</h2>
                <span>
                  {authMode === 'login'
                    ? '连接你的频道，继续和朋友保持联系。'
                    : '创建账号后即可加入或创建频道。'}
                </span>
              </div>

              <div className="auth-mode-switcher" role="tablist" aria-label="登录或注册">
                {(['login', 'register'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    role="tab"
                    aria-selected={authMode === mode}
                    onClick={() => {
                      invalidatePasswordFill();
                      setAuthMode(mode);
                      setAuthError('');
                      setShowServerHistory(false);
                    }}
                    className={authMode === mode ? 'active' : ''}
                  >
                    {mode === 'login' ? '登录' : '注册'}
                  </button>
                ))}
              </div>

              <div className="auth-password-memory">
                <label><input type="checkbox" aria-label="记住账号密码" checked={rememberPassword}
                  disabled={!passwordMemoryAvailable || authPending}
                  onChange={async event => {
                    const generation = ++passwordFillGeneration.current;
                    const selected = event.target.checked;
                    setRememberPassword(selected);
                    if (!selected) {
                      disconnectAccountSession();
                      try { await forgetServerAccess(draftUrl, draftEmail); }
                      catch { setPasswordMemoryNotice(PASSWORD_MEMORY_FAILED); return; }
                      const result = await removeAccountPassword(draftUrl, draftEmail);
                      if (generation === passwordFillGeneration.current && !result.ok) setPasswordMemoryNotice(PASSWORD_MEMORY_FAILED);
                    }
                  }} /><span>记住账号密码（系统加密）</span></label>
                <button type="button" disabled={authPending} onClick={async () => {
                  invalidatePasswordFill();
                  securityProbeAbort.current?.abort();
                  setDraftServerPassword('');
                  setDraftBootstrapToken('');
                  setServerSecurityProbe(current => current.phase === 'ready'
                    ? { phase: 'ready', status: { ...current.status, authorized: false } }
                    : { phase: 'unavailable' });
                  startupGeneration.current += 1;
                  disconnectAccountSession();
                  try { await clearRememberedServerAccess(); }
                  catch { setPasswordMemoryNotice(PASSWORD_MEMORY_FAILED); return; }
                  const generation = passwordFillGeneration.current;
                  const result = await clearAccountPasswords();
                  if (generation === passwordFillGeneration.current) setPasswordMemoryNotice(result.ok ? '已清除记住的账号密码，账号记录仍保留。' : PASSWORD_MEMORY_FAILED);
                }}>清除已记住密码</button>
              </div>
              {passwordMemoryNotice && <p className="auth-password-memory-notice" role="status">{passwordMemoryNotice}</p>}

              <form
                className="auth-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleLogin();
                }}
              >
                {authMode === 'register' && (
                  <label className="auth-field" htmlFor="login-name">
                    <span>用户名</span>
                    <div className="auth-input-wrap">
                      <UserRound size={19} />
                      <input
                        id="login-name"
                        autoComplete="name"
                        placeholder="你的名字"
                        value={draftName}
                        onChange={(event) => setDraftName(event.target.value)}
                        autoFocus
                      />
                    </div>
                  </label>
                )}
                <div className="auth-field">
                  <label className="auth-field-label" htmlFor="login-server">
                    服务器地址
                  </label>
                  <div className="auth-server-picker">
                    <div className="auth-input-wrap auth-server-input-wrap">
                      <Server size={19} />
                      <input
                        id="login-server"
                        inputMode="url"
                        placeholder="https://example.com:3001"
                        value={draftUrl}
                        onChange={(event) => changeDraftServerURL(event.target.value)}
                      />
                      {authMode === 'login' && (
                        <button
                          type="button"
                          className="auth-history-button"
                          aria-label="打开服务器历史"
                          title={rememberedLogins.length > 0 ? '选择已保存账号并填入密码' : '暂无已保存账号'}
                          aria-expanded={showServerHistory}
                          aria-controls="auth-server-history"
                          disabled={authPending || rememberedLogins.length === 0}
                          onClick={() => setShowServerHistory((current) => !current)}
                        >
                          <Clock3 size={16} /><span>已保存账号</span>
                        </button>
                      )}
                    </div>
                    {authMode === 'login' && showServerHistory && rememberedLogins.length > 0 && (
                      <div
                        id="auth-server-history"
                        className="auth-history-dropdown"
                        role="listbox"
                        aria-label="服务器历史"
                      >
                        <div className="auth-history-heading">
                          <span>继续连接</span>
                          <small>已保存的账号</small>
                        </div>
                        <div className="auth-history-list">
                          {rememberedLogins.map((entry) => (
                            <div key={JSON.stringify([entry.serverUrl, entry.accountId])} className="auth-history-item">
                              <button
                                type="button"
                                disabled={authPending}
                                onClick={() => selectRememberedLogin(entry)}
                                className="auth-history-main"
                              >
                                <span className="auth-history-icon">
                                  <Server size={17} />
                                </span>
                                <span className="auth-history-copy">
                                  <strong>{entry.serverUrl}</strong>
                                  <small>
                                    {entry.email} · {entry.token ? '继续连接' : '填入账号'}
                                  </small>
                                </span>
                                <ArrowRight size={17} />
                              </button>
                              <button
                                type="button"
                                disabled={authPending}
                                onClick={() => forgetLogin(entry)}
                                className="auth-forget"
                                aria-label={`忘记 ${entry.serverUrl} ${entry.email}`}
                              >
                                忘记
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                  <small>连接到你所在的 Cove 空间。</small>
                  {/^http:\/\/(?!localhost(?::|\/|$)|127\.0\.0\.1(?::|\/|$))/i.test(
                    draftUrl.trim(),
                  ) && (
                    <small className="auth-warning">
                      公网 HTTP 会明文传输登录凭据，正式使用账号前应配置 HTTPS。
                    </small>
                  )}
                  <ServerCertificateToggle
                    tone="light"
                    serverUrl={draftUrl}
                    checked={allowUntrustedCertificate}
                    onChange={setAllowUntrustedCertificate}
                  />
                </div>
                {serverSecurityProbe.phase === 'unavailable' && <button type="button" onClick={() => setSecurityProbeRetry(value => value + 1)}>重试服务器状态</button>}
                {serverSecurityEnabled && (serverUnlockRequired || !serverAccessAuthorized) && (
                  <section
                    className="auth-server-security"
                    aria-labelledby="login-server-security-title"
                  >
                    <div className="auth-server-security-heading">
                      <div>
                        <strong id="login-server-security-title">服务器安全设置</strong>
                        <small aria-live="polite">{serverSecurityHint}</small>
                      </div>
                      {serverSecurityUnconfigured && <span>首次连接</span>}
                    </div>
                    {serverSecurityReady && (
                      <div
                        className={`auth-server-security-fields ${
                          serverSecurityConfigured || !serverBootstrapAvailable ? 'is-single' : ''
                        }`}
                      >
                        <label className="auth-field" htmlFor="login-server-password">
                          <span>服务器访问密码</span>
                          <div className="auth-input-wrap">
                            <Server size={19} />
                            <input
                              id="login-server-password"
                              type="password"
                              autoComplete="off"
                              placeholder="至少 8 个字符"
                              value={draftServerPassword}
                              onChange={(event) => setDraftServerPassword(event.target.value)}
                            />
                          </div>
                        </label>
                        {serverBootstrapAvailable && (
                          <label className="auth-field" htmlFor="login-bootstrap-token">
                            <span>
                              一次性初始化凭据 <em>（新服务器必填）</em>
                            </span>
                            <div className="auth-input-wrap">
                              <LockKeyhole size={19} />
                              <input
                                id="login-bootstrap-token"
                                type="password"
                                autoComplete="off"
                                placeholder="一次性凭据"
                                value={draftBootstrapToken}
                                onChange={(event) => setDraftBootstrapToken(event.target.value)}
                              />
                            </div>
                          </label>
                        )}
                      </div>
                    )}
                    {serverSecurityUnconfigured && !serverBootstrapAvailable && (
                      <p className="auth-warning" role="alert">
                        服务器管理员尚未配置一次性初始化凭据，暂时无法完成初始化。
                      </p>
                    )}
                  </section>
                )}
                <label className="auth-field" htmlFor="login-email">
                  <span>邮箱</span>
                  <div className="auth-input-wrap">
                    <Mail size={19} />
                    <input
                      id="login-email"
                      type="email"
                      autoComplete="email"
                      placeholder="name@example.com"
                      value={draftEmail}
                      onChange={(event) => { invalidatePasswordFill(); setDraftEmail(event.target.value); }}
                      autoFocus={authMode === 'login'}
                    />
                  </div>
                  <small>邮箱仅用于登录身份识别，不会发送验证邮件。</small>
                </label>
                {resumeAccount ? <p role="status">已记住此账号，验证服务器后继续登录。</p> : <label className="auth-field" htmlFor="login-password">
                  <span>密码</span>
                  <div className="auth-input-wrap">
                    <LockKeyhole size={19} />
                    <input
                      id="login-password"
                      type="password"
                      autoComplete={authMode === 'register' ? 'new-password' : 'current-password'}
                      placeholder="至少 8 个字符"
                      value={draftPassword}
                      onChange={(event) => { passwordFillGeneration.current += 1; setDraftPassword(event.target.value); }}
                    />
                  </div>
                </label>}

                {authError && (
                  <p className="auth-error" role="alert">
                    {authError}
                  </p>
                )}
                <button
                  type="submit"
                  className="auth-submit"
                  disabled={
                    authPending ||
                    !serverSecurityReady ||
                    !validAccountEmail(draftEmail) ||
                    (!resumeAccount && draftPassword.length < 8) ||
                    (serverSecurityEnabled && (serverUnlockRequired || !serverAccessAuthorized) && draftServerPassword.length < 8) ||
                    (serverSecurityUnconfigured &&
                      (!serverBootstrapAvailable || !draftBootstrapToken.trim())) ||
                    !draftUrl.trim() ||
                    (authMode === 'register' && !draftName.trim())
                  }
                >
                  {authPending ? (
                    <LoaderCircle size={19} className="animate-spin" />
                  ) : (
                    <LogIn size={19} />
                  )}
                  {authMode === 'login' ? '登录 Cove' : '注册并进入'}
                </button>
              </form>

              <p className="auth-panel-footer">登录后会进入频道大厅，你可以从左侧选择一个频道。</p>
            </div>
          </section>
        </div>
      </main>
    );
  }

  const sessionReady = connected === true;
  return (
    <HashRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <WindowTitleBar showBrand={false} />
      <Routes>
        <Route
          path="/"
          element={
            <RoomList
              profile={profile}
              accountId={accountSession?.accountId ?? ''}
              onProfileChange={handleProfileChange}
              onLogout={handleLogout}
              sessionReady={sessionReady}
              serverURL={serverURL}
              theme={theme}
              onThemeChange={handleThemeChange}
            />
          }
        />
        <Route
          path="/room/:roomId"
          element={
            <ChatRoomV2
              profile={profile}
              accountId={accountSession?.accountId ?? ''}
              onProfileChange={handleProfileChange}
              onLogout={handleLogout}
              sessionReady={sessionReady}
              serverURL={serverURL}
              theme={theme}
              onThemeChange={handleThemeChange}
            />
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      <UpdateCenter serverURL={updateServerURL} requiredUpgrade={activeUpgrade} onRetryVersion={retryVersionPolicy} />
      {connected !== true && (
        <div
          className="cove-connection-scrim"
          role="dialog"
          aria-modal="true"
          aria-labelledby="connection-title"
        >
          <div className="cove-connection-modal">
            {editingServer ? (
              <>
                <div className="cove-connection-icon error">
                  <WifiOff size={24} />
                </div>
                <h2 id="connection-title" className="cove-connection-title">
                  {connectionProblem === 'timeout'
                    ? '连接超时'
                    : connectionProblem === 'registration'
                    ? '服务器拒绝了登录'
                    : connectionProblem === 'session-in-use'
                    ? '账号旧连接仍在线'
                    : '修改服务器地址'}
                </h2>
                <p className="cove-connection-copy">
                  {connectionProblem === 'timeout'
                    ? '30 秒内未能连接，Cove 已停止重试。请检查或修改地址。'
                    : connectionProblem === 'registration'
                    ? '身份验证没有成功，请检查服务器是否正常或更换地址。'
                    : connectionProblem === 'session-in-use'
                    ? '服务器仍认为同一账号的旧信令连接在线。此情况不一定代表发生了另一台设备登录；本机登录凭据已保留。'
                    : '当前连接已取消，保存新地址后会立即重新连接。'}
                </p>
                {connectionDiagnostic && (
                  <p className="cove-connection-diagnostic">
                    <strong>连接诊断：</strong>
                    {connectionDiagnostic}
                  </p>
                )}
                <label className="cove-connection-label" htmlFor="reconnect-server">
                  服务器地址
                </label>
                <div className="cove-connection-input-wrap">
                  <Server size={18} />
                  <input
                    id="reconnect-server"
                    value={draftUrl}
                    onChange={(event) => changeDraftServerURL(event.target.value)}
                    onKeyDown={(event) => event.key === 'Enter' && saveServerAndReconnect()}
                    autoFocus
                  />
                </div>
                <p className="cove-connection-hint">
                  localhost 只适用于服务器所在电脑；朋友的电脑应填写房主提供的公网或局域网地址。
                </p>
                <ServerCertificateToggle
                  tone="light"
                  serverUrl={draftUrl}
                  checked={allowUntrustedCertificate}
                  onChange={setAllowUntrustedCertificate}
                />
                <button
                  className="cove-connection-primary"
                  disabled={!draftUrl.trim()}
                  onClick={saveServerAndReconnect}
                >
                  保存并重新连接
                </button>
              </>
            ) : (
              <div className="text-center" aria-live="polite">
                <div
                  className={`cove-connection-icon ${connected === false ? 'error' : 'pending'}`}
                >
                  {connected === false ? (
                    <WifiOff size={24} />
                  ) : (
                    <LoaderCircle size={24} className="animate-spin" />
                  )}
                </div>
                <h2 id="connection-title" className="cove-connection-title">
                  {activeUpgrade
                    ? '需要更新 Cove'
                    : connectionProblem === 'session-in-use'
                    ? '账号旧连接仍在线'
                    : connected === false
                    ? '暂时无法连接'
                    : '正在连接服务器'}
                </h2>
                <p className="cove-connection-copy">
                  {activeUpgrade
                    ? `服务器要求 ${activeUpgrade.minimumClientVersion} 或更高版本。已暂停连接，请在更新窗口中完成下载并重启安装；本机登录记录已保留。`
                    : connectionProblem === 'session-in-use'
                    ? '服务器仍认为同一登录令牌对应的旧信令连接在线。Cove 会等待服务端完成旧连接超时检测；仍未恢复时会保留本机账号状态，不会误清登录凭据。'
                    : connectionProblem === 'registration-timeout'
                    ? '登录登记确认暂未收到，本轮重试已暂停。已建立的媒体连接和本机登录记录保留，你可以再次尝试登记。'
                    : initialConnectionPending
                    ? 'Cove 最多尝试 30 秒；你也可以立即取消并修改服务器地址。'
                    : 'Cove 会自动重连并恢复你所在的房间。'}
                </p>
                {connectionDiagnostic && (
                  <p className="cove-connection-diagnostic">
                    <strong>连接诊断：</strong>
                    {connectionDiagnostic}
                  </p>
                )}
                <p className="cove-connection-hint">
                  此提示反映 Cove
                  与服务器的信令连接；已建立的语音媒体连接可能仍在传输，所以断联期间暂时还能听到声音。
                </p>
                <p className="cove-connection-server" title={serverURL}>
                  {serverURL}
                </p>
                {(connectionProblem === 'session-in-use' || connectionProblem === 'registration-timeout') && (
                  <button className="cove-connection-primary" onClick={connectionProblem === 'registration-timeout' ? () => retryRegistrationRef.current?.() : retryServerConnection}>
                    再次尝试连接
                  </button>
                )}
                <button className="cove-connection-secondary" onClick={editServer}>
                  取消连接并修改地址
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </HashRouter>
  );
}
