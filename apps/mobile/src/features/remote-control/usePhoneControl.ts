import { useCallback, useRef, useState } from 'react';
import { DeviceEventEmitter, NativeModules, Platform } from 'react-native';
import type { Socket } from 'socket.io-client';
import {
  MobileRemoteReceiver,
  type PhoneControlState,
  type PhoneInput,
  type ReceiverScope,
} from './mobileRemoteReceiver';

const bridge = (): PhoneInput | undefined =>
  Platform.OS === 'android' ? NativeModules.CoveRemoteReceiver : undefined;

export const supportsPhoneControl = () => !!bridge();
export const phoneControlAvailable = async () =>
  (await bridge()?.available().catch(() => false)) === true;

export function usePhoneControl(socket: Socket, roomId?: string) {
  const [phoneControl, update] = useState<PhoneControlState>({ phase: 'off' });
  const current = useRef<MobileRemoteReceiver | null>(null);
  const [scope, setScope] = useState<ReceiverScope | null>(null);

  const stopPhoneControl = useCallback(() => {
    current.current?.stop();
    current.current = null;
    update({ phase: 'off' });
  }, []);
  const clearPhoneControl = useCallback(() => {
    stopPhoneControl();
    setScope(null);
  }, [stopPhoneControl]);
  const enable = useCallback((target: ReceiverScope) => {
    const native = bridge();
    if (!native || !socket.connected) return;
    current.current?.stop();
    const instance = new MobileRemoteReceiver({
      scope: target, socket, native, update,
      textInput: Platform.OS === 'android' && Number(Platform.Version) >= 33,
      subscribe(handler) {
        const subscription = DeviceEventEmitter.addListener('CoveRemoteReceiverState', handler);
        return () => subscription.remove();
      },
    });
    current.current = instance;
    void instance.start();
  }, [socket]);
  const offerPhoneControl = useCallback((projectionId: string, producerId: string) => {
    if (!roomId) return;
    const target = { roomId, producerId, projectionId };
    setScope(target);
    enable(target);
  }, [roomId, enable]);

  return {
    phoneControl: scope ? phoneControl : null,
    stopPhoneControl,
    clearPhoneControl,
    offerPhoneControl,
    allowPhoneControl: () => { if (scope) enable(scope); },
  };
}
