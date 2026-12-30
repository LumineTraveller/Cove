import { useEffect, useRef, useState } from 'react';
import {
  Alert, AppState, DeviceEventEmitter, Linking, Platform, StyleSheet,
  UIManager, findNodeHandle, requireNativeComponent, type ViewProps,
} from 'react-native';
import { phoneControlAvailable } from './usePhoneControl';
import type { RemotePoint } from './remoteInput';

interface SurfaceProps extends ViewProps {
  channel: string;
  videoAspect: number;
  nativeTouch: boolean;
  hardware: boolean;
  lease: number;
}

export interface ControllerBinding {
  sessionId: string;
  nativeTouch: boolean;
  hardware: boolean;
  cursor: { current: RemotePoint };
  fromSurface: (sessionId: string, input: unknown, repeat?: boolean, armMotion?: (id: number) => void) => boolean;
  onLocalExit: () => void;
}

const Surface = Platform.OS === 'android' && UIManager.hasViewManagerConfig?.('CoveControllerSurface')
  ? requireNativeComponent<SurfaceProps>('CoveControllerSurface') : null;
export const hasControllerSurface = !!Surface;
let sequence = 0;

// Only one of the embedded and fullscreen viewers owns this channel. Queued
// events from a destroyed modal cannot reach its successor.
export function AndroidControllerSurface({ target, aspect }: {
  target: ControllerBinding;
  aspect: number;
}) {
  const [channel] = useState(() => String(++sequence));
  const view = useRef<React.ComponentRef<NonNullable<typeof Surface>>>(null);
  const [lease, renew] = useState(1);
  const current = useRef(target);
  current.current = target;
  useEffect(() => {
    const listener = DeviceEventEmitter.addListener('CoveControllerInput', packet => {
      if (packet?.channel !== channel) return;
      const owner = current.current;
      if (packet.type === 'localExit') { owner.onLocalExit(); return; }
      const offer = packet.motionIndex;
      const arm = Number.isInteger(offer) && owner.nativeTouch ? (id: number) => {
        if (!view.current || current.current.sessionId !== owner.sessionId) return;
        try {
          const tag = findNodeHandle(view.current);
          if (tag != null)
            UIManager.dispatchViewManagerCommand(tag, 'armTouchMotion', [channel, offer, id, owner.sessionId]);
        } catch {
          // The surface may have detached during a fullscreen transition.
        }
      } : undefined;
      if (!owner.fromSurface(owner.sessionId, packet, packet.repeat === true, arm)) return;
      const point = packet.type === 'touch' ? packet.contacts?.[0] : packet;
      if (typeof point?.x === 'number' && typeof point.y === 'number')
        owner.cursor.current = { x: point.x, y: point.y };
    });
    const timer = setInterval(() => renew(tick => tick + 1), 1000);
    return () => {
      clearInterval(timer);
      listener.remove();
      const owner = current.current;
      owner.fromSurface(owner.sessionId, null);
    };
  }, [channel]);
  return Surface ? (
    <Surface ref={view} style={StyleSheet.absoluteFill} channel={channel} videoAspect={aspect}
      nativeTouch={target.nativeTouch} hardware={target.hardware} lease={lease} />
  ) : null;
}

export function useControllerHardware(visible: boolean, controlling: boolean) {
  const [available, setAvailable] = useState(false);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (!visible || !Surface) return;
    let mounted = true;
    let revision = 0;
    const check = () => {
      const at = ++revision;
      void phoneControlAvailable().then(enabled => {
        if (mounted && revision === at) setAvailable(enabled);
      });
    };
    const service = DeviceEventEmitter.addListener('CoveRemoteServiceAvailability', enabled => {
      ++revision;
      setAvailable(enabled === true);
    });
    check();
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') check();
    });
    return () => { mounted = false; subscription.remove(); service.remove(); };
  }, [visible, controlling]);
  const toggle = () => {
    if (available) { setPaused(value => !value); return; }
    const instruction = '在无障碍设置中开启「Cove 远程协助」。若开关已打开，请关闭后重新开启。远控画面获得焦点后，外接键鼠会优先控制电脑。按 F11 暂停转发。';
    Alert.alert('外接键鼠', controlling ? instruction + ' 打开设置会结束本次远控。' : instruction, [
      { text: '取消', style: 'cancel' },
      { text: '前往设置', onPress: () => {
        setPaused(false);
        void Linking.sendIntent('android.settings.ACCESSIBILITY_SETTINGS').catch(() =>
          Alert.alert('请打开系统设置', '进入无障碍设置，开启「Cove 远程协助」。'));
      } },
    ]);
  };
  return {
    enabled: available && !paused,
    label: !available ? '设置外接键鼠' : paused ? '启用外接键鼠' : '暂停外接键鼠',
    toggle,
    setPaused,
  };
}
