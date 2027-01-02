import {
  app,
  BrowserWindow,
  ClipboardItem,
  clipboard,
  dialog,
  Menu,
  powerMonitor,
  session,
  desktopCapturer,
  globalShortcut,
  ipcMain,
  shell,
  safeStorage,
  screen,
} from "electron";
import path from "path";
import { cpus, homedir } from "node:os";
import { AccountPasswordStore } from './account-password-store';
import { SCREEN_FIELD_TRIALS, screenCaptureFeaturePolicy } from './screen-capture-features';
import { nativeScreenCaptureEnabled, supportsPackedScreenCapture } from './native-screen-capture-policy';
import { NativeScreenCaptureController } from './native-screen-capture';
import { validNativeScreenRequestId, type NativeScreenSourceSelection } from './native-screen-capture-protocol';
import { registerScreenShareActivity } from './screen-share-activity';
import { registerVoiceOutput } from './voice-output';
import { registerScreenAudioOutput } from './screen-audio-output';
import { nativeScreenStartDiagnostic } from './native-screen-capture-diagnostics';
import { createNativeScreenTimingLogger } from './native-screen-capture-timing';
import { registerAccountPasswordIpc } from './account-password-ipc';
import { ServerAccessStore } from './server-access-store';
import { registerServerAccessIpc } from './server-access-ipc';
import { readFileSync, mkdirSync } from "node:fs";
import { promises as dns } from "node:dns";
import { openUpdaterLog, startAutoUpdater } from "./updater";
import type { AutoUpdaterController, UpdateState } from "./updater-core";
import { isUpdateBusy } from './update-state';
import { createInstallationIntegrityController } from './installation-integrity';
import { registerInstallationIntegrityIpc } from './installation-integrity-ipc';
import { handoffRepairInstaller } from './installation-integrity-handoff';
import type { InstallationIntegrityState } from './integrity-state';
import { normalizeExternalHttpUrl } from "./external-links";
import { ServerCertificatePolicy } from "./server-certificate-policy";
import { installNativeResizeState } from "./window-resize";
import { AnnotationOverlayController } from "./annotation-overlay";
import {
  RemoteInputController,
  type RemoteControlActivation,
  type RemoteControlInput,
} from "./remote-control";
import { LOCAL_SCREEN_EXIT_KEY, type RemoteKeyboardEvent } from "./remote-control-keys";
import { RemoteShortcutCapture } from "./remote-shortcut-capture";
import { isCoveDocument, previousCoveExited, RemoteAdministration, runLocalCoveAction } from './remote-administrator';
import { UacPipeSessionBackend, UacServiceManager, type UacCaptureFormat } from './uac-service-client';
import {
  ApplicationAudioCaptureController,
  listApplicationAudioSources,
  resolveApplicationAudioSource,
} from "./application-audio";

// 开发/测试运行的 stdout 可能指向已经关闭的终端管道。此时任何 console 输出都会
// 触发 EPIPE，并被 Electron 当作未捕获异常弹出“main process error”对话框。
// 把断管当成日志丢失忽略掉，保证主进程和屏幕共享接收等功能不受影响。
for (const stream of [process.stdout, process.stderr]) {
  stream?.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") return;
  });
}

const isDev = !app.isPackaged;
function readPackagedBuildFlavor(): string | undefined {
  if (!app.isPackaged) return undefined;
  try {
    const manifest = JSON.parse(
      readFileSync(path.join(app.getAppPath(), "package.json"), "utf8"),
    ) as { coveBuildFlavor?: unknown };
    return typeof manifest.coveBuildFlavor === "string"
      ? manifest.coveBuildFlavor
      : undefined;
  } catch {
    return undefined;
  }
}
const buildFlavor = readPackagedBuildFlavor();
const isNativeCaptureLabBuild = buildFlavor === 'native-capture-lab';
const nativeCaptureEnabled = nativeScreenCaptureEnabled({
  platform: process.platform, arch: process.arch, electronVersion: process.versions.electron,
  isPackaged: app.isPackaged, buildFlavor,
  optIn: process.env.COVE_NATIVE_GPU_CAPTURE, disable: process.env.COVE_DISABLE_NATIVE_GPU_CAPTURE,
});
const screenHardwareAv1Enabled = nativeCaptureEnabled && process.versions.electron === '44.0.0';
// libwebrtc enables the sender extension per process. Signalling negotiates
// it separately for each eligible desktop stream and each subscribing peer.
const signalScreenPlayout = screenHardwareAv1Enabled && process.versions.chrome.startsWith('152.') &&
  !app.commandLine.hasSwitch('force-fieldtrials');
if (process.platform === 'win32') {
  if (signalScreenPlayout)
    app.commandLine.appendSwitch('force-fieldtrials', SCREEN_FIELD_TRIALS);
  // Chromium must discover the hardware encoder at startup. The sender
  // selects the AV1 encoding mode separately for each screen publication.
  const features = screenCaptureFeaturePolicy({
    platform: process.platform,
    chromiumVersion: process.versions.chrome,
    enabledFeatures: [app.commandLine.getSwitchValue('enable-features'),
      ...(screenHardwareAv1Enabled ? ['MediaFoundationAV1Encoding', 'WebRtcAV1HWEncode'] : [])].filter(Boolean).join(','),
    disabledFeatures: app.commandLine.getSwitchValue('disable-features'),
    useDriverRateControl: screenHardwareAv1Enabled,
    // Select the capture configuration qualified for republishing AV1 at 120 FPS.
    disableZeroCopy: screenHardwareAv1Enabled || process.env.COVE_DISABLE_ZERO_COPY_DESKTOP_CAPTURE === '1',
  });
  app.commandLine.appendSwitch('enable-features', features.enabledFeatures);
  if (features.disabledFeatures) app.commandLine.appendSwitch('disable-features', features.disabledFeatures);
}
const nativeFrameSinkPreference = process.env.COVE_NATIVE_FRAME_SINK;
const nativeAv1TextureInput = screenHardwareAv1Enabled &&
  process.env.COVE_NATIVE_GPU_CAPTURE_CPU_FRAMES !== '1' && process.env.COVE_NATIVE_GPU_CAPTURE_PIXEL_FORMAT !== 'nv12';
const nativeExperimentalFrameSink = nativeAv1TextureInput &&
  (nativeFrameSinkPreference === 'worker' || nativeFrameSinkPreference === 'gpu-snapshot')
    ? nativeFrameSinkPreference : undefined;
const isAnnotationFixBuild = buildFlavor === 'annotation-fix';
const isMediaFixBuild = buildFlavor === 'media-fix';
const isNetworkLabBuild = buildFlavor === 'network-lab' || isAnnotationFixBuild || isMediaFixBuild ||
  isNativeCaptureLabBuild;
