import {
  MonitorPlay,
  PhoneDisconnect,
  SquaresFour,
} from '@phosphor-icons/react';
import { VolumeControl } from '../components/VolumeControl';
import {
  ShareOperationsMenu,
  type SharePictureInPictureAction,
} from '../annotation/ShareOperationsMenu';
import type { useScreenAnnotations } from '../annotation/useScreenAnnotations';

export function ShareStatusBarV2({
  self,
  sharer,
  volume,
  onVolume,
  muted,
  onMute,
  onRemote,
  remoteState,
  remotePhone,
  beingControlled,
  remoteCooldownSeconds,
  onStopRemote,
  onFull,
  onEnd,
  fullscreenMode,
  onAppFull,
  hasAudio,
  annotations,
  pictureInPicture,
}: {
  self: boolean;
  sharer: string;
  volume: number;
  onVolume: (value: number) => void;
  muted: boolean;
  onMute: () => void;
  onRemote: () => void;
  remoteState: 'available' | 'pending' | 'active' | 'unsupported';
  remotePhone?: boolean;
  beingControlled?: boolean;
  remoteCooldownSeconds: number;
  onStopRemote: () => void;
  onFull: () => void;
  onEnd: () => void;
  fullscreenMode: string | null;
  onAppFull: () => void;
  hasAudio: boolean;
  annotations: ReturnType<typeof useScreenAnnotations>;
  pictureInPicture?: SharePictureInPictureAction;
}) {
  const appFullscreen = fullscreenMode === 'app';
  const floating = pictureInPicture?.active || pictureInPicture?.pending;
  return (
    <div className="share-status-bar">
      <div className="share-status-left">
        <b title={remotePhone && remoteState === 'active' ? '左键点击或滑动，右键返回，中键回到主屏幕' : undefined}>
          {self ? '你的共享' : remotePhone && remoteState === 'active' ? `正在控制 ${sharer} 的手机` : `${sharer}的共享`}
        </b>
        {hasAudio && (
          <VolumeControl
            value={volume}
            onChange={onVolume}
            label={self ? '共享发送音量' : '共享观看音量'}
            muted={muted}
            onMute={onMute}
          />
        )}
      </div>
      <div className="share-status-actions">
        <ShareOperationsMenu self={self} annotations={annotations} remoteState={remoteState}
          remotePhone={remotePhone}
          beingControlled={beingControlled}
          cooldownSeconds={remoteCooldownSeconds} onRemote={onRemote} onStopRemote={onStopRemote}
          pictureInPicture={pictureInPicture} />
        <div className="fullscreen-stack">
          <button disabled={floating} onClick={appFullscreen ? onAppFull : onFull}
            title={appFullscreen ? '退出全屏（F11）' : undefined}>
            <SquaresFour size={17} />
            {appFullscreen ? '退出全屏' : '全屏'}
          </button>
          {!appFullscreen && (
            <button className="application-fullscreen" disabled={floating} onClick={onAppFull}>
              <MonitorPlay size={17} />
              应用全屏
            </button>
          )}
        </div>
        <button className="end-share" onClick={onEnd}>
          <PhoneDisconnect size={17} />
          {self ? '结束共享' : '结束观看'}
        </button>
      </div>
    </div>
  );
}
