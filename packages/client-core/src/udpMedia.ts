/** Older Cove servers advertise both ICE protocols, including on screen transports. */
export function udpMediaOptions<T extends object>(options: T) {
  const candidates = 'iceCandidates' in options ? options.iceCandidates : undefined;
  const iceCandidates = Array.isArray(candidates)
    ? candidates.filter(candidate => candidate?.protocol === 'udp')
    : [];
  if (!iceCandidates.length) throw new UdpMediaUnavailable();
  return { ...options, iceCandidates };
}

export class UdpMediaUnavailable extends Error {
  constructor() {
    super('服务器未提供 UDP 媒体地址，请检查服务器的媒体端口配置');
  }
}
