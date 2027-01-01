/** An already playing video can retain the pre-switch picture indefinitely.
 * Require a new presentation from the visible sink, including after a layer
 * change. Readiness events and elapsed time cannot open the input gate. */
export function observeRestoredDesktop(video: HTMLVideoElement, stream: MediaStream, onPresented: () => void) {
  const start = performance.now();
  let disposed = false;
  let frame: number | undefined;
  const visible = () => !document.hidden && video.isConnected && video.srcObject === stream &&
    !video.paused && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0 &&
    stream.getVideoTracks().some(track => track.readyState === 'live' && !track.muted);
  const count = () => {
    const quality = video.getVideoPlaybackQuality();
    return quality.totalVideoFrames - quality.droppedVideoFrames;
  };
  let baseline = 0;
  const onProgress = () => {
    if (disposed || count() <= baseline || !visible()) return;
    dispose();
    onPresented();
  };
  function dispose() {
    disposed = true;
    if (frame !== undefined) video.cancelVideoFrameCallback(frame);
    video.removeEventListener('timeupdate', onProgress);
  }
  if (typeof video.requestVideoFrameCallback === 'function') {
    const check: VideoFrameRequestCallback = (_, metadata) => {
      if (disposed) return;
      frame = undefined;
      if (visible() && metadata.presentationTime >= start &&
          (metadata.receiveTime == null || metadata.receiveTime >= start)) {
        dispose();
        onPresented();
      } else frame = video.requestVideoFrameCallback(check);
    };
    frame = video.requestVideoFrameCallback(check);
  } else {
    baseline = count();
    video.addEventListener('timeupdate', onProgress);
  }
  return dispose;
}

/** Watch the first decoded/presented frame, never a timer or metadata alone. */
export function observeScreenVideoFrame(video: HTMLVideoElement, onReady: () => void) {
  let disposed = false;
  let ready = false;
  let frameId: number | null = null;
  const hasFrameCallback = typeof video.requestVideoFrameCallback === 'function';
  const finish = () => {
    if (disposed || ready) return;
    ready = true;
    onReady();
  };
  const checkDecodedFrame = () => {
    // Older engines have no presentation callback. HAVE_CURRENT_DATA and real
    // dimensions are the minimum proof that a frame can be painted.
    if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) finish();
  };
  if (hasFrameCallback) {
    frameId = video.requestVideoFrameCallback(() => {
      frameId = null;
      finish();
    });
  } else {
    video.addEventListener('loadeddata', checkDecodedFrame);
    video.addEventListener('playing', checkDecodedFrame);
    checkDecodedFrame();
  }
  return () => {
    disposed = true;
    if (frameId !== null) video.cancelVideoFrameCallback(frameId);
    video.removeEventListener('loadeddata', checkDecodedFrame);
    video.removeEventListener('playing', checkDecodedFrame);
  };
}
