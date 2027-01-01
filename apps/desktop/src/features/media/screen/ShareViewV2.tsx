import { useRef } from 'react';
import { MonitorPlay, Cursor as MousePointer2, Radio, X } from '@phosphor-icons/react';
import { useWebRTC } from '../useWebRTC';
import { useScreenFullscreen } from './useScreenFullscreen';
import { useScreenPictureInPicture } from './useScreenPictureInPicture';
import { useScreenPresentation } from './useScreenPresentation';
import { diagnosticPacketLoss } from '../diagnostics/mediaDiagnostics';
import { type RemoteControlInput } from '../../remote-control/remoteControl';
import type { RemoteDesktopWait } from '../../remote-control/remoteControlSession';
import { RemoteScreenVideo, LocalScreenVideo } from './ScreenVideo';
import type { ScreenVideoSizeListener } from './screenVideoPlayback';
import { DiagnosticsOverlayV2 } from '../diagnostics/DiagnosticsOverlayV2';
import { ShareStatusBarV2 } from './ShareStatusBarV2';
import { socket } from '../../connection/socket';
import { useScreenAnnotations } from '../annotation/useScreenAnnotations';
import { ScreenAnnotationLayer } from '../annotation/ScreenAnnotationLayer';
import { useSharerAnnotationOverlay } from '../annotation/useSharerAnnotationOverlay';

