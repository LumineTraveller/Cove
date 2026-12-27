// Keep a packet every 10 ms, including the first syllable after silence.
// In-band FEC is for older/native receivers; don't wait for retransmission.
export const microphoneCodecOptions = {
  opusStereo: false,
  opusPtime: 10,
  opusDtx: false,
  opusFec: true,
  opusNack: false,
} as const;

export function isOpusMicrophone(kind: string, sourceType: string | undefined, parameters: unknown): boolean {
  const codecs = (parameters as { codecs?: Array<{ mimeType?: unknown }> } | null)?.codecs;
  const codec = codecs?.[0]?.mimeType;
  return isMicrophone(kind, sourceType) && typeof codec === 'string' && codec.toLowerCase() === 'audio/opus';
}

export function isMicrophone(kind: string, sourceType?: string): boolean {
  return kind === 'audio' && sourceType === 'mic';
}
