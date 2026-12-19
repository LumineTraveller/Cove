/**
 * mediasoup SFU 核心
 *
 * 媒体流路径：
 *   客户端 A ──WebRTC──▶ 本服务器 (SFU) ──WebRTC──▶ 客户端 B
 *
 * 不需要 STUN/TURN，客户端只需要能连到本服务器即可。
 *
 * 环境变量（在 server/.env 里设置）：
 *   MEDIASOUP_IP   = 服务器对外的公网 IP（本地开发填 127.0.0.1，
 *                    SakuraFrp 远程访问填 frp 的公网 IP）
 *   MEDIASOUP_PORT = WebRTC 媒体端口（默认 40000，需在 frp 里额外转发这个端口）
 */

/**
 * mediasoup SFU 核心
 *
 * 媒体流路径：
 *   客户端 A ──WebRTC──▶ 本服务器 (SFU) ──WebRTC──▶ 客户端 B
 *
 * 不需要 STUN/TURN，客户端只需要能连到本服务器即可。
 *
 * 环境变量（在 server/.env 里设置）：
 *   MEDIASOUP_IP   = 服务器对外的公网 IP（本地开发填 127.0.0.1，
 *                    SakuraFrp 远程访问填 frp 的公网 IP）
 *   MEDIASOUP_PORT = WebRTC 媒体端口（默认 40000，需在 frp 里额外转发这个端口）
 */
/**
 * mediasoup SFU 核心
 *
 * 媒体流路径：
 *   客户端 A ──WebRTC──▶ 本服务器 (SFU) ──WebRTC──▶ 客户端 B
 *
 * 不需要 STUN/TURN，客户端只需要能连到本服务器即可。
 *
 * 环境变量（在 server/.env 里设置）：
 *   MEDIASOUP_IP   = 服务器对外的公网 IP（本地开发填 127.0.0.1，
 *                    SakuraFrp 远程访问填 frp 的公网 IP）
 *   MEDIASOUP_PORT = WebRTC 媒体端口（默认 40000，需在 frp 里额外转发这个端口）
 */
/**
 * mediasoup SFU 核心
 *
 * 媒体流路径：
 *   客户端 A ──WebRTC──▶ 本服务器 (SFU) ──WebRTC──▶ 客户端 B
 *
 * 不需要 STUN/TURN，客户端只需要能连到本服务器即可。
 *
 * 环境变量（在 server/.env 里设置）：
 *   MEDIASOUP_IP   = 服务器对外的公网 IP（本地开发填 127.0.0.1，
 *                    SakuraFrp 远程访问填 frp 的公网 IP）
 *   MEDIASOUP_PORT = WebRTC 媒体端口（默认 40000，需在 frp 里额外转发这个端口）
 */
/**
 * mediasoup SFU 核心
 *
 * 媒体流路径：
 *   客户端 A ──WebRTC──▶ 本服务器 (SFU) ──WebRTC──▶ 客户端 B
 *
 * 不需要 STUN/TURN，客户端只需要能连到本服务器即可。
 *
 * 环境变量（在 server/.env 里设置）：
 *   MEDIASOUP_IP   = 服务器对外的公网 IP（本地开发填 127.0.0.1，
 *                    SakuraFrp 远程访问填 frp 的公网 IP）
 *   MEDIASOUP_PORT = WebRTC 媒体端口（默认 40000，需在 frp 里额外转发这个端口）
 */
/**
 * mediasoup SFU 核心
 *
 * 媒体流路径：
 *   客户端 A ──WebRTC──▶ 本服务器 (SFU) ──WebRTC──▶ 客户端 B
 *
 * 不需要 STUN/TURN，客户端只需要能连到本服务器即可。
 *
 * 环境变量（在 server/.env 里设置）：
 *   MEDIASOUP_IP   = 服务器对外的公网 IP（本地开发填 127.0.0.1，
 *                    SakuraFrp 远程访问填 frp 的公网 IP）
 *   MEDIASOUP_PORT = WebRTC 媒体端口（默认 40000，需在 frp 里额外转发这个端口）
 */
