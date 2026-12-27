import { useRef } from 'react';
import { findNodeHandle, Modal, NativeModules, type ModalProps } from 'react-native';

/** A dialog has its own touch dispatch, separate from the activity. */
export function SharingModal({ onShow, ...props }: ModalProps) {
  const modal = useRef<Modal>(null);
  return (
    <Modal {...props} ref={modal} onShow={event => {
      NativeModules.CoveScreenViewer?.attachSharingDialog?.(
        findNodeHandle(modal.current) ?? event?.nativeEvent?.target ?? 0,
      );
      onShow?.(event);
    }} />
  );
}
