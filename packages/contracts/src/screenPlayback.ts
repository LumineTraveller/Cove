/** An Android decoder's tested or conservatively estimated playback limit. */
export interface ScreenDecodeLimit {
  codec: 'av1' | 'vp9' | 'h264' | 'vp8';
  shortSide: number;
  longSide: number;
  fps: number;
  hardware: boolean;
}

export interface ScreenPlaybackPolicy {
  peerId: string;
  producerId: string;
  smoothPlayback: boolean;
  remoteControlActive: boolean;
}

export interface ScreenPlaybackSelection {
  mode: 'original' | 'temporal-layer' | 'mobile';
  codec: string;
  temporalLayer?: number;
}

export const MOBILE_SCREEN_MAX_SHORT_SIDE = 540;
export const MOBILE_SCREEN_MAX_LONG_SIDE = 960;
export const MOBILE_SCREEN_MAX_FPS = 30;
