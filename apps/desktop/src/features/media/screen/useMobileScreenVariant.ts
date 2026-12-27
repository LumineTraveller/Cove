import { useCallback, useEffect, useRef } from 'react';
import type { Device } from 'mediasoup-client';
import { udpMediaOptions } from '@cove/client-core';
import type { Socket } from 'socket.io-client';
import {
  MOBILE_SCREEN_MAX_FPS,
  MOBILE_SCREEN_MAX_LONG_SIDE,
  MOBILE_SCREEN_MAX_SHORT_SIDE,
} from '@cove/contracts';
import { emitAsync, type Producer, type Transport } from '../desktopMediaSupport';
import { screenPlayoutOffer } from '../transport/screenPlayout';

type VariantCodec = 'h264' | 'vp8';
type Variant = { producer: Producer; source: MediaStreamTrack };
type VariantSession = {
  parent: Producer;
  transport?: Promise<Transport>;
  variants: Map<VariantCodec, Promise<Variant | undefined>>;
  refresh: () => void;
  close: () => void;
};

export function useMobileScreenVariant(
  socket: Socket,
  deviceRef: React.RefObject<Device | null>,
  screenProducer: React.RefObject<Producer | null>,
  localScreen: React.RefObject<MediaStream | null>,
) {
  const session = useRef<VariantSession | undefined>(undefined);
  useEffect(() => {
    const request = async (
      { producerId, codec }: { producerId: string; codec: VariantCodec },
      ack: (response: { producerId?: string }) => void,
    ) => {
      const sharing = screenProducer.current;
      const device = deviceRef.current;
      if (!sharing || sharing.id !== producerId || sharing.closed || !device ||
          (codec !== 'h264' && codec !== 'vp8')) return ack({});
      const parent = sharing;

      const currentCodec = (device.sendRtpCapabilities?.codecs ?? device.rtpCapabilities.codecs)
        ?.find(entry => entry.mimeType.toLowerCase() === `video/${codec}`);
      if (!currentCodec) return ack({});
      let active = session.current;
      if (!active || active.parent !== parent) {
        active?.close();
        const variantSession: VariantSession = {
          parent, variants: new Map(),
          refresh: () => {
            for (const pending of variantSession.variants.values()) {
              void pending.then(async entry => {
                const source = localScreen.current?.getVideoTracks()[0];
                if (!entry || !source || entry.source === source || entry.producer.closed || !valid()) return;
                const track = source.clone();
                try {
                  await entry.producer.replaceTrack({ track });
                  entry.source = source;
                  await setVariantScale(entry.producer, source, parent);
                } catch {
                  track.stop();
                  closeVariant(entry.producer);
                }
              });
            }
          },
          close: () => {
            if (session.current === variantSession) session.current = undefined;
            parent.observer.off('close', variantSession.close);
            void variantSession.transport?.then(transport => {
              transport.close();
              if (socket.connected) socket.emit('ms:close-screen-transport', { transportId: transport.id });
            }, () => {});
          },
        };
        active = variantSession;
        parent.observer.once('close', active.close);
        session.current = active;
        function valid() {
          return session.current === variantSession && socket.connected &&
            screenProducer.current === parent && !parent.closed;
        }
      }
      const selected = active;
      const valid = () => session.current === selected && socket.connected &&
        screenProducer.current === parent && !parent.closed;
      let pending = selected.variants.get(codec);
      if (!pending) {
        pending = (async () => {
          const params: Promise<Transport> = selected.transport ??= createTransport(socket, device, valid).then(transport => {
            transport.observer.once('close', () => {
              if (selected.transport === params) selected.transport = undefined;
            });
            return transport;
          });
          const transport = await params.catch(error => {
            if (selected.transport === params) selected.transport = undefined;
            throw error;
          });
          const source = localScreen.current?.getVideoTracks()[0];
          if (!valid() || !source || source.readyState !== 'live') return;
          const track = source.clone();
          track.contentHint = 'motion';
          try {
            const producer = await transport.produce({
              track,
              streamId: `screen-${socket.id}`,
              codec: currentCodec,
              appData: { type: 'screen-mobile', parentProducerId: parent.id },
              encodings: [{
                maxBitrate: 1_800_000,
                maxFramerate: Math.min(MOBILE_SCREEN_MAX_FPS, Number(parent.appData.maxFps) || MOBILE_SCREEN_MAX_FPS),
                scaleResolutionDownBy: variantScale(source, parent),
              }],
              codecOptions: { videoGoogleStartBitrate: 1000, videoGoogleMaxBitrate: 1800 },
            });
            if (!valid() || producer.closed) {
              closeVariant(producer);
              return;
            }
            producer.observer.once('close', () => {
              if (selected.variants.get(codec) === pending) selected.variants.delete(codec);
            });
            selected.refresh();
            return { producer, source };
          } catch (error) {
            track.stop();
            throw error;
          }
        })().catch(error => {
          console.warn('[screen share] mobile stream unavailable', error);
          return undefined;
        });
        selected.variants.set(codec, pending);
      }
      const entry = await pending;
      if (!entry && selected.variants.get(codec) === pending) selected.variants.delete(codec);
      ack(valid() && entry && !entry.producer.closed ? { producerId: entry.producer.id } : {});
    };

    function closeVariant(producer: Producer) {
      if (producer.closed) return;
      producer.close();
      if (socket.connected) socket.emit('ms:close-producer', { producerId: producer.id });
    }
    const retire = ({ producerId }: { producerId: string }) => {
      for (const pending of session.current?.variants.values() ?? []) {
        void pending.then(entry => {
          if (entry?.producer.id === producerId) entry.producer.close();
        });
      }
    };
    const close = () => session.current?.close();
    socket.on('screen:mobile-track', request);
    socket.on('screen:mobile-track-close', retire);
    socket.on('disconnect', close);
    return () => {
      socket.off('screen:mobile-track', request);
      socket.off('screen:mobile-track-close', retire);
      socket.off('disconnect', close);
      close();
    };
  }, [socket, deviceRef, screenProducer, localScreen]);

  return useCallback(() => session.current?.refresh(), []);
}