/**
 * mediasoup SFU 核心
 *
 * 媒体流路径：
 *   客户端 A ──WebRTC──▶ 本服务器 (SFU) ──WebRTC──▶ 客户端 B
 *
 * 不需要 STUN/TURN，客户端只需要能连到本服务器即可。
 *
 * 环境变量（在 server/.env 里设置）：
 *   MEDIASOUP_IP   = 服务器对外的公网 IP（本地开发填 127.0.0.1，
 *                    SakuraFrp 远程访问填 frp 的公网 IP）
 *   MEDIASOUP_PORT = WebRTC 媒体端口（默认 40000，需在 frp 里额外转发这个端口）
 */
/**
 * mediasoup SFU 核心
 *
 * 媒体流路径：
 *   客户端 A ──WebRTC──▶ 本服务器 (SFU) ──WebRTC──▶ 客户端 B
 *
 * 不需要 STUN/TURN，客户端只需要能连到本服务器即可。
 *
 * 环境变量（在 server/.env 里设置）：
 *   MEDIASOUP_IP   = 服务器对外的公网 IP（本地开发填 127.0.0.1，
 *                    SakuraFrp 远程访问填 frp 的公网 IP）
 *   MEDIASOUP_PORT = WebRTC 媒体端口（默认 40000，需在 frp 里额外转发这个端口）
 */

import { readListenAddress } from '../../listenAddress';
import type { types as T } from 'mediasoup';
import { MOBILE_SCREEN_SOURCE } from './mobileScreenVariant';
import { openScreenWorker } from './screenWorker';

export const MS_IP = process.env.MEDIASOUP_IP ?? '127.0.0.1';
export const MS_LISTEN_IP = readListenAddress(process.env.MEDIASOUP_LISTEN_IP, 'MEDIASOUP_LISTEN_IP');
// mediasoup 监听端口。注意：mediasoup 的"对外公布端口"恒等于此监听端口
// （本版本 TransportListenInfo 无 announcedPort），所以 frp 隧道的公网端口
// 必须与此端口设为同一数字。
export const MS_PORT = parseInt(process.env.MEDIASOUP_PORT ?? '40000');

// ── 全局 mediasoup 实例 ────────────────────────────────────────────────────────
export let router: T.Router;
export let webRtcServer: T.WebRtcServer;
let worker: T.Worker | undefined;

// RtpCodecCapability 在 mediasoup v3 里 preferredPayloadType 是可选的，
// 但 TS 类型声明为 required——用 as 绕过类型检查即可，运行时无影响。
const CODECS = [
  { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 },
  {
    // 新版 Chromium 支持时优先使用 AV1。mediasoup 只负责转发 RTP，不做转码；
    // 不支持 AV1 的客户端不会把该 codec 放进协商后的发送能力，客户端会回退 VP9。
    kind: 'video',
    mimeType: 'video/AV1',
    clockRate: 90000,
    parameters: {},
  },
  {
    // AV1 不可用时使用 VP9；同画质下仍比 VP8 更省码率。
    kind: 'video',
    mimeType: 'video/VP9',
    clockRate: 90000,
    parameters: { 'profile-id': 0 },
  },
  {
    kind: 'video',
    mimeType: 'video/VP8',
    clockRate: 90000,
    // VP8 回退也按 10 Mbps 启动（此 SDP 参数单位为 kbps），不设置码率上限。
    parameters: { 'x-google-start-bitrate': 10_000 },
  },
  {
    kind: 'video',
    mimeType: 'video/H264',
    clockRate: 90000,
    parameters: {
      'packetization-mode': 1,
      'profile-level-id': '42e01f',
      'level-asymmetry-allowed': 1,
    },
  },
] as T.RtpCodecCapability[];

/** Audio and bursts of fragmented video share one UDP socket. A single
 * high-rate key frame can exceed a 64 KiB receive queue while the worker
 * is scheduled out. This capacity is per listener, not per participant. */
