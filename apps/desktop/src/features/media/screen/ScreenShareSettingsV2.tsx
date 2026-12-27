import { useEffect, useId, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { CaretDown, SlidersHorizontal, X } from '@phosphor-icons/react';
import { SCREEN_FPS_OPTIONS, SCREEN_PRESETS, type ScreenFps, type ScreenPreset } from './screenCapture';
import { WindowsAccessAction } from '../../remote-control/WindowsAccess';

const resolutionPresets = Object.keys(SCREEN_PRESETS) as ScreenPreset[];
const resolutionLabels = [...resolutionPresets, '原生分辨率'];
const fpsLabels = SCREEN_FPS_OPTIONS.map(value => `${value} FPS`);

function ScreenSettingSlider({ label, stops, index, disabled, onSelect }: {
  label: string;
  stops: readonly string[];
  index: number;
  disabled: boolean;
  onSelect: (index: number) => void;
}) {
  const id = useId();
  const slider = useRef<HTMLInputElement>(null);
  const rail = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; startX: number; offset: number; moved: boolean } | null>(null);
  const [dragStep, setDragStep] = useState<number | null>(null);
  const lastStep = stops.length - 1;
  const dragging = !disabled && dragStep !== null;
  const visualStep = dragging ? dragStep : index;
  const preview = Math.round(visualStep);
  const position = (step: number) => `${step / lastStep * 100}%`;
  const stepAt = (x: number) => {
    const bounds = rail.current?.getBoundingClientRect();
    if (!bounds?.width) return index;
    return Math.min(lastStep, Math.max(0, (x - bounds.left) / bounds.width * lastStep));
  };

  const startDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || !event.isPrimary || event.button !== 0 || drag.current) return;
    const bounds = thumb.current?.getBoundingClientRect();
    if (!bounds) return;
    const center = bounds.left + bounds.width / 2;
    event.preventDefault();
    slider.current?.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointerId: event.pointerId, startX: event.clientX, offset: event.clientX - center, moved: false };
    setDragStep(stepAt(center));
  };

  const moveDrag = (event: PointerEvent<HTMLDivElement>) => {
    const active = drag.current;
    if (disabled || active?.pointerId !== event.pointerId) return;
    active.moved ||= Math.abs(event.clientX - active.startX) >= 2;
    if (active.moved) setDragStep(stepAt(event.clientX - active.offset));
  };

  const endDrag = (event: PointerEvent<HTMLDivElement>, commit: boolean) => {
    const active = drag.current;
    if (active?.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragStep(null);
    if (!commit || disabled) return;
    const moved = active.moved || Math.abs(event.clientX - active.startX) >= 2;
    const step = Math.round(stepAt(event.clientX - (moved ? active.offset : 0)));
    if (step !== index) onSelect(step);
  };

  useEffect(() => {
    if (!disabled) return;
    drag.current = null;
    setDragStep(null);
  }, [disabled]);

  return (
    <section className="screen-setting-scale" style={{ '--scale-progress': position(visualStep) } as CSSProperties}>
      <div className="screen-setting-scale-heading">
        <label htmlFor={id}>{label}</label>
        <output htmlFor={id} aria-hidden="true">{stops[preview]}</output>
      </div>
      <div className="screen-setting-range" data-dragging={dragging || undefined}
        onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={event => endDrag(event, true)}
        onPointerCancel={event => endDrag(event, false)} onLostPointerCapture={event => endDrag(event, false)}>
        <div className="screen-setting-track" aria-hidden="true">
          <div className="screen-setting-rail" ref={rail}>
            <div className="screen-setting-fill" />
          </div>
          <div className="screen-setting-thumb" ref={thumb} />
        </div>
        <input
          ref={slider}
          id={id}
          className="screen-setting-slider"
          type="range"
          min={0}
          max={lastStep}
          step={1}
          value={preview}
          aria-valuetext={stops[preview]}
          disabled={disabled}
          onChange={event => onSelect(event.target.valueAsNumber)}
        />
      </div>
      <div className="screen-setting-scale-stops">
        {stops.map((stop, i) => (
          <button key={stop} type="button" tabIndex={-1} disabled={disabled}
            style={{ '--scale-stop': position(i) } as CSSProperties}
            aria-pressed={i === preview} onClick={() => onSelect(i)}>
            {stop}
          </button>
        ))}
      </div>
    </section>
  );
}

