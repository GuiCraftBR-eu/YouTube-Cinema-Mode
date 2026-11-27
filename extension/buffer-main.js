(() => {
  'use strict';
  const CHANNEL = 'yt-cinema-buffer-v1';
  const sources = new Map();
  const buffers = new WeakMap();
  const createUrl = URL.createObjectURL;
  const revokeUrl = URL.revokeObjectURL;
  URL.createObjectURL = function (object) {
    const url = createUrl.apply(this, arguments);
    if (object instanceof MediaSource) sources.set(url, object);
    return url;
  };
  URL.revokeObjectURL = function (url) {
    sources.delete(url);
    return revokeUrl.apply(this, arguments);
  };
  const addBuffer = MediaSource.prototype.addSourceBuffer;
  MediaSource.prototype.addSourceBuffer = function (mime) {
    const buffer = addBuffer.apply(this, arguments);
    buffers.set(buffer, { mime, init: null, digest: null, digestLength: 0 });
    return buffer;
  };
  const nativeAppend = SourceBuffer.prototype.appendBuffer;
  SourceBuffer.prototype.appendBuffer = function (data) {
    const record = buffers.get(this);
    if (record) {
      try {
        const bytes = ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : new Uint8Array(data);
        const isInit = (bytes.length >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) ||
          (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3);
        if (isInit) {
          record.init = bytes.slice(0, Math.min(bytes.length, 65536));
          record.digest = null;
          record.digestLength = 0;
        }
      } catch (_) { /* The native player must still receive its media. */ }
    }
    return nativeAppend.apply(this, arguments);
  };

  function current() {
    const video = document.querySelector('video.html5-main-video');
    const player = document.querySelector('#movie_player');
    const source = video && sources.get(video.currentSrc);
    if (!video || !player || !source || source.readyState !== 'open') return null;
    const all = Array.from(source.sourceBuffers);
    const tracks = {};
    for (const kind of ['video', 'audio']) {
      const buffer = all.find(item => buffers.get(item)?.mime?.startsWith(kind + '/'));
      if (!buffer) return null;
      tracks[kind] = { buffer, record: buffers.get(buffer) };
    }
    return { video, player, source, tracks };
  }

  async function describeTrack(state, formats, kind, id) {
    const selected = formats.filter(item => String(item.itag) === String(id) && item.initRange && item.indexRange && item.lastModified);
    if (!selected.length) return null;
    const item = state.tracks[kind];
    const length = Number(selected[0].initRange.end) + 1;
    if (!Number.isSafeInteger(length) || length < 1 || length > 65536 || !item.record.init || item.record.init.length < length) return null;
    if (item.record.digestLength !== length || !item.record.digest) {
      const initial = item.record.init;
      const digest = await crypto.subtle.digest('SHA-256', initial.slice(0, length));
      if (item.record.init !== initial) return null;
      item.record.digest = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
      item.record.digestLength = length;
    }
    return {
      format: String(id), initHash: item.record.digest,
      candidates: selected.slice(0, 16).map(format => ({
        lmt: String(format.lastModified), initStart: String(format.initRange.start), initEnd: String(format.initRange.end),
        indexStart: String(format.indexRange.start), indexEnd: String(format.indexRange.end)
      })),
      ranges: Array.from({ length: item.buffer.buffered.length }, (_, index) =>
        [item.buffer.buffered.start(index), item.buffer.buffered.end(index)])
    };
  }

  let pending = false;
  let seekNumber = 0;
  document.addEventListener('seeking', event => {
    if (event.target?.matches?.('video.html5-main-video')) seekNumber++;
  }, true);
  async function report() {
    if (pending) return;
    pending = true;
    try {
      const state = current();
      const id = new URL(location.href).searchParams.get('v');
      if (!state || location.pathname !== '/watch' || !/^[A-Za-z0-9_-]{11}$/.test(id || '') ||
          state.player.classList.contains('ad-showing') || !Number.isFinite(state.video.duration)) {
        window.postMessage({ channel: CHANNEL, target: 'content', type: 'state', active: false }, location.origin);
        return;
      }
      const stats = state.player.getVideoStats?.() || {};
      const response = state.player.getPlayerResponse?.();
      if (response?.videoDetails?.videoId !== id || response?.videoDetails?.isLiveContent || !/^\d+$/.test(stats.fmt || '') || !/^\d+$/.test(stats.afmt || '')) {
        window.postMessage({ channel: CHANNEL, target: 'content', type: 'state', active: false }, location.origin);
        return;
      }
      const formats = response?.streamingData?.adaptiveFormats || [];
      const [video, audio] = await Promise.all([
        describeTrack(state, formats, 'video', stats.fmt), describeTrack(state, formats, 'audio', stats.afmt)
      ]);
      if (!video || !audio || current()?.source !== state.source) return;
      window.postMessage({ channel: CHANNEL, target: 'content', type: 'state', active: true,
        videoId: id, time: state.video.currentTime, duration: state.video.duration,
        paused: state.video.paused, seekNumber, video, audio }, location.origin);
    } catch (_) { /* Player internals can be replaced during navigation. */ }
    finally { pending = false; }
  }

  async function append(message) {
    const state = current();
    if (!state || !['video', 'audio'].includes(message.track) || !(message.bytes instanceof ArrayBuffer) ||
        message.bytes.byteLength < 1 || message.bytes.byteLength > 32 * 1024 * 1024 ||
        state.player.classList.contains('ad-showing')) throw new Error('Player is unavailable');
    const track = state.tracks[message.track];
    if (!track.record.digest || track.record.digest !== message.initHash) throw new Error('Player format changed');
    const buffer = track.buffer;
    if (buffer.updating) {
      await Promise.race([
        new Promise(resolve => buffer.addEventListener('updateend', resolve, { once: true })),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Player is busy')), 2500))
      ]);
    }
    if (current()?.source !== state.source || state.video.seeking || track.record.digest !== message.initHash) throw new Error('Player changed');
    await new Promise((resolve, reject) => {
      const done = () => { cleanup(); resolve(); };
      const failed = () => { cleanup(); reject(new Error('Media could not be buffered')); };
      const cleanup = () => { buffer.removeEventListener('updateend', done); buffer.removeEventListener('error', failed); buffer.removeEventListener('abort', failed); };
      buffer.addEventListener('updateend', done, { once: true });
      buffer.addEventListener('error', failed, { once: true });
      buffer.addEventListener('abort', failed, { once: true });
      try { nativeAppend.call(buffer, message.bytes); } catch (error) { cleanup(); reject(error); }
    });
  }

  window.addEventListener('message', event => {
    const data = event.data;
    if (event.source !== window || !data || data.channel !== CHANNEL || data.target !== 'main' || data.type !== 'append' ||
        typeof data.requestId !== 'string') return;
    append(data).then(() => window.postMessage({ channel: CHANNEL, target: 'content', type: 'append-result', requestId: data.requestId, ok: true }, location.origin),
      () => window.postMessage({ channel: CHANNEL, target: 'content', type: 'append-result', requestId: data.requestId, ok: false }, location.origin));
  });
  setInterval(report, 1000);
  document.addEventListener('yt-navigate-finish', report);
  report();
})();