export async function openMediaListener(
  owner: Pick<T.Worker, 'createWebRtcServer'>,
  linuxQueueMiB = process.platform === 'linux' ? process.env.COVE_LINUX_UDP_QUEUE_MIB : undefined,
) {
  // Linux accounts twice the SO_RCVBUF request in ss (rb). The host must
  // allow at least half the requested queue in net.core.rmem_max. Keep the
  // existing 1 MiB request on other platforms and unsized installations.
  const queueMiB = linuxQueueMiB === '8' ? 8 : linuxQueueMiB === '4' ? 4 : 2;
  const listen = (recvBufferSize?: number) => owner.createWebRtcServer({
    listenInfos: [
      { protocol: 'udp', ip: MS_LISTEN_IP, announcedIp: MS_IP, port: MS_PORT, recvBufferSize },
      { protocol: 'tcp', ip: MS_LISTEN_IP, announcedIp: MS_IP, port: MS_PORT },
    ],
  });
  try {
    return await listen(queueMiB * 512 * 1024);
  } catch (error) {
    // Older or constrained hosts may deny SO_RCVBUF. A normal bind error
    // must still reach the existing startup and cleanup path immediately.
    if (!(error instanceof Error) || !/uv_recv_buffer_size|SO_RCVBUF/i.test(error.message)) throw error;
    console.warn('[mediasoup] 无法调整 UDP 接收缓冲，使用系统默认值。');
    return listen();
  }
}

export async function initMediasoup() {
  if (worker && !worker.closed) return;
  worker = await openScreenWorker({
    logLevel: 'warn',
    rtcMinPort: MS_PORT + 1,
    rtcMaxPort: MS_PORT + 200,
  });
  if (process.env.COVE_NETWORK_PROFILE) {
    console.log(`[network-lab] active=${process.env.COVE_NETWORK_PROFILE} pacing=${process.env.COVE_MEDIA_PACING ?? 'off'} pid=${worker.pid} binary=${process.env.MEDIASOUP_WORKER_BIN ?? 'upstream'}`);
  }
  worker.on('died', () => {
    console.error('[mediasoup] worker 崩溃，退出进程');
    process.exit(1);
  });

  // 单端口监听，TCP+UDP 复用——frp 只需要转发这一个端口。
  // 公布端口 = 监听端口（本版本无 announcedPort），故 frp 公网端口须与之相同。
  try {
    webRtcServer = await openMediaListener(worker);

    router = await worker.createRouter({ mediaCodecs: CODECS });
    console.log(`[mediasoup] 就绪  port=${MS_PORT}  announcedIp=${MS_IP}`);
  } catch (error) {
    closeMediasoup();
    throw error;
  }
}

/** Only the server runtime owns shutdown of native media resources. */
export function closeMediasoup(): void {
  for (const id of peers.keys()) removePeer(id);
  worker?.close();
  worker = undefined;
}

// ── 每个 socket 连接的状态 ─────────────────────────────────────────────────────
export interface PeerInfo {
  roomId: string | null;
  sendTransport: T.WebRtcTransport | null;
  screenSendTransport: T.WebRtcTransport | null;
  primaryScreenTransport: T.WebRtcTransport | null;
  screenRecvTransport: T.WebRtcTransport | null;
  recvTransport: T.WebRtcTransport | null;
  producers: Map<string, T.Producer>; // producerId → Producer
  consumers: Map<string, T.Consumer>; // consumerId → Consumer
}

export const peers = new Map<string, PeerInfo>();

export function createPeer(socketId: string): PeerInfo {
  const p: PeerInfo = {
    roomId: null,
    sendTransport: null,
    screenSendTransport: null,
    primaryScreenTransport: null,
    screenRecvTransport: null,
    recvTransport: null,
    producers: new Map(),
    consumers: new Map(),
  };
  peers.set(socketId, p);
  return p;
}

export function removePeer(socketId: string) {
  const p = peers.get(socketId);
  if (!p) return;
  p.sendTransport?.close();
  p.screenSendTransport?.close();
  p.primaryScreenTransport?.close();
  p.screenRecvTransport?.close();
  p.recvTransport?.close();
  peers.delete(socketId);
}

/** 返回同房间内其他人的所有活跃 producer */
export function getRoomProducers(roomId: string, excludeId: string) {
  const list: { producerId: string; peerId: string; kind: string; appData: T.AppData }[] = [];
  for (const [id, peer] of peers) {
    if (id === excludeId || peer.roomId !== roomId) continue;
    for (const [producerId, producer] of peer.producers) {
      if (!producer.closed && producer.appData.type !== MOBILE_SCREEN_SOURCE)
        list.push({ producerId, peerId: id, kind: producer.kind, appData: producer.appData });
    }
  }
  return list;
}
