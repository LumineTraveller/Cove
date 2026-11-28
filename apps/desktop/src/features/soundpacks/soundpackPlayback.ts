import { applyAudioElementOutput, DEFAULT_AUDIO_DEVICE_ID } from '../media/audio/audioDevices';

const CACHE_BYTES = 12 * 1024 * 1024;
const CACHE_FILES = 12;
const CACHE_FILE_BYTES = 4 * 1024 * 1024;
const PREFETCH_FILE_BYTES = 512 * 1024;
const STREAM_AT_BYTES = 64 * 1024;
const STREAM_MAX_BYTES = 8 * 1024 * 1024;

export interface SoundpackFile {
  id: string;
  filename: string;
}

export function createSoundpackPlayer(source: Blob | MediaSource) {
  const url = URL.createObjectURL(source);
  const audio = new Audio(url);
  audio.preload = 'auto';
  let requested: string | null = DEFAULT_AUDIO_DEVICE_ID;
  let outputTask = Promise.resolve();
  let disposed = false;
  return {
    audio,
    setOutput(device: string) {
      if (device === requested) return outputTask;
      requested = device;
      outputTask = outputTask.then(async () => {
        if (disposed || requested !== device) return;
        try { await applyAudioElementOutput(audio, device); }
        catch { if (requested === device) requested = null; }
      });
      return outputTask;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopAudio(audio);
      audio.removeAttribute('src');
      audio.load();
      URL.revokeObjectURL(url);
    },
  };
}

export type SoundpackPlayer = ReturnType<typeof createSoundpackPlayer>;
export type SoundpackPlayerLease = SoundpackPlayer & { release(): void };

function stopAudio(audio: HTMLAudioElement) {
  audio.onended = null;
  audio.onerror = null;
  audio.pause();
}

class SoundpackAsset {
  private player: SoundpackPlayer | null = null;
  private borrowed = false;

  constructor(readonly file: SoundpackFile, readonly blob: Blob, private retained: boolean) {}

  prepare(output: string) {
    if (!this.retained || this.borrowed) return;
    this.player ??= createSoundpackPlayer(this.blob);
    void this.player.setOutput(output);
  }

  changeOutput(output: string) {
    if (!this.borrowed) void this.player?.setOutput(output);
  }

  borrow(): SoundpackPlayerLease {
    if (!this.retained || this.borrowed) {
      const player = createSoundpackPlayer(this.blob);
      return { ...player, release: player.dispose };
    }
    if (this.player?.audio.error) {
      this.player.dispose();
      this.player = null;
    }
    const player = this.player ??= createSoundpackPlayer(this.blob);
    this.borrowed = true;
    let released = false;
    return { ...player, release: () => {
      if (released) return;
      released = true;
      this.borrowed = false;
      stopAudio(player.audio);
      if (this.retained && !player.audio.error) player.audio.currentTime = 0;
      else { player.dispose(); this.player = null; }
    } };
  }

  retire() {
    this.retained = false;
    if (!this.borrowed) {
      this.player?.dispose();
      this.player = null;
    }
  }
}

function canStream(response: Response) {
  const mime = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  const length = Number(response.headers.get('Content-Length'));
  return response.body && (mime === 'audio/mpeg' || mime === 'audio/mp3') &&
    length >= STREAM_AT_BYTES && length <= STREAM_MAX_BYTES &&
    typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('audio/mpeg');
}

interface SoundpackLoad {
  filename: string;
  abort: AbortController;
  users: number;
  prefetch: boolean;
  stream: Promise<Response | null>;
  ready: Promise<SoundpackAsset>;
}

export class SoundpackPlaybackCache {
  private readonly assets = new Map<string, SoundpackAsset>();
  private readonly loads = new Map<string, SoundpackLoad>();
  private newestToken: string | null = null;
  private bytes = 0;
  private output = DEFAULT_AUDIO_DEVICE_ID;
  private preloads: SoundpackFile[] = [];
  private warming = false;

  constructor(private readonly fetchFile: (id: string, init: RequestInit) => Promise<Response>) {}

  setSession(token: string | null) {
    if (token === this.newestToken) return false;
    this.clear();
    this.newestToken = token;
    return true;
  }

  changeOutput(output: string) {
    this.output = output;
    for (const asset of this.assets.values()) asset.changeOutput(output);
  }