async function createTransport(socket: Socket, device: Device, current: () => boolean) {
  const params = await emitAsync<Record<string, unknown>>(socket, 'ms:create-transport', {
    direction: 'send', purpose: 'screen',
  });
  const close = () => {
    if (socket.connected && params.id) socket.emit('ms:close-screen-transport', { transportId: params.id });
  };
  try {
    if (!current()) throw new Error('Screen share ended');
    const transport = device.createSendTransport(udpMediaOptions(params) as never);
    let retryWindow: ReturnType<typeof setTimeout> | undefined;
    const release = () => {
      transport.close();
      close();
    };
    transport.observer.once('close', () => clearTimeout(retryWindow));
    transport.on('connectionstatechange', state => {
      clearTimeout(retryWindow);
      if (state === 'failed') release();
      if (state === 'disconnected') retryWindow = setTimeout(release, 3000);
    });
    transport.on('connect', ({ dtlsParameters }, resolve, reject) => {
      void emitAsync(socket, 'ms:connect-transport', { transportId: transport.id, dtlsParameters })
        .then(resolve, reject);
    });
    transport.on('produce', ({ kind, rtpParameters, appData }, resolve, reject) => {
      void emitAsync<{ producerId: string }>(socket, 'ms:produce', {
        transportId: transport.id, kind, ...screenPlayoutOffer(rtpParameters, appData),
      }).then(({ producerId }) => resolve({ id: producerId }), reject);
    });
    return transport;
  } catch (error) {
    close();
    throw error;
  }
}

function variantScale(track: MediaStreamTrack, parent: Producer) {
  const { width, height } = track.getSettings();
  const w = width || Number(parent.appData.outputWidth) || MOBILE_SCREEN_MAX_LONG_SIDE;
  const h = height || Number(parent.appData.outputHeight) || MOBILE_SCREEN_MAX_SHORT_SIDE;
  return Math.max(1, Math.min(w, h) / MOBILE_SCREEN_MAX_SHORT_SIDE, Math.max(w, h) / MOBILE_SCREEN_MAX_LONG_SIDE);
}

async function setVariantScale(producer: Producer, track: MediaStreamTrack, parent: Producer) {
  const sender = producer.rtpSender;
  if (!sender) return;
  const parameters = sender.getParameters();
  if (parameters.encodings.length !== 1) return;
  parameters.encodings[0].scaleResolutionDownBy = variantScale(track, parent);
  await sender.setParameters(parameters);
}