if (isNetworkLabBuild) {
  const labName = isNativeCaptureLabBuild ? 'Cove Native Capture Lab'
    : isMediaFixBuild ? 'Cove Media Fix' : isAnnotationFixBuild ? 'Cove Annotation Fix' : 'Cove Network Lab';
  const labUserDataPath = process.env.COVE_DESKTOP_DATA_DIR
    ? path.resolve(process.env.COVE_DESKTOP_DATA_DIR)
    : path.join(app.getPath('appData'), labName);
  const labSessionDataPath = path.join(labUserDataPath, "session");
  mkdirSync(labSessionDataPath, { recursive: true });
  app.setPath("userData", labUserDataPath);
  app.setPath("sessionData", labSessionDataPath);
}
// Release builds keep their existing profile. Isolated test builds set both paths above.
if (isDev && process.env.COVE_DESKTOP_DATA_DIR) {
  app.setPath('userData', path.resolve(process.env.COVE_DESKTOP_DATA_DIR));
}
const devRendererURL = process.env.COVE_DEV_RENDERER_URL || 'http://127.0.0.1:55173';
let updaterController: AutoUpdaterController | null = null;
let integrityController: ReturnType<typeof createInstallationIntegrityController> | null = null;
let mainWindow: BrowserWindow | null = null;
let desktopReady = false;
const remoteKeyboardWindows = new WeakSet<BrowserWindow>();
const remoteShortcuts = new RemoteShortcutCapture();

function releaseRemoteKeyboard(win: BrowserWindow, blur = false) {
  if (!remoteKeyboardWindows.delete(win)) return;
  // A native menu can take focus without the video receiving its DOM blur.
  // Only finish keys already observed by this window before retiring capture.
  remoteShortcuts.stop(blur && !win.isDestroyed() && !win.webContents.isDestroyed()
    ? code => win.webContents.send("cove:remote-control:keyboard-input", { code, down: false, repeat: false })
    : undefined);
}
const nativeTimingEnabled = nativeCaptureEnabled && process.env.COVE_NATIVE_GPU_CAPTURE_TIMING === '1';
let nativeTimingLogger: ReturnType<typeof createNativeScreenTimingLogger> | undefined;
const nativeCompletionPreference = process.env.COVE_NATIVE_GPU_CAPTURE_COMPLETION;
let usePackedScreenCapture = false;
if (nativeCaptureEnabled && process.versions.electron === '44.0.0' &&
    process.env.COVE_DISABLE_PACKED_SCREEN_CAPTURE !== '1') {
  void app.whenReady().then(() => app.getGPUInfo('basic')).then(info => {
    usePackedScreenCapture = supportsPackedScreenCapture(info, cpus()[0]?.model ?? '');
  }).catch(() => {});
}
const nativeScreenHelper = app.isPackaged ? path.join(process.resourcesPath, 'native-screen-capture-helper.exe') :
  process.env.COVE_DEV_NATIVE_SCREEN_HELPER || path.join(__dirname, '../build/native-screen-capture-helper.exe');
const nativeScreenCapture = new NativeScreenCaptureController({
  enabled: nativeCaptureEnabled,
  keepRendererActive: nativeCaptureEnabled,
  reuseGpuTextures: process.env.COVE_DISABLE_NATIVE_GPU_TEXTURE_REUSE !== '1',
  preferPackedScreenCapture: () => usePackedScreenCapture,
  allowCpuNv12: screenHardwareAv1Enabled,
  cpuPatches: true,
  timing: nativeTimingEnabled,
  onHelperTiming: nativeTimingEnabled ? (sample, captureNumber) => nativeTimingLogger?.helper(sample, captureNumber) : undefined,
  pixelFormat: process.env.COVE_NATIVE_GPU_CAPTURE_PIXEL_FORMAT === 'nv12' ? 'nv12' : 'bgra',
  storage: process.env.COVE_NATIVE_GPU_CAPTURE_CPU_FRAMES === '1' ? 'cpu' : 'gpu',
  completion: nativeCompletionPreference === 'query' || nativeCompletionPreference === 'fence'
    ? nativeCompletionPreference : undefined,
  helperPath: nativeScreenHelper,
  onSessionFormatChange: (target, format) => {
    if (target === mainWindow?.webContents && format) {
      remoteInputController.updateCaptureFormat({
        width: format.width,
        height: format.height,
        pixelFormat: format.pixelFormat,
        colorSpace: format.colorSpace ?? 'srgb',
      });
    }
  },
});
app.on('child-process-gone', (_event, details) => {
  if (details.type === 'GPU') nativeScreenCapture.gpuProcessGone();
});
if (nativeTimingEnabled) {
  nativeTimingLogger = createNativeScreenTimingLogger({
    snapshot: () => nativeScreenCapture.snapshot(),
    log: value => console.info('[native-screen-timing]', JSON.stringify({ ...value as object, observedAtEpochMs: Date.now() })),
  });
  app.once('before-quit', () => nativeTimingLogger?.stop());
}
const annotationOverlay = new AnnotationOverlayController((token, reason) => {
  mainWindow?.webContents.send('cove:annotation-overlay:failure', { token, reason });
}, (token, input) => {
  mainWindow?.webContents.send('cove:annotation-overlay:input', { token, input });
});
const serverCertificatePolicy = new ServerCertificatePolicy();
const applicationAudioCapture = new ApplicationAudioCaptureController();
// The global Electron loopback source also captures Cove's own voice and
// sound-pack playback. Screen sharing uses a separate native process-loopback
// capture which excludes the Cove process tree.
const screenAudioCapture = new ApplicationAudioCaptureController(
  "cove:screen-audio:chunk",
  "screen",
);
const systemAudioCapture = new ApplicationAudioCaptureController(
  "cove:system-audio:chunk",
);
const uacServiceExecutable = () => app.isPackaged
  ? path.join(process.resourcesPath, 'cove-uac-service.exe')
  : path.join(app.getAppPath(), 'build', 'cove-uac-service.exe');

function fallbackUacCaptureFormat(): UacCaptureFormat {
  try {
    const display = screen.getPrimaryDisplay();
    const rawW = Math.round(display.size.width * display.scaleFactor);
    const rawH = Math.round(display.size.height * display.scaleFactor);
    const scale = Math.min(1, 1920 / Math.max(1, rawW), 1080 / Math.max(1, rawH));
    const width = Math.max(2, Math.floor((rawW * scale) / 2) * 2);
    const height = Math.max(2, Math.floor((rawH * scale) / 2) * 2);
    return { width, height, pixelFormat: 'bgra', colorSpace: 'srgb' };
  } catch {
    return { width: 1280, height: 720, pixelFormat: 'bgra', colorSpace: 'srgb' };
  }
}

let fallbackSecureFrameInFlight = false;
let fallbackSecureRefValid = false;
let fallbackSecureFrameTimer: ReturnType<typeof setTimeout> | undefined;