  request(file: SoundpackFile) {
    const existing = this.cached(file);
    if (existing) return { ready: Promise.resolve(existing), stream: Promise.resolve(null), cancel() {} };
    const pending = this.pending(file);
    const load = pending ?? this.download(file, false);
    if (pending) ++load.users;
    const stream = pending ? Promise.resolve(null) : load.stream;
    let cancelled = false;
    return { ready: load.ready, stream, cancel: () => {
      if (cancelled) return;
      cancelled = true;
      if (--load.users === 0 && !load.prefetch && this.loads.get(file.id) === load) {
        this.loads.delete(file.id);
        load.abort.abort();
      }
      // An unclaimed clone must not retain the downloaded response.
      void stream.then(response => {
        if (response?.body && !response.body.locked) void response.body.cancel().catch(() => undefined);
      });
    } };
  }

  prefetch(files: readonly SoundpackFile[]) {
    this.preloads = files.slice(0, 6);
    if (this.warming) return;
    this.warming = true;
    void (async () => {
      try {
        while (this.preloads.length && this.newestToken) {
          const file = this.preloads.shift()!;
          try {
            const cached = this.cached(file);
            const asset = cached ?? await (this.pending(file) ?? this.download(file, true)).ready;
            asset.prepare(this.output);
          } catch {
            // Prefetch is optional. Normal playback can retry independently.
          }
        }
      } finally { this.warming = false; }
    })();
  }

  invalidate(id: string) {
    this.preloads = this.preloads.filter(file => file.id !== id);
    const pending = this.loads.get(id);
    this.loads.delete(id);
    pending?.abort.abort();
    this.evict(id);
  }

  clear() {
    this.newestToken = null;
    this.preloads = [];
    for (const load of this.loads.values()) load.abort.abort();
    this.loads.clear();
    for (const asset of this.assets.values()) asset.retire();
    this.assets.clear();
    this.bytes = 0;
  }

  private cached(file: SoundpackFile) {
    const asset = this.assets.get(file.id);
    if (!asset) return null;
    if (asset.file.filename !== file.filename) { this.evict(file.id); return null; }
    this.assets.delete(file.id);
    this.assets.set(file.id, asset);
    return asset;
  }

  private pending(file: SoundpackFile) {
    const load = this.loads.get(file.id);
    if (!load || load.filename === file.filename) return load;
    this.invalidate(file.id);
    return undefined;
  }

  private evict(id: string) {
    const asset = this.assets.get(id);
    if (!asset) return;
    this.assets.delete(id);
    this.bytes -= asset.blob.size;
    asset.retire();
  }

  private download(file: SoundpackFile, prefetch: boolean) {
    const abort = new AbortController();
    const response = Promise.resolve().then(async () => {
      const result = await this.fetchFile(file.id, { signal: abort.signal, priority: prefetch ? 'low' : 'high' });
      if (!result.ok) throw new Error('HTTP ' + result.status);
      if (prefetch && load.users === 0) {
        const length = Number(result.headers.get('Content-Length'));
        if (!length || length > PREFETCH_FILE_BYTES) {
          abort.abort();
          throw new Error('Soundpack exceeds the prefetch budget');
        }
      }
      return result;
    });
    const stream = prefetch ? Promise.resolve(null) : response.then(
      result => !abort.signal.aborted && load.users > 0 && canStream(result) ? result.clone() : null,
    ).catch(() => null);
    const ready = Promise.all([response, stream]).then(async ([result]) => {
      const blob = await result.blob();
      abort.signal.throwIfAborted();
      if (this.loads.get(file.id) !== load) throw new DOMException('Soundpack changed', 'AbortError');
      const retained = result.status === 200 && blob.size > 0 && blob.size <= CACHE_FILE_BYTES;
      const asset = new SoundpackAsset(file, blob, retained);
      if (retained) {
        while (this.bytes + blob.size > CACHE_BYTES || this.assets.size >= CACHE_FILES) {
          this.evict(this.assets.keys().next().value!);
        }
        this.assets.set(file.id, asset);
        this.bytes += blob.size;
      }
      return asset;
    }).finally(() => {
      if (this.loads.get(file.id) === load) this.loads.delete(file.id);
    });
    // The progressive player can be active before the full file is awaited.
    void ready.catch(() => undefined);
    const load: SoundpackLoad = { filename: file.filename, abort, users: prefetch ? 0 : 1, prefetch, stream, ready };
    this.loads.set(file.id, load);
    return load;
  }
}