export function ShareViewV2({
  rtc,
  roomId,
  debug,
  onToggleDebug,
  remoteControl,
  sharerName,
  onInput,
  onRequestRemote,
  onStopRemote,
  onEnd,
  onRemoteVideoSize,
  diagnosticsCompact,
  onToggleDiagnosticsCompact,
}: {
  rtc: ReturnType<typeof useWebRTC>;
  roomId: string;
  debug: boolean;
  onToggleDebug: () => void;
  remoteControl: {
    desktopWait?: RemoteDesktopWait | null;
    inputTransport?: 'QUIC' | 'Socket.IO';
    phone?: boolean;
    relativeMouse?: boolean;
    textInput?: boolean;
    state: 'available' | 'pending' | 'active' | 'unsupported';
    sharerActive?: boolean;
    uacActive?: boolean;
    secureDesktop?: boolean;
    controllerName?: string;
    cooldownSeconds?: number;
  };
  sharerName: string;
  onInput: (input: RemoteControlInput) => void;
  onRequestRemote: () => void;
  onStopRemote: () => void;
  onEnd: () => void;
  onRemoteVideoSize?: ScreenVideoSizeListener;
  diagnosticsCompact: boolean;
  onToggleDiagnosticsCompact: () => void;
}) {
  const local = Boolean(rtc.localScreen);
  const remote = rtc.remoteScreen;
  const videoHostRef = useRef<HTMLDivElement>(null);
  const pictureInPicture = useScreenPictureInPicture(videoHostRef, remote?.stream ?? null);
  const floating = pictureInPicture.active || pictureInPicture.pending;
  const publication = remote ? rtc.availableScreens.find(screen => screen.socketId === remote.socketId) : undefined;
  const coveInput = remoteControl.state === 'active';
  const displayed = useScreenPresentation(remote, {
    floating,
    smooth: publication?.smoothPlayback === true && !publication.remoteControlActive && !coveInput,
    controlling: publication?.remoteControlActive === true || coveInput,
    expectsAudio: Boolean(publication?.audioProducerId),
  });
  const displayedSelf = local && !remote;
  const ownAnnotations = useScreenAnnotations({ socket, roomId, sharerSocketId: rtc.localSocketId ?? '',
    sessionId: rtc.localScreenProducerId, self: true, active: local });
  const remoteSessionId = publication?.videoProducerId ?? null;
  const viewerAnnotations = useScreenAnnotations({ socket, roomId, sharerSocketId: remote?.socketId ?? '',
    sessionId: remoteSessionId, self: false, active: Boolean(remote) });
  const annotations = remote ? viewerAnnotations : ownAnnotations;
  const overlayError = useSharerAnnotationOverlay(ownAnnotations, rtc.localScreen, rtc.localScreenProducerId);
  const lastVolume = useRef({ self: 100, remote: 100 });
  const {
    screenContainerRef,
    screenMaximized,
    nativeFullscreen,
    exitFullscreen,
    toggleFullscreen,
    toggleNativeFullscreen,
  } = useScreenFullscreen(Boolean(rtc.localScreen || rtc.remoteScreen));
  const sharer = sharerName;
  const end = () => {
    void exitFullscreen().catch(error => console.warn('[screen] 退出全屏失败', error));
    onEnd();
  };
  const volumeTarget = displayedSelf ? 'self' : 'remote';
  const currentVolume = (displayedSelf ? rtc.screenShareVolume : rtc.screenReceiveVolume) * 100;
  const setCurrentVolume = (value: number) => {
    if (value > 0) lastVolume.current[volumeTarget] = value;
    if (displayedSelf) rtc.setScreenShareVolume(value / 100);
    else rtc.setScreenReceiveVolume(value / 100);
  };
  const toggleVolumeMute = () => {
    if (currentVolume === 0) setCurrentVolume(lastVolume.current[volumeTarget] || 100);
    else {
      lastVolume.current[volumeTarget] = currentVolume;
      setCurrentVolume(0);
    }
  };
  return (
    <div className={`share-view ${nativeFullscreen ? 'application-fullscreen-view' : screenMaximized ? 'screen-maximized' : ''}`}>
      <div ref={screenContainerRef} className="video-surface">
        {nativeFullscreen && (
          <button type="button" className="screen-fullscreen-exit" title="退出全屏（F11）"
            onClick={() => void exitFullscreen().catch(error => console.warn('[screen] 退出全屏失败', error))}>
            退出全屏 <kbd>F11</kbd>
          </button>
        )}
        <div className="video-content" ref={videoHostRef}>
          {remote ? (
            <RemoteScreenVideo
              stream={remote.stream}
              displayed={displayed}
              diagnosticsEnabled={rtc.statsEnabled}
              controlling={coveInput && (!annotations.localActive || annotations.tool === 'cursor') && !floating}
              desktopWait={remoteControl.desktopWait?.sharerSocketId === remote.socketId ? remoteControl.desktopWait : null}
              onStopRemote={onStopRemote}
              touchTarget={remoteControl.phone}
              relativeMouse={remoteControl.relativeMouse}
              textInput={remoteControl.textInput}
              onInput={onInput}
              onSize={onRemoteVideoSize}
            />
          ) : local ? (
            <LocalScreenVideo stream={rtc.localScreen!} diagnosticsEnabled={rtc.statsEnabled} />
          ) : (
            <div className="video-placeholder">
              <MonitorPlay size={42} />
              <span>共享画面将在这里显示</span>
            </div>
          )}
          {displayedSelf && window.coveAnnotationOverlay?.setInputActive
            ? annotations.localActive && <p className="annotation-owner-status" role="status">
                已开启共享屏幕绘画。共享窗口时请切回该窗口。按 Ctrl+Alt+Shift+A 退出。
                <button onClick={annotations.exit}>退出绘画</button>
              </p>
            : !floating && <ScreenAnnotationLayer annotations={annotations} self={displayedSelf} videoHostRef={videoHostRef}
                diagnosticsMode={debug ? diagnosticsCompact ? 'compact' : 'expanded' : undefined} />}
          {overlayError && <p className="annotation-layer-status" role="status">{overlayError}</p>}
          {pictureInPicture.active && <div className="screen-floating-status" role="status">
            <MonitorPlay size={30} />
            <span>正在置顶小窗中观看</span>
            <button onClick={() => { void pictureInPicture.close(); }}>返回主窗口</button>
          </div>}
          {pictureInPicture.error && <p className="screen-floating-error" role="status">{pictureInPicture.error}</p>}
        </div>
        {debug && (
          <DiagnosticsOverlayV2
            rtc={rtc}
            remoteInputTransport={remoteControl.inputTransport}
            compact={diagnosticsCompact}
            onToggleCompact={onToggleDiagnosticsCompact}
          />
        )}
        {false && (
          <div className="debug-overlay">
            <header>
              <Radio size={17} weight="fill" />
              媒体调试
              <button className="icon-btn" onClick={onToggleDebug} aria-label="关闭调试信息">
                <X size={15} />
              </button>
            </header>
            <div>
              <span>分辨率</span>
              <b>
                {rtc.stats.width && rtc.stats.height
                  ? `${rtc.stats.width} × ${rtc.stats.height}`
                  : '等待数据'}
              </b>
            </div>
            <div>
              <span>帧率</span>
              <b>{local ? rtc.stats.sendFps ?? '—' : rtc.stats.receiveFps ?? '—'} fps</b>
            </div>
            <div>
              <span>码率</span>
              <b>{rtc.stats.bitrate != null ? `${rtc.stats.bitrate} kbps` : '—'}</b>
            </div>
            <div>
              <span>丢包</span>
              <b>
                {diagnosticPacketLoss(rtc.stats) != null
                  ? `${diagnosticPacketLoss(rtc.stats)}%`
                  : '—'}
              </b>
            </div>
          </div>
        )}
        {coveInput && remoteControl.secureDesktop && (
          <div className="remote-secure-desktop-pill" role="status">
            正在显示 Windows UAC 安全桌面 · 请亲手选择「是」或「否」
          </div>
        )}
        {remoteControl.sharerActive && (
          <div className="remote-control-banner">
            <b>
              <MousePointer2 size={14} />
              {remoteControl.controllerName ?? '成员'}{' '}
              {remoteControl.uacActive
                ? '正在控制你的屏幕（已授权本次 UAC 提示操作）'
                : '正在控制你的屏幕'}
            </b>
            <button onClick={onStopRemote}>停止控制</button>
          </div>
        )}
      </div>
      <ShareStatusBarV2
        self={displayedSelf}
        annotations={annotations}
        sharer={sharer}
        volume={currentVolume}
        onVolume={setCurrentVolume}
        muted={currentVolume === 0}
        onMute={toggleVolumeMute}
        onRemote={onRequestRemote}
        remoteState={remoteControl.state}
        remotePhone={remoteControl.phone}
        beingControlled={remoteControl.sharerActive}
        remoteCooldownSeconds={remoteControl.cooldownSeconds ?? 0}
        onStopRemote={onStopRemote}
        onFull={toggleNativeFullscreen}
        onEnd={end}
        fullscreenMode={nativeFullscreen ? 'full' : screenMaximized ? 'app' : null}
        onAppFull={toggleFullscreen}
        pictureInPicture={remote ? {
          ...pictureInPicture,
          disabled: !pictureInPicture.supported || pictureInPicture.pending ||
            remoteControl.state === 'active' || remoteControl.state === 'pending' || annotations.localActive,
          disabledReason: remoteControl.state === 'active' || remoteControl.state === 'pending'
            ? '请先停止远控或取消申请' : annotations.localActive ? '请先退出批注' :
              !pictureInPicture.supported ? '当前环境暂不支持置顶小窗' : undefined,
        } : undefined}
        hasAudio={displayedSelf ? rtc.screenShareHasAudio : rtc.screenReceiveHasAudio}
      />
    </div>
  );
}