const uacBackend = new UacPipeSessionBackend();
const remoteInputController = new RemoteInputController((reason) => {
  setRemoteStopShortcut(false);
  mainWindow?.webContents.send("cove:remote-control:emergency-stop", reason);
}, (sessionId, relative) => {
  const owner = mainWindow;
  if (owner && !owner.isDestroyed() && !owner.webContents.isDestroyed())
    owner.webContents.send('cove:remote-control:mouse-mode', sessionId, relative);
}, state => {
  const owner = mainWindow;
  if (owner && !owner.isDestroyed() && !owner.webContents.isDestroyed())
    owner.webContents.send('cove:remote-control:desktop-state', state);
}, ready => {
  const owner = mainWindow;
  if (owner && !owner.isDestroyed() && !owner.webContents.isDestroyed())
    return nativeScreenCapture.waitForRemoteFrame(owner.webContents, ready);
  return undefined;
}, {
  backend: uacBackend,
  getCaptureFormat: () => {
    const owner = mainWindow;
    const active = owner && !owner.isDestroyed() && !owner.webContents.isDestroyed()
      ? nativeScreenCapture.activeCaptureFormat(owner.webContents) : null;
    if (active) {
      return {
        width: active.width,
        height: active.height,
        pixelFormat: active.pixelFormat,
        colorSpace: active.colorSpace ?? 'srgb',
      };
    }
    return fallbackUacCaptureFormat();
  },
  onSecureDesktop: state => {
    if (!state.active) fallbackSecureRefValid = false;
    const owner = mainWindow;
    if (owner && !owner.isDestroyed() && !owner.webContents.isDestroyed()) {
      owner.webContents.send('cove:remote-control:secure-desktop-state', state);
    }
  },
  onSecureFrame: frame => {
    const owner = mainWindow;
    if (!owner || owner.isDestroyed() || owner.webContents.isDestroyed()) return;
    if (nativeScreenCapture.injectSecureDesktopFrame(
      owner.webContents,
      frame,
      () => remoteInputController.acknowledgeSecureFrame(true),
    )) return;
    // Fallback when screen share is using getDisplayMedia instead of native capture.
    if (frame.rect && !fallbackSecureRefValid) {
      remoteInputController.acknowledgeSecureFrame(true);
      return;
    }
    if (fallbackSecureFrameInFlight) {
      if (frame.rect) {
        fallbackSecureRefValid = false;
        remoteInputController.acknowledgeSecureFrame(true);
      }
      return;
    }
    fallbackSecureFrameInFlight = true;
    clearTimeout(fallbackSecureFrameTimer);
    fallbackSecureFrameTimer = setTimeout(() => {
      fallbackSecureFrameInFlight = false;
      fallbackSecureRefValid = false;
      fallbackSecureFrameTimer = undefined;
    }, 1000);
    fallbackSecureFrameTimer.unref?.();
    const rawBuffer = frame.data.buffer;
    let payload: ArrayBuffer;
    if (rawBuffer instanceof ArrayBuffer &&
        frame.data.byteOffset === 0 &&
        frame.data.byteLength === rawBuffer.byteLength) {
      payload = rawBuffer;
    } else {
      payload = new ArrayBuffer(frame.data.byteLength);
      new Uint8Array(payload).set(frame.data);
    }
    try {
      owner.webContents.send('cove:remote-control:secure-frame', {
        width: frame.width,
        height: frame.height,
        pixelFormat: frame.pixelFormat,
        colorSpace: frame.colorSpace ?? 'srgb',
        timestamp: frame.timestamp,
        ...(frame.rect ? { update: frame.rect } : {}),
      }, payload);
      if (!frame.rect) fallbackSecureRefValid = true;
    } catch {
      fallbackSecureFrameInFlight = false;
      fallbackSecureRefValid = false;
      clearTimeout(fallbackSecureFrameTimer);
      fallbackSecureFrameTimer = undefined;
    }
  },
});
let remoteActivationGeneration = 0;
const remoteStopShortcut = "Control+Alt+Shift+X";
const uacServiceManager = new UacServiceManager({
  supported: process.platform === 'win32' && process.arch === 'x64',
  executablePath: uacServiceExecutable,
  coveExecutablePath: () => process.execPath,
  controlled: () => remoteInputController.active,
  waitForStop: () => remoteInputController.waitForStop(),
  updating: () => !!integrityController?.isBusy() || isUpdateBusy(updaterController?.getState().status ?? 'idle'),
  confirmInstall: async update => {
    const owner = mainWindow;
    if (!owner || owner.isDestroyed() || !owner.isFocused()) return false;
    const choice = await dialog.showMessageBox(owner, {
      type: 'info',
      title: 'Cove UAC 安全桌面远控服务',
      message: update ? '更新并重新授权 Cove UAC 安全桌面服务？' : '启用 Cove 原生 UAC 安全桌面远控服务？',
      detail: '该服务完全由 Cove 内置，不依赖任何第三方远控工具。\n\n• 不会关闭 Windows UAC 或安全桌面。\n• 仅在你于远控审批弹窗中明确勾选允许时，对本次会话的指定控制者生效。\n• 控制者需亲自选择每次提示的「是」或「否」，绝不自动批准。\n• 在普通桌面与 UAC 安全桌面中均可按 Ctrl + Alt + Shift + X 立即终止，并可随时在设置中停用卸载。',
      buttons: ['取消', update ? '更新服务' : '启用服务'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    return choice.response === 1 && mainWindow === owner && !owner.isDestroyed();
  },
  confirmUninstall: async () => {
    const owner = mainWindow;
    if (!owner || owner.isDestroyed() || !owner.isFocused()) return false;
    const choice = await dialog.showMessageBox(owner, {
      type: 'warning',
      title: '停用 Cove UAC 安全桌面服务',
      message: '停用并卸载 Cove UAC 安全桌面服务？',
      detail: '卸载后，远控将无法显示或操作 Windows UAC 提示（遇到 UAC 时会自动暂停远控）。你可以随时重新启用。',
      buttons: ['取消', '停用并卸载'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    return choice.response === 1 && mainWindow === owner && !owner.isDestroyed();
  },
  suspendInstall: () => updaterController?.suppressInstallOnQuit() ?? (() => undefined),
});
const remoteAdministration = new RemoteAdministration({
  supported: app.isPackaged && process.platform === 'win32' &&
    path.basename(process.execPath).toLowerCase() === 'cove.exe' &&
    path.dirname(process.resourcesPath) === path.dirname(process.execPath),
  run: action => runLocalCoveAction(process.resourcesPath, action),
  controlled: () => remoteInputController.active,
  waitForStop: () => remoteInputController.waitForStop(),
  updating: () => !!integrityController?.isBusy() || isUpdateBusy(updaterController?.getState().status ?? 'idle'),
  confirm: async () => {
    const owner = mainWindow;
    if (!owner || owner.isDestroyed() || !owner.isFocused()) return false;
    const choice = await dialog.showMessageBox(owner, {
      type: 'warning', title: '管理员权限',
      message: '以管理员身份重新打开 Cove？',
      detail: '请在本机确认 Windows 提示。重启会中断通话和共享，需要重新共享并授权远控。\n\n获准的成员可以操作任务管理器等管理员窗口。管理员权限会持续到退出 Cove。',
      buttons: ['取消', '重新打开'], defaultId: 0, cancelId: 0, noLink: true,
    });
    return choice.response === 1 && mainWindow === owner && !owner.isDestroyed();
  },
  suspendInstall: () => updaterController?.suppressInstallOnQuit() ?? (() => undefined),
  quit: () => app.quit(),
});

function setRemoteStopShortcut(enabled: boolean): boolean {
  globalShortcut.unregister(remoteStopShortcut);
  if (!enabled) return true;
  return globalShortcut.register(remoteStopShortcut, () => {
    ++remoteActivationGeneration;
    remoteInputController.stop();
    setRemoteStopShortcut(false);
    const owner = mainWindow;
    if (owner && !owner.isDestroyed() && !owner.webContents.isDestroyed())
      owner.webContents.send("cove:remote-control:emergency-stop");
  });
}

// A certificate exception is accepted only for the exact HTTPS origin chosen
// in Cove's server settings and only inside the main application window.
app.on(
  "certificate-error",
  (event, webContents, url, _error, _certificate, callback) => {
    if (
      webContents === mainWindow?.webContents &&
      serverCertificatePolicy.allows(url)
    ) {
      event.preventDefault();
      callback(true);
      return;
    }
    callback(false);
  },
);

const unavailableUpdateState: UpdateState = {
  status: "disabled",
  message: "更新服务尚未准备好。",
};

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    // Keep the collapsed control ball slot available with the share rail expanded.
    minWidth: 1100,
    minHeight: 600,
    resizable: true,
    backgroundColor: "#09090b",
    frame: false,
    titleBarStyle: "hidden",
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, "preload.js"),
      additionalArguments: nativeCaptureEnabled ? ['--cove-native-gpu-capture=1',
        ...(screenHardwareAv1Enabled ? ['--cove-native-screen-hardware-av1=1'] : []),
        ...(signalScreenPlayout ? ['--cove-screen-playout=1'] : []),
        ...(nativeAv1TextureInput ? ['--cove-native-av1-opaque=1'] : []),
        ...(nativeExperimentalFrameSink ? ['--cove-native-frame-sink=' + nativeExperimentalFrameSink] : [])] : [],
    },
  });
  mainWindow = win;
  installNativeResizeState(win);
  const releaseScreenInput = () => {
    if (mainWindow !== win) return;
    screenAudioCapture.stop();
    if (remoteInputController.active) {
      ++remoteActivationGeneration;
      remoteInputController.stop();
      setRemoteStopShortcut(false);
    }
  };
  win.on("closed", () => {
    releaseScreenInput();
    releaseRemoteKeyboard(win);
    nativeScreenCapture.reset();
    annotationOverlay.setCaptureSource(null);
    if (mainWindow === win) mainWindow = null;
  });
  win.webContents.on('render-process-gone', () => {
    releaseScreenInput();
    nativeScreenCapture.reset();
    annotationOverlay.setCaptureSource(null);
  });
  win.webContents.on('did-start-navigation', (details, _url, inPlace, isMainFrame) => {
    const mainFrame = typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : Boolean(isMainFrame);
    const sameDocument = typeof details?.isSameDocument === 'boolean' ? details.isSameDocument : Boolean(inPlace);
    if (!mainFrame || sameDocument) return;
    releaseScreenInput();
    nativeScreenCapture.reset();
    annotationOverlay.setCaptureSource(null);
  });
  const notifyWindowState = () => {
    if (!win.isDestroyed()) win.webContents.send("cove:window-state", win.isMaximized());
  };
  win.on("maximize", notifyWindowState);
  win.on("unmaximize", notifyWindowState);
  const notifyScreenFullscreen = (active: boolean) => {
    if (!win.isDestroyed()) win.webContents.send("cove:window:screen-fullscreen-changed", active);
  };
  win.on("enter-full-screen", () => notifyScreenFullscreen(true));
  win.on("leave-full-screen", () => notifyScreenFullscreen(false));
  win.on("blur", () => releaseRemoteKeyboard(win, true));
  win.webContents.on("did-start-navigation", () => releaseRemoteKeyboard(win));
  win.webContents.on("render-process-gone", () => releaseRemoteKeyboard(win));

  Menu.setApplicationMenu(null);

  win.webContents.on("context-menu", (_event, params) => {
    if (!params.isEditable) return;
    Menu.buildFromTemplate([
      { label: "撤销", role: "undo", enabled: params.editFlags.canUndo },
      { label: "重做", role: "redo", enabled: params.editFlags.canRedo },
      { type: "separator" },
      { label: "剪切", role: "cut", enabled: params.editFlags.canCut },
      { label: "复制", role: "copy", enabled: params.editFlags.canCopy },
      { label: "粘贴", role: "paste" },
      { type: "separator" },
      { label: "全选", role: "selectAll", enabled: params.editFlags.canSelectAll },
    ]).popup({ window: win });
  });

  // F12 / Ctrl+Shift+I 切换开发者工具（正式版也能用，方便排查音视频问题）
  win.webContents.on("before-input-event", (event, input) => {
    if (win.isFocused() && remoteKeyboardWindows.has(win) && input.code !== LOCAL_SCREEN_EXIT_KEY) {
      event.preventDefault();
      // Win edges and shell shortcuts come from the focused native filter.
      // Forward ordinary chord keys once, through Electron.
      if (process.platform === 'win32' &&
          (input.code === 'MetaLeft' || input.code === 'MetaRight' ||
           (input.meta && input.type === 'keyDown' && !remoteShortcuts.forwardingWindows))) return;
      const remoteInput: RemoteKeyboardEvent = { code: input.code, down: input.type === "keyDown", repeat: input.isAutoRepeat };
      remoteShortcuts.observe(remoteInput, input.key);
      win.webContents.send("cove:remote-control:keyboard-input", remoteInput);
      return;
    }
    if (input.type !== "keyDown") return;
    const f12 = input.key === "F12";
    const ctrlI =
      (input.control || input.meta) &&
      input.shift &&
      input.key.toLowerCase() === "i";
    if ((f12 || ctrlI) && !input.isAutoRepeat) win.webContents.toggleDevTools();
  });

  if (isDev) {
    // 将渲染进程的 WebRTC 日志同步到启动终端，便于直接定位加入后被清理、
    // 信令超时或媒体轨道错误；正式版不输出这些调试信息。
    win.webContents.on("console-message", (_event, level, message, line, sourceId) => {
      const source = sourceId ? `${path.basename(sourceId)}:${line}` : String(line);
      console.log(`[renderer:${level}] ${message} (${source})`);
    });
    if (process.env.COVE_DEV_TOOLS !== '0') win.webContents.openDevTools({ mode: "detach" });
    // Retry until Vite dev server is ready
    win.webContents.on("did-fail-load", () => {
      setTimeout(() => {
        if (!win.isDestroyed()) win.loadURL(devRendererURL);
      }, 1000);
    });
    win.loadURL(devRendererURL);
  } else {
    win.loadFile(path.join(__dirname, "../dist/index.html"));
  }

  // 麦克风 / 摄像头权限：打包后 getUserMedia 默认会被挂起，必须显式放行，
  // 否则点"加入语音"会静默无反应（getUserMedia 永远不 resolve）。
  session.defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      if (permission === 'pointerLock') {
        callback(webContents === win.webContents && details.isMainFrame && win.isFocused() &&
          remoteKeyboardWindows.has(win));
        return;
      }
      // Fullscreen API 也会经过权限回调；只允许 Cove 主窗口的顶层页面。
      if (permission === "fullscreen") {
        callback(webContents === win.webContents && details.isMainFrame);
        return;
      }
      const allowed = [
        "media",
        "audioCapture",
        "videoCapture",
        "display-capture",
      ];
      callback(allowed.includes(permission));
    },
  );
  // 同步检查（某些 Chromium 路径走这个而非上面的异步 handler）
  session.defaultSession.setPermissionCheckHandler(
    (webContents, permission, _origin, details) => {
      if (permission === 'pointerLock')
        return webContents === win.webContents && details.isMainFrame && win.isFocused() &&
          remoteKeyboardWindows.has(win);
      if (permission === "fullscreen")
        return webContents === win.webContents && details.isMainFrame;
      return [
        "media",
        "audioCapture",
        "videoCapture",
        "display-capture",
      ].includes(permission);
    },
  );

  // Electron 不允许渲染进程直接调用 getDisplayMedia，必须在主进程注册处理函数
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    if (request.frame !== win.webContents.mainFrame) { callback({}); return; }
    desktopCapturer
      .getSources({
        types: ["screen"],
        thumbnailSize: { width: 0, height: 0 },
      })
      .then((sources) => {
        if (!sources.length) {
          callback({});
          return;
        }
        const primaryDisplayId = String(screen.getPrimaryDisplay().id);
        const source =
          sources.find((candidate) => candidate.display_id === primaryDisplayId) ?? sources[0];
        console.info("[screen share] Electron 选择采集源", {
          id: source.id,
          name: source.name,
          screenSourceCount: sources.filter((candidate) =>
            candidate.id.startsWith("screen:"),
          ).length,
          totalSourceCount: sources.length,
        });
        // Do not expose Electron's global `loopback` source here. It includes
        // Cove's own rendered voice/chat audio. The renderer starts a native
        // process-loopback capture with Cove excluded when system audio is
        // requested, and the display stream itself remains video-only.
        annotationOverlay.setCaptureSource(source);
        callback({ video: source });
      })
      .catch((error) => {
        console.error("[screen share] Electron 无法枚举采集源", error);
        callback({});
      });
  });
}

