import { NativeModules, Platform } from 'react-native';
import type { ScreenDecodeLimit } from '@cove/contracts';

export interface ScreenRenderCounters {
  framesPresented: number;
  sampledAtMs: number;
  longestPresentGapMs: number;
}

export const screenPlaybackNative = Platform.OS === 'android'
  ? NativeModules.CoveScreen as {
      getScreenDecoderLimits?: () => Promise<ScreenDecodeLimit[]>;
      observeScreenFrames?: (trackId: string, enable: boolean) => Promise<void>;
      readScreenFrames?: (trackId: string) => Promise<ScreenRenderCounters | null>;
      refreshControlledScreen?: (trackId: string, stalledOnly: boolean) => Promise<boolean>;
      setScreenPlayoutDelay?: (connectionId: number, video: string | null, audio: string | null, targetMs: number) => Promise<boolean>;
    } | undefined
  : undefined;

let decoderLimits: Promise<ScreenDecodeLimit[]> | undefined;
export function getScreenDecoderLimits() {
  if (!screenPlaybackNative?.getScreenDecoderLimits) return undefined;
  return decoderLimits ??= screenPlaybackNative.getScreenDecoderLimits().catch(() => []);
}