export function ScreenShareSettingsV2({
  preset,
  fps,
  audio,
  gameMode,
  nativeResolution,
  gpuEncoding,
  gpuEncodingUnavailableReason,
  smoothPlayback,
  remoteControlActive = false,
  onPreset,
  onFps,
  onAudio,
  onGameMode,
  onNativeResolution,
  onGpuEncoding,
  onSmoothPlayback,
  confirmLabel,
  busy = false,
  onConfirm,
  onCancel,
}: {
  preset: ScreenPreset;
  fps: ScreenFps;
  audio: boolean;
  gameMode: boolean;
  nativeResolution: boolean;
  gpuEncoding: boolean;
  gpuEncodingUnavailableReason?: string;
  smoothPlayback: boolean;
  remoteControlActive?: boolean;
  onPreset: (preset: ScreenPreset) => void;
  onFps: (fps: ScreenFps) => void;
  onAudio: () => void;
  onGameMode: () => void;
  onNativeResolution: (enabled: boolean) => void;
  onGpuEncoding: (enabled: boolean) => void;
  onSmoothPlayback: (enabled: boolean) => void;
  confirmLabel: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const [showAdvanced, setShowAdvanced] = useState(false);
  const advancedRef = useRef<HTMLDivElement>(null);
  const dialogTitleId = useId();
  const advancedId = useId();
  useEffect(() => {
    if (showAdvanced) advancedRef.current?.scrollIntoView({ block: 'nearest' });
  }, [showAdvanced]);
  const resolutionIndex = nativeResolution ? resolutionPresets.length : resolutionPresets.indexOf(preset);
  const selectResolution = (index: number) => {
    const next = resolutionPresets[index];
    if (next) {
      if (nativeResolution) onNativeResolution(false);
      onPreset(next);
    } else if (index === resolutionPresets.length) onNativeResolution(true);
  };
  return (
    <div
      className="modal-scrim share-dialog"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <div
        className="tool-menu screen-menu screen-settings popover-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={dialogTitleId}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header>
          <b id={dialogTitleId}>屏幕共享设置</b>
          <button className="icon-btn" onClick={onCancel} aria-label="关闭">
            <X size={16} />
          </button>
        </header>
        <div className="screen-settings-options">
          <ScreenSettingSlider label="分辨率" stops={resolutionLabels}
            index={resolutionIndex} disabled={busy} onSelect={selectResolution} />
          <ScreenSettingSlider label="目标帧率" stops={fpsLabels}
            index={SCREEN_FPS_OPTIONS.indexOf(fps)} disabled={busy} onSelect={index => {
              const next = SCREEN_FPS_OPTIONS[index];
              if (next) onFps(next);
            }} />
          <label className="settings-toggle-card">
            <span>
              <b>游戏模式</b>
              <small>持续以所选帧率为目标，遇到压力时优先保住画面清晰度</small>
            </span>
            <input type="checkbox" disabled={busy} checked={gameMode} onChange={onGameMode} />
          </label>
          <label className="settings-toggle-card computer-audio-toggle">
            <span>
              <b>共享电脑音频</b>
              <small>排除 Cove 自身声音，作为屏幕共享附带音频</small>
            </span>
            <input type="checkbox" disabled={busy} checked={audio} onChange={onAudio} />
          </label>
          <button type="button" className="screen-settings-advanced" disabled={busy}
            aria-expanded={showAdvanced} aria-controls={advancedId}
            onClick={() => setShowAdvanced(open => !open)}>
            <SlidersHorizontal size={16} />
            高级选项
            <CaretDown size={14} className="screen-settings-advanced-caret" />
          </button>
          <div id={advancedId} ref={advancedRef} className="screen-settings-advanced-fields" hidden={!showAdvanced}>
            <label className="settings-toggle-card">
              <span>
                <b id="screen-gpu-encoding-label">采用GPU编码</b>
                <small id="screen-gpu-encoding-description">
                  {gpuEncodingUnavailableReason ?? '用显卡编码整屏画面，降低 CPU 占用'}
                </small>
              </span>
              <input
                type="checkbox"
                aria-labelledby="screen-gpu-encoding-label"
                aria-describedby="screen-gpu-encoding-description"
                disabled={busy || Boolean(gpuEncodingUnavailableReason)}
                checked={gpuEncoding}
                onChange={(event) => onGpuEncoding(event.target.checked)}
              />
            </label>
            <label className="settings-toggle-card">
              <span>
                <b id="screen-smooth-playback-label">平滑观看</b>
                <small id="screen-smooth-playback-description">
                  {remoteControlActive ? '远程控制中，已切换为低延迟播放' : '增加少量播放缓冲，减轻短时卡顿'}
                </small>
              </span>
              <input
                type="checkbox"
                aria-labelledby="screen-smooth-playback-label"
                aria-describedby="screen-smooth-playback-description"
                disabled={busy || remoteControlActive}
                checked={smoothPlayback && !remoteControlActive}
                onChange={(event) => onSmoothPlayback(event.target.checked)}
              />
            </label>
            <WindowsAccessAction variant="settings" controlled={remoteControlActive} disabled={busy} />
          </div>
        </div>
        <button className="primary-wide yellow" disabled={busy} aria-busy={busy} onClick={onConfirm}>
          {busy ? '正在开始共享…' : confirmLabel}
        </button>
      </div>
    </div>
  );
}