function primaryNativeDisplay(): NativeScreenSourceSelection | undefined {
  try {
    const display = screen.getPrimaryDisplay();
    const displayId = String(display.id);
    return {
      sourceId: 'screen:0:0', displayId, primaryDisplayId: displayId,
      displayCount: screen.getAllDisplays().length, selectedAt: Date.now(),
      sourceWidth: Math.round(display.size.width * display.scaleFactor),
      sourceHeight: Math.round(display.size.height * display.scaleFactor),
    };
  } catch { return undefined; }
}

app.whenReady().then(async () => {
  if (app.isPackaged && process.platform === 'win32' &&
      !await previousCoveExited(app.commandLine.getSwitchValue('cove-wait-for-process'))) {
    dialog.showErrorBox('无法重新打开 Cove', '原窗口仍在运行。请先退出 Cove，再以管理员身份打开。');
    app.quit();
    return;
  }
  desktopReady = true;
  const releaseScreenShareActivity = registerScreenShareActivity(ipcMain, event =>
    event.sender === mainWindow?.webContents && event.senderFrame === mainWindow?.webContents.mainFrame,
    nativeCaptureEnabled ? rendererId => {
      const handles = require(path.join(path.dirname(nativeScreenHelper), 'native-screen-handles.node'));
      return handles.acquireAudioClock?.(rendererId);
    } : undefined);
  app.once('before-quit', releaseScreenShareActivity);
  if (screenHardwareAv1Enabled) {
    const closeOutput = registerScreenAudioOutput(ipcMain, event =>
      event.sender === mainWindow?.webContents && event.senderFrame === mainWindow?.webContents.mainFrame,
      nativeScreenHelper, () => app.getAppMetrics()
        .find(metric => metric.type === 'Utility' && metric.serviceName === 'audio.mojom.AudioService')?.pid);
    app.once('before-quit', closeOutput);
  }
  if (process.platform === 'win32' && process.arch === 'x64') {
    const voiceHelper = app.isPackaged ? path.join(process.resourcesPath, 'voice-output-helper.exe')
      : path.join(__dirname, '../build/voice-output-helper.exe');
    const closeVoiceOutput = registerVoiceOutput(ipcMain, event =>
      event.sender === mainWindow?.webContents && event.senderFrame === mainWindow?.webContents.mainFrame,
      voiceHelper, () => app.getAppMetrics()
        .find(metric => metric.type === 'Utility' && metric.serviceName === 'audio.mojom.AudioService')?.pid);
    app.once('before-quit', closeVoiceOutput);
  }
  const integritySender = (event: Electron.IpcMainInvokeEvent) =>
    event.sender === mainWindow?.webContents && event.senderFrame === mainWindow?.webContents.mainFrame;
  ipcMain.handle('cove:native-screen:select', (event) => {
    if (!integritySender(event) || !nativeCaptureEnabled) return null;
    const selection = primaryNativeDisplay();
    if (!selection) return null;
    const display = nativeScreenCapture.authorizeDisplay(event.sender, selection);
    if (display) annotationOverlay.setCaptureSource({ id: selection.sourceId, display_id: selection.displayId });
    return display;
  });
  ipcMain.handle('cove:native-screen:release', (event, authorizationId) => {
    if (!integritySender(event) || !validNativeScreenRequestId(authorizationId) ||
        !nativeScreenCapture.releaseDisplay(event.sender, authorizationId)) return false;
    annotationOverlay.setCaptureSource(null);
    return true;
  });
  ipcMain.handle('cove:native-screen:start', async (event, requestId, options, authorizationId) => {
    if (!integritySender(event)) return { ok: false, reason: 'untrusted_sender' };
    if (!validNativeScreenRequestId(authorizationId)) return { ok: false, reason: 'authorization_expired' };
    nativeTimingLogger?.start();
    const result = await nativeScreenCapture.start(event.sender, requestId, options,
      { id: authorizationId, currentSelection: primaryNativeDisplay });
    try {
      console.info('[native-screen-start]', JSON.stringify(nativeScreenStartDiagnostic(result, nativeScreenCapture.snapshot())));
    } catch { /* Observability must never change capture or fallback behavior. */ }
    return result;
  });
  ipcMain.handle('cove:native-screen:stop', (event, requestId, fault) => integritySender(event)
    ? nativeScreenCapture.stop(event.sender, requestId, fault) : false);
  ipcMain.on('cove:native-screen:cpu-frame-done', (event, metadata) => {
    if (event.sender === mainWindow?.webContents && !event.sender.isDestroyed() &&
        event.senderFrame === mainWindow?.webContents.mainFrame)
      nativeScreenCapture.acknowledgeCpuFrame(event.sender, metadata);
  });
  ipcMain.on('cove:native-screen:cached-gpu-frame-done', (event, metadata) => {
    if (event.sender === mainWindow?.webContents && !event.sender.isDestroyed() &&
        event.senderFrame === mainWindow?.webContents.mainFrame)
      nativeScreenCapture.acknowledgeGpuFrame(event.sender, event.senderFrame, metadata);
  });
  ipcMain.on('cove:native-screen:secure-frame-done', (event, metadata) => {
    if (event.sender === mainWindow?.webContents && !event.sender.isDestroyed() &&
        event.senderFrame === mainWindow?.webContents.mainFrame) {
      const resetRef = nativeScreenCapture.acknowledgeSecureFrame(event.sender, metadata);
      remoteInputController.acknowledgeSecureFrame(resetRef);
    }
  });
  ipcMain.on('cove:remote-control:secure-frame-done', (event, resetRef) => {
    if (event.sender === mainWindow?.webContents && !event.sender.isDestroyed() &&
        event.senderFrame === mainWindow?.webContents.mainFrame) {
      fallbackSecureFrameInFlight = false;
      if (resetRef === true) fallbackSecureRefValid = false;
      clearTimeout(fallbackSecureFrameTimer);
      fallbackSecureFrameTimer = undefined;
      remoteInputController.acknowledgeSecureFrame(resetRef === true);
    }
  });
  const unavailableIntegrityState: InstallationIntegrityState = {
    status: 'disabled', version: app.getVersion(), platform: process.platform, arch: process.arch,
    message: '安装完整性服务尚未就绪。',
  };
  registerInstallationIntegrityIpc<Electron.IpcMainInvokeEvent>(ipcMain, {
    controller: () => integrityController,
    isTrustedSender: integritySender,
    unavailableState: unavailableIntegrityState,
    openRelease: async () => {
      const version = app.getVersion();
      const url = /^\d+\.\d+\.\d+$/.test(version)
        ? `https://github.com/LumineTraveller/Cove/releases/tag/v${version}`
        : 'https://github.com/LumineTraveller/Cove/releases';
      try { await shell.openExternal(url); return true; } catch { return false; }
    },
  });
  registerAccountPasswordIpc(ipcMain, new AccountPasswordStore(path.join(app.getPath('userData'), 'account-passwords.v1.json'), safeStorage),
    event => event.sender === mainWindow?.webContents && event.senderFrame === mainWindow?.webContents.mainFrame);
  registerServerAccessIpc(ipcMain, new ServerAccessStore(path.join(app.getPath('userData'), 'server-access.v1.json'), safeStorage),
    event => event.sender === mainWindow?.webContents && event.senderFrame === mainWindow?.webContents.mainFrame);
  const annotationSender = (event: Electron.IpcMainInvokeEvent) =>
    event.sender === mainWindow?.webContents && event.senderFrame === mainWindow?.webContents.mainFrame;
  ipcMain.handle('cove:annotation-overlay:bind', (event, sessionId: unknown) =>
    annotationSender(event) ? annotationOverlay.bind(sessionId) : { error: '无效的桌面批注请求。' });
  ipcMain.handle('cove:annotation-overlay:update', (event, token: unknown, frame: unknown) =>
    annotationSender(event) && annotationOverlay.update(token, frame));
  ipcMain.handle('cove:annotation-overlay:input-mode', (event, token: unknown, active: unknown) =>
    annotationSender(event) && annotationOverlay.setInputActive(token, active));
  ipcMain.on('cove:annotation-overlay:input', (event, token: unknown, input: unknown) => {
    if (event.senderFrame === event.sender.mainFrame) annotationOverlay.handleInput(event.sender, token, input);
  });
  ipcMain.handle('cove:annotation-overlay:close', (event, token: unknown) => {
    if (!annotationSender(event) || typeof token !== 'string') return false;
    annotationOverlay.close(token);
    return true;
  });
  ipcMain.handle("cove:window:minimize", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return false;
    win.minimize();
    return true;
  });
  ipcMain.handle("cove:window:toggle-maximize", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return false;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return win.isMaximized();
  });
  ipcMain.handle("cove:window:is-maximized", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return Boolean(win && !win.isDestroyed() && win.isMaximized());
  });
  ipcMain.handle("cove:window:screen-fullscreen", (event, active: unknown) => {
    const win = mainWindow;
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame ||
        typeof active !== "boolean") return false;
    win.setFullScreen(active);
    return true;
  });
  ipcMain.handle("cove:window:close", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return false;
    win.close();
    return true;
  });
  ipcMain.handle("cove:window:focus", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return false;
    if (win.isMinimized()) win.restore();
    win.show();
    // Windows 有前台锁定：非用户手势触发的 focus 往往提不到最前。
    // 短暂置顶再取消，确保审批弹窗在后台时也能立刻露出。
    win.setAlwaysOnTop(true);
    win.moveTop();
    win.focus();
    setTimeout(() => {
      if (!win.isDestroyed()) win.setAlwaysOnTop(false);
    }, 400);
    return true;
  });
  ipcMain.handle("cove:shell:open-external", async (_event, value: unknown) => {
    const url = normalizeExternalHttpUrl(value);
    if (!url) return false;
    await shell.openExternal(url);
    return true;
  });
  ipcMain.handle("cove:clipboard:write-text", (event, value: unknown) => {
    if (event.sender !== mainWindow?.webContents || typeof value !== "string")
      return false;
    try {
      clipboard.writeText(value);
      return true;
    } catch (error) {
      console.error("[clipboard] 文本写入失败", error);
      return false;
    }
  });
  ipcMain.handle("cove:clipboard:write-image", async (event, value: unknown, mimeType: unknown, pngFallback: unknown) => {
    if (event.sender !== mainWindow?.webContents) return false;
    if (!(value instanceof Uint8Array) || value.byteLength === 0) return false;
    if (mimeType !== "image/png" && mimeType !== "image/gif") return false;
    if (mimeType === "image/gif" && (!(pngFallback instanceof Uint8Array) || pngFallback.byteLength === 0)) return false;
    try {
      const imageBytes = Buffer.from(value);
      const imageData: Record<string, Blob | string> = mimeType === "image/gif"
        ? {
            "image/gif": new Blob([imageBytes], { type: "image/gif" }),
            "image/png": new Blob([Buffer.from(pngFallback as Uint8Array)], { type: "image/png" }),
            "text/html": `<img src="data:image/gif;base64,${imageBytes.toString("base64")}">`,
          }
        : { "image/png": new Blob([imageBytes], { type: "image/png" }) };
      await clipboard.write([
        new ClipboardItem(imageData),
      ]);
      return true;
    } catch (error) {
      console.error("[clipboard] 图片写入失败", error);
      return false;
    }
  });
  ipcMain.handle("cove:clipboard:read-gif", async (event) => {
    if (event.sender !== mainWindow?.webContents) return null;
    try {
      const item = (await clipboard.read()).find((entry) => entry.types.includes("image/gif"));
      if (!item) return null;
      const blob = await item.getType("image/gif");
      if (!(blob instanceof Blob) || blob.size === 0 || blob.size > 10 * 1024 * 1024) return null;
      return new Uint8Array(await blob.arrayBuffer());
    } catch (error) {
      console.error("[clipboard] 动图读取失败", error);
      return null;
    }
  });
  ipcMain.handle(
    "cove:security:set-server-certificate-exception",
    (event, serverUrl: unknown, enabled: unknown) => {
      if (event.sender !== mainWindow?.webContents) return null;
      return serverCertificatePolicy.configure(serverUrl, enabled);
    },
  );
  ipcMain.handle(
    "cove:security:resolve-server-addresses",
    async (event, hostname: unknown): Promise<string[]> => {
      if (event.sender !== mainWindow?.webContents || typeof hostname !== "string") return [];
      const value = hostname.trim().replace(/^\[|\]$/g, "");
      if (!value || value.length > 253 || /[\s/\\]/.test(value)) return [];
      try {
        const records = await dns.lookup(value, { all: true, verbatim: false });
        return records.map(record => record.address);
      } catch {
        return [];
      }
    },
  );
  const trustedRemoteFrame = (event: Electron.IpcMainInvokeEvent) =>
    !!mainWindow && !mainWindow.isDestroyed() && !event.sender.isDestroyed() && integritySender(event) &&
    (isDev || isCoveDocument(event.senderFrame?.url ?? '', path.join(__dirname, '../dist/index.html')));
  const stopOnPowerEvent = () => {
    if (remoteInputController.usesUacControl) {
      ++remoteActivationGeneration;
      remoteInputController.stop();
      setRemoteStopShortcut(false);
      const owner = mainWindow;
      if (owner && !owner.isDestroyed() && !owner.webContents.isDestroyed())
        owner.webContents.send('cove:remote-control:emergency-stop', '系统已锁定或挂起，UAC 远程控制已自动结束。');
    }
  };
  powerMonitor.on('lock-screen', stopOnPowerEvent);
  powerMonitor.on('suspend', stopOnPowerEvent);
  // An ordered IPC round trip after the video gains focus.
  // Chromium's permission request otherwise races the keyboard-capture IPC.
  ipcMain.handle('cove:remote-control:game-mouse-ready', event =>
    trustedRemoteFrame(event) && !!mainWindow && mainWindow.isFocused() && remoteKeyboardWindows.has(mainWindow));
  ipcMain.handle('cove:remote-control:windows-access', (event, ...args: unknown[]) =>
    trustedRemoteFrame(event) && !args.length ? remoteAdministration.access() : 'unsupported');
  ipcMain.handle('cove:remote-control:uac-service-status', (event, ...args: unknown[]) =>
    trustedRemoteFrame(event) && !args.length
      ? uacServiceManager.status()
      : { supported: false, binaryAvailable: false, installed: false, running: false, pipeReady: false, needsUpdate: false, exeAuthorized: false, ready: false });
  ipcMain.handle('cove:remote-control:uac-service-install', (event, ...args: unknown[]) => {
    const owner = mainWindow;
    if (args.length || !owner || !trustedRemoteFrame(event) || !owner.isFocused())
      return { ok: false, reason: '请在本机的 Cove 窗口中操作。' };
    return uacServiceManager.install(() => owner === mainWindow && trustedRemoteFrame(event));
  });
  ipcMain.handle('cove:remote-control:uac-service-uninstall', (event, ...args: unknown[]) => {
    const owner = mainWindow;
    if (args.length || !owner || !trustedRemoteFrame(event) || !owner.isFocused())
      return { ok: false, reason: '请在本机的 Cove 窗口中操作。' };
    return uacServiceManager.uninstall(() => owner === mainWindow && trustedRemoteFrame(event));
  });
  ipcMain.handle('cove:remote-control:reopen-as-administrator', (event, ...args: unknown[]) => {
    const owner = mainWindow;
    if (args.length || !owner || !trustedRemoteFrame(event) || !owner.isFocused())
      return { ok: false, reason: '请在本机的 Cove 窗口中操作。' };
    return remoteAdministration.reopen(() => owner === mainWindow && trustedRemoteFrame(event));
  });
  ipcMain.on("cove:remote-control:keyboard-capture", (event, active: unknown, desktop?: unknown) => {
    const win = mainWindow;
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame ||
        typeof active !== "boolean") return;
    if (!active || !win.isFocused()) { releaseRemoteKeyboard(win); return; }
    remoteKeyboardWindows.add(win);
    remoteShortcuts.start(win.getNativeWindowHandle(), desktop === true, shortcut => {
      if (win.isDestroyed() || !win.isFocused() || !remoteKeyboardWindows.has(win)) return;
      win.webContents.send("cove:remote-control:system-shortcut", shortcut);
    }, code => {
      if (win.isDestroyed() || win.webContents.isDestroyed() || !remoteKeyboardWindows.has(win)) return;
      win.webContents.send("cove:remote-control:keyboard-input", { code, down: false, repeat: false });
    });
  });
  ipcMain.handle(
    "cove:remote-control:set-active",
    async (event, sessionId: unknown, desktopInput?: unknown, desktopSync?: unknown, uacControl?: unknown): Promise<RemoteControlActivation> => {
      if (
        !trustedRemoteFrame(event) ||
        (desktopInput !== undefined && desktopInput !== 1) ||
        (desktopSync !== undefined && (desktopSync !== 1 || desktopInput !== 1)) ||
        (uacControl !== undefined && (uacControl !== 1 || desktopInput !== 1)) ||
        (sessionId !== null && typeof sessionId !== "string")
      )
        return { ok: false, reason: "远程控制请求无效。" };
      if (sessionId !== null && (remoteAdministration.busy || uacServiceManager.busy))
        return { ok: false, reason: '正在切换 Windows 权限服务，请稍后重新申请远控。' };
      const generation = ++remoteActivationGeneration;
      if (!setRemoteStopShortcut(sessionId !== null)) {
        remoteInputController.stop();
        // 最常见的成因是另一个 Cove 实例（例如正式安装版与开发版同时运行）
        // 已经占用了这个全局热键；Windows 会返回 ERROR_HOTKEY_ALREADY_REGISTERED。
        const reason =
          `紧急停止快捷键 ${remoteStopShortcut.replace(/\+/g, " + ")} 已被其他程序占用，` +
          "无法保证随时中止远程控制。请关闭另一个 Cove 实例或占用该快捷键的程序后重试。";
        console.error(`[remote-control] ${reason}`);
        return { ok: false, reason };
      }
      const enabled = await remoteInputController.setActive(sessionId, desktopInput, desktopSync, uacControl);
      if (generation !== remoteActivationGeneration)
        return { ok: false, reason: "远程控制状态已被新的请求取代。" };
      if (!enabled) {
        setRemoteStopShortcut(false);
        const reason = uacControl === 1
          ? "Cove UAC 安全桌面服务不可用，请确认服务已启用并运行。"
          : "本机远程输入组件不可用，控制已终止。";
        console.error(`[remote-control] ${reason}`);
        return { ok: false, reason };
      }
      return { ok: true };
    },
  );
  ipcMain.handle(
    "cove:remote-control:input",
    (event, sessionId: unknown, input: unknown) => {
      if (
        !trustedRemoteFrame(event) || remoteAdministration.busy ||
        typeof sessionId !== "string"
      )
        return false;
      const sent = remoteInputController.send(sessionId, input as RemoteControlInput);
      if (sent && !remoteInputController.usesDesktopInput) nativeScreenCapture.noteRemoteInput(event.sender);
      return sent;
    },
  );
  ipcMain.handle("cove:update:get-settings", (event, ...args: unknown[]) =>
    integritySender(event) && !args.length
      ? updaterController?.getSettings() ?? { serverUrl: '', automaticEnabled: false }
      : { serverUrl: '', automaticEnabled: false });
  ipcMain.handle("cove:update:save-settings", (event, ...args: unknown[]) => {
    if (!integritySender(event) || args.length !== 1 || typeof args[0] !== 'string') {
      return { ok: false, settings: { serverUrl: '', automaticEnabled: false }, error: '无效的更新设置请求。' };
    }
    return updaterController?.saveSettings(args[0]) ?? {
      ok: false, settings: { serverUrl: '', automaticEnabled: false }, error: '更新服务尚未准备好。',
    };
  });
  ipcMain.handle("cove:update:check-automatically", (event, ...args: unknown[]) =>
    integritySender(event) && !args.length && !integrityController?.isBusy()
      ? updaterController?.checkAutomatically() ?? unavailableUpdateState : unavailableUpdateState);
  ipcMain.handle("cove:update:check-github", (event, ...args: unknown[]) =>
    integritySender(event) && !args.length && !integrityController?.isBusy()
      ? updaterController?.checkGithub() ?? unavailableUpdateState : unavailableUpdateState);
  ipcMain.handle(
    "cove:update:get-state",
    () => updaterController?.getState() ?? unavailableUpdateState,
  );
  ipcMain.handle(
    "cove:update:check",
    (event) => {
      if (event.sender !== mainWindow?.webContents) return unavailableUpdateState;
      if (integrityController?.isBusy()) return {
        status: 'error', message: '安装完整性操作正在进行，请完成后再检查更新。',
        errorCode: 'INSTALLATION_MAINTENANCE_BUSY',
      } satisfies UpdateState;
      return updaterController?.checkNow() ?? unavailableUpdateState;
    },
  );
  ipcMain.handle(
    "cove:update:install",
    (event, ...args: unknown[]) => integritySender(event) && !args.length && !integrityController?.isBusy()
      ? updaterController?.installNow() ?? false : false,
  );
  ipcMain.handle("cove:update:open-log", (event) => {
    if (event.sender !== mainWindow?.webContents) return false;
    return openUpdaterLog();
  });
  ipcMain.handle("cove:application-audio:list", async (event) => {
    if (event.sender !== mainWindow?.webContents) return [];
    return listApplicationAudioSources();
  });
  for (const [channel, capture] of [
    ["cove:application-audio:chunk:ack", applicationAudioCapture],
    ["cove:screen-audio:chunk:ack", screenAudioCapture],
    ["cove:system-audio:chunk:ack", systemAudioCapture],
  ] as const) {
    ipcMain.on(channel, (event, sequence: unknown) => {
      if (event.sender === mainWindow?.webContents) capture.acknowledge(event.sender, sequence);
    });
  }
  ipcMain.handle(
    "cove:application-audio:start",
    async (event, sourceId: unknown) => {
      if (
        event.sender !== mainWindow?.webContents ||
        typeof sourceId !== "string"
      )
        return { ok: false, error: "无效的应用音频请求。" };
      try {
        const source = await resolveApplicationAudioSource(sourceId);
        if (!source)
          return {
            ok: false,
            error: "所选应用已关闭或无法捕获。请刷新列表后重试。",
          };
        applicationAudioCapture.start(event.sender, source);
        return { ok: true };
      } catch (error) {
        console.error("[application-audio] 启动失败", error);
        return {
          ok: false,
          error:
            error instanceof Error ? error.message : "无法启动应用音频捕获。",
        };
      }
    },
  );
  ipcMain.handle("cove:application-audio:stop", (event) => {
    if (event.sender !== mainWindow?.webContents) return false;
    applicationAudioCapture.stop();
    return true;
  });
  ipcMain.on('cove:screen-audio:input', (event, session: unknown) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame ||
        event.ports.length !== 1) {
      event.ports.forEach(port => port.close());
      return;
    }
    screenAudioCapture.attachScreenPort(event.sender, session, event.ports[0]);
  });
  ipcMain.handle("cove:screen-audio:start", async (event) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame)
      return { ok: false, error: "无效的系统音频请求。" };
    try {
      // The main process is the root of the renderer/GPU/audio process tree.
      // The native process-loopback API's exclude mode therefore removes all
      // audio rendered by Cove while retaining other desktop applications.
      const session = await screenAudioCapture.startExcludingProcess(event.sender, process.pid);
      return { ok: true, session };
    } catch (error) {
      console.error("[screen-audio] 启动失败", error);
      return {
        ok: false,
        error:
          error instanceof Error ? error.message : "无法启动系统音频捕获。",
      };
    }
  });
  ipcMain.handle("cove:screen-audio:stop", (event) => {
    if (event.sender !== mainWindow?.webContents) return false;
    screenAudioCapture.stop();
    return true;
  });
  ipcMain.handle("cove:system-audio:start", (event) => {
    if (event.sender !== mainWindow?.webContents)
      return { ok: false, error: "无效的系统音频请求。" };
    try {
      systemAudioCapture.startExcludingProcess(event.sender, process.pid);
      return { ok: true };
    } catch (error) {
      console.error("[system-audio] 启动失败", error);
      return {
        ok: false,
        error:
          error instanceof Error ? error.message : "无法启动系统音频捕获。",
      };
    }
  });
  ipcMain.handle("cove:system-audio:stop", (event) => {
    if (event.sender !== mainWindow?.webContents) return false;
    systemAudioCapture.stop();
    return true;
  });
  createWindow();
  integrityController = createInstallationIntegrityController({
    isPackaged: app.isPackaged && !isNetworkLabBuild,
    platform: process.platform,
    arch: process.arch,
    version: app.getVersion(),
    installRoot: path.dirname(process.execPath),
    userDataDir: app.getPath('userData'),
    cacheRoot: path.join(app.getPath('temp'), 'cove-installation-integrity'),
    getUpdateServerUrl: () => updaterController?.getSettings().serverUrl ?? '',
    updaterCacheDir: path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'cove-client-updater'),
    publishState: state => {
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send('cove:integrity:state', state);
      }
    },
    isExternalBusy: () => remoteAdministration.busy || isUpdateBusy(updaterController?.getState().status ?? 'idle'),
    confirmInstall: async () => {
      const win = mainWindow;
      if (!win || win.isDestroyed()) return false;
      const result = await dialog.showMessageBox(win, {
        type: 'warning',
        title: '修复 Cove 安装',
        message: `退出 Cove 并启动当前版本 ${app.getVersion()} 的修复安装器？`,
        detail: '请先保存正在进行的工作。通话和屏幕共享会中断。安装器将按 Windows 正常流程请求确认，请选择原安装位置。账户、聊天记录和语音包不属于完整性检查范围；无需卸载或清除应用数据。安装后重新检查才能确认修复结果。',
        buttons: ['取消', '退出并启动修复安装器'],
        defaultId: 0, cancelId: 0, noLink: true,
      });
      return result.response === 1 && mainWindow === win && !win.isDestroyed();
    },
    openInstaller: file => handoffRepairInstaller(file, {
      suspendAutoInstall: () => updaterController?.suppressInstallOnQuit() ?? (() => undefined),
      openPath: installer => shell.openPath(installer),
    }),
    quit: () => app.quit(),
  });
  // Experimental installs must never discover or install formal Cove releases.
  updaterController = isNetworkLabBuild ? null : startAutoUpdater(app.isPackaged,
    () => remoteAdministration.busy || !!integrityController?.isBusy());
});

app.on("will-quit", () => {
  remoteShortcuts.stop();
  nativeScreenCapture.reset();
  annotationOverlay.setCaptureSource(null);
  applicationAudioCapture.stop();
  screenAudioCapture.stop();
  systemAudioCapture.stop();
  remoteInputController.stop();
  setRemoteStopShortcut(false);
  updaterController?.dispose();
  integrityController?.dispose();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (desktopReady && BrowserWindow.getAllWindows().length === 0) createWindow();
});
