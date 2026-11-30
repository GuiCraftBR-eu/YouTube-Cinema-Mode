(() => {
  'use strict';
  const CHANNEL = 'yt-cinema-buffer-v1';
  const sources = new Map();
  const sourceIds = new WeakMap();
  const buffers = new WeakMap();
  const appending = new WeakSet();
  let nextSourceId = 0;
  let nextBufferId = 0;
  const createUrl = URL.createObjectURL;
  const revokeUrl = URL.revokeObjectURL;
  URL.createObjectURL = function (object) {
    const url = createUrl.apply(this, arguments);
    if (object instanceof MediaSource) {
      if (!sourceIds.has(object)) sourceIds.set(object, ++nextSourceId);
      sources.set(url, object);
    }
    return url;
  };
  URL.revokeObjectURL = function (url) {
    const source = sources.get(url);
    if (source) {
      const forget = () => sources.delete(url);
      // A player can revoke a URL while the MediaSource is still attached.
      source.addEventListener('sourceclose', forget, { once: true });
      if (source.readyState === 'closed') setTimeout(() => {
        if (source.readyState === 'closed') forget();
      }, 2000);
    }
    return revokeUrl.apply(this, arguments);
  };
  const addBuffer = MediaSource.prototype.addSourceBuffer;
  MediaSource.prototype.addSourceBuffer = function (mime) {
    const buffer = addBuffer.apply(this, arguments);
    buffers.set(buffer, { mime, init: null, digest: null, initRevision: 0, digests: new Map(), id: ++nextBufferId,
      boundary: new YTCinemaMediaBoundary(mime), lastNativeAt: 0 });
    return buffer;
  };
  const nativeAppend = SourceBuffer.prototype.appendBuffer;
  SourceBuffer.prototype.appendBuffer = function (data) {
    const result = nativeAppend.apply(this, arguments);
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
          record.initRevision++;
          record.digests.clear();
          record.boundary.reset();
        } else if (record.init && record.init.length < 65536) {
          const prefix = new Uint8Array(Math.min(65536, record.init.length + bytes.length));
          prefix.set(record.init);
          prefix.set(bytes.subarray(0, prefix.length - record.init.length), record.init.length);
          record.init = prefix;
        }
        record.boundary.push(bytes);
        record.lastNativeAt = Date.now();
      } catch (_) { record.boundary.valid = false; }
    }
    return result;
  };
  const nativeAbort = SourceBuffer.prototype.abort;
  if (nativeAbort) SourceBuffer.prototype.abort = function () {
    const result = nativeAbort.apply(this, arguments);
    const record = buffers.get(this);
    if (record) { record.boundary.reset(); record.lastNativeAt = Date.now(); }
    return result;
  };

  function watchPlayer() {
    return document.querySelector('ytd-watch-flexy:not([hidden]) #movie_player') || document.querySelector('#movie_player');
  }

  function current(player = watchPlayer()) {
    const video = player?.querySelector('video.html5-main-video');
    const source = video?.srcObject instanceof MediaSource ? video.srcObject : sources.get(video?.currentSrc);
    if (!video || !player || !source || source.readyState !== 'open') return null;
    if (!sourceIds.has(source)) sourceIds.set(source, ++nextSourceId);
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
    const initial = item.record.init;
    const initRevision = item.record.initRevision;
    if (!initial) return null;
    const candidates = [];
    for (const format of selected.slice(0, 16)) {
      const length = Number(format.initRange.end) + 1;
      if (Number(format.initRange.start) !== 0 || !Number.isSafeInteger(length) || length < 1 || length > initial.length) continue;
      let digest = item.record.digests.get(length);
      if (!digest) {
        const bytes = await crypto.subtle.digest('SHA-256', initial.slice(0, length));
        if (item.record.initRevision !== initRevision) return null;
        digest = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
        item.record.digests.set(length, digest);
      }
      candidates.push({ lmt: String(format.lastModified), initStart: String(format.initRange.start),
        initEnd: String(format.initRange.end), indexStart: String(format.indexRange.start),
        indexEnd: String(format.indexRange.end), initHash: digest });
    }
    if (!candidates.length) return null;
    const length = Math.max(...candidates.map(candidate => Number(candidate.initEnd) + 1));
    item.record.digest = item.record.digests.get(length);
    return {
      format: String(id), initHash: item.record.digest, bufferId: item.record.id, initRevision,
      candidates,
      canAppend: item.record.boundary.complete && !item.buffer.updating && Date.now() - item.record.lastNativeAt >= 1500,
      ranges: Array.from({ length: item.buffer.buffered.length }, (_, index) =>
        [item.buffer.buffered.start(index), item.buffer.buffered.end(index)])
    };
  }

  let pending = false;
  let seekNumber = 0;
  const qualityStorageKey = 'yt-cinema-manual-quality';
  const qualityLevels = { 144: 'tiny', 240: 'small', 360: 'medium', 480: 'large', 720: 'hd720',
    1080: 'hd1080', 1440: 'hd1440', 2160: 'hd2160', 2880: 'hd2880', 4320: 'highres' };
  const levelHeights = Object.fromEntries(Object.entries(qualityLevels).map(([height, level]) => [level, Number(height)]));
  levelHeights.hd4320 = 4320;
  let defaultResolution = 0;
  let defaultTarget = null;
  let manualQuality = null;
  let lastQualityRestore = -Infinity;
  let qualityMismatchSince = null;
  let lastAudioSelection;

  function watchVideoId() {
    const url = new URL(location.href);
    const id = url.searchParams.get('v');
    return url.pathname === '/watch' && /^[A-Za-z0-9_-]{11}$/.test(id || '') ? id : null;
  }

  function heightFromLabel(label) {
    return Number(/^\s*(\d{3,4})p/i.exec(label || '')?.[1]) || null;
  }

  try {
    const saved = JSON.parse(sessionStorage.getItem(qualityStorageKey));
    if (saved?.videoId === watchVideoId() && typeof saved.height === 'number' &&
        (saved.height === 0 || Object.hasOwn(qualityLevels, saved.height))) {
      manualQuality = saved;
    }
  } catch (_) { /* Keep the selection in memory if tab storage is unavailable. */ }

  function rememberQuality(event) {
    const item = event.target?.closest?.('#movie_player .ytp-quality-menu .ytp-menuitem');
    const videoId = watchVideoId();
    if (!item || !videoId) return;
    const label = item.querySelector('.ytp-menuitem-label')?.textContent || item.textContent;
    const height = heightFromLabel(label);
    // Auto overrides the extension default for this video too.
    manualQuality = { videoId, height: qualityLevels[height] ? height : 0 };
    defaultTarget = null;
    lastQualityRestore = Date.now();
    qualityMismatchSince = null;
    try {
      sessionStorage.setItem(qualityStorageKey, JSON.stringify(manualQuality));
    } catch (_) { /* Tab storage can be blocked. */ }
  }

  document.addEventListener('click', rememberQuality, true);
  document.addEventListener('keydown', event => {
    if (!event.repeat && (event.key === 'Enter' || event.key === ' ')) rememberQuality(event);
  }, true);

  function syncPlaybackQuality(player, videoId, formats, videoFormat) {
    if (typeof player.setPlaybackQualityRange !== 'function') return true;
    const override = manualQuality?.videoId === videoId ? manualQuality : null;
    const resolution = override?.height ?? defaultResolution;
    if (!resolution) {
      const release = defaultTarget?.player === player && defaultTarget.videoId === videoId;
      defaultTarget = null;
      qualityMismatchSince = null;
      if (release) {
        player.setPlaybackQualityRange('auto', 'auto');
        player.setPlaybackQuality?.('auto');
      }
      return !release;
    }
    const levels = player.getAvailableQualityLevels?.() || [];
    const choices = levels.map(level => {
      const format = formats.find(item => item.quality === level && item.qualityLabel);
      return { level, height: heightFromLabel(format?.qualityLabel) || Number(levelHeights[level]) };
    }).filter(choice => choice.height > 0).sort((a, b) => b.height - a.height);
    const target = override
      ? choices.find(choice => choice.height === resolution)
      : choices.find(choice => choice.height <= resolution) || choices.at(-1);
    if (!target) {
      qualityMismatchSince = null;
      return true;
    }
    const { level, height } = target;
    const newDefault = !override && (defaultTarget?.player !== player || defaultTarget.videoId !== videoId ||
      defaultTarget.level !== level || defaultTarget.height !== height);
    const currentQuality = player.getPlaybackQuality?.();
    const format = formats.find(item => String(item.itag) === String(videoFormat));
    const streamHeight = heightFromLabel(format?.qualityLabel);
    const settingMismatch = currentQuality && currentQuality !== 'unknown' && currentQuality !== level;
    const streamMismatch = streamHeight && streamHeight !== height;
    if (!newDefault && !settingMismatch && !streamMismatch) {
      qualityMismatchSince = null;
      return true;
    }
    const now = Date.now();
    qualityMismatchSince ??= now;
    // Apply the default once as soon as it is available. Let later transitions settle.
    if (newDefault || (now - qualityMismatchSince >= 1500 && now - lastQualityRestore >= 5000)) {
      lastQualityRestore = now;
      if (newDefault) defaultTarget = { player, videoId, level, height };
      player.setPlaybackQualityRange(level, level);
      player.setPlaybackQuality?.(level);
    }
    // Keep the current disk session while the player switches tracks.
    return false;
  }

  function isOriginalAudio(track) {
    if (track?.isOriginal === true) return true;
    try {
      const encoded = String(track?.id || '').split(';')[1];
      if (!encoded) return false;
      // YouTube's track ID can explicitly mark the audio content as original.
      return atob(encoded.replace(/-/g, '+').replace(/_/g, '/')).includes('acont\x12\x08original');
    } catch (_) { return false; }
  }

  function selectOriginalAudio(player, videoId) {
    if (typeof player.getAvailableAudioTracks !== 'function' || typeof player.setAudioTrack !== 'function') return true;
    if (isOriginalAudio(player.getAudioTrack?.())) return true;
    const tracks = player.getAvailableAudioTracks() || [];
    const original = tracks.find(isOriginalAudio);
    if (!original) return true;
    const now = Date.now();
    if (lastAudioSelection?.player !== player || lastAudioSelection.videoId !== videoId || now - lastAudioSelection.time >= 3000) {
      lastAudioSelection = { player, videoId, time: now };
      player.setAudioTrack(original);
    }
    return false;
  }
  document.addEventListener('seeking', event => {
    if (event.target?.matches?.('video.html5-main-video')) seekNumber++;
  }, true);

  function suspendCache(videoId, cacheStatus = 'loading') {
    window.postMessage({ channel: CHANNEL, target: 'content', type: 'state', active: false, videoId, cacheStatus }, location.origin);
  }

  async function report() {
    if (pending) return;
    pending = true;
    const id = watchVideoId();
    try {
      const player = id && watchPlayer();
      if (!player) return suspendCache(id);
      if (player.classList.contains('ad-showing')) return suspendCache(id, 'ad');
      const playerResponse = player.getPlayerResponse?.();
      const playingId = player.getVideoData?.()?.video_id || playerResponse?.videoDetails?.videoId;
      if (playingId !== id) return suspendCache(id);
      const response = [playerResponse, window.ytInitialPlayerResponse].find(item => item?.videoDetails?.videoId === id);
      const formats = response?.streamingData?.adaptiveFormats || [];
      const stats = player.getVideoStats?.() || {};
      // Audio and quality are player preferences, including while buffers are being rebuilt.
      if (!selectOriginalAudio(player, id) || !syncPlaybackQuality(player, id, formats, stats.fmt)) return suspendCache(id);
      const media = player.querySelector('video.html5-main-video');
      const broadcast = response?.microformat?.playerMicroformatRenderer?.liveBroadcastDetails;
      if (response?.videoDetails?.isLive || broadcast?.isLiveNow || media?.duration === Infinity ||
          (response?.videoDetails?.isLiveContent && !broadcast?.endTimestamp && !formats.length)) return suspendCache(id, 'live');
      const waiting = media?.readyState >= 2 && media.currentTime > 2 ? 'tracks' : 'loading';
      const state = current(player);
      if (!state || !Number.isFinite(state.video.duration) ||
          !/^\d+$/.test(stats.fmt || '') || !/^\d+$/.test(stats.afmt || '')) return suspendCache(id, waiting);
      const selectionId = player.getAudioTrack?.()?.id || '';
      const [video, audio] = await Promise.all([
        describeTrack(state, formats, 'video', stats.fmt), describeTrack(state, formats, 'audio', stats.afmt)
      ]);
      const latest = current();
      if (!video || !audio) return suspendCache(id, waiting);
      if (watchVideoId() !== id || latest?.player !== player || latest.source !== state.source ||
          latest.tracks.video.record.id !== video.bufferId || latest.tracks.audio.record.id !== audio.bufferId ||
          latest.tracks.video.record.initRevision !== video.initRevision || latest.tracks.audio.record.initRevision !== audio.initRevision ||
          (state.player.getAudioTrack?.()?.id || '') !== selectionId) return;
      audio.selectionId = selectionId;
      window.postMessage({ channel: CHANNEL, target: 'content', type: 'state', active: true,
        videoId: id, sourceId: sourceIds.get(state.source), time: state.video.currentTime, duration: state.video.duration,
        paused: state.video.paused, playbackRate: state.video.playbackRate || 1, seekNumber, video, audio }, location.origin);
    } catch (_) { suspendCache(id); }
    finally { pending = false; }
  }

  function coversSegment(buffer, start, end, time) {
    if (end <= time + 0.05) return true;
    const needed = Math.max(start, time);
    const ranges = buffer.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= needed + 0.1 && ranges.end(i) >= end - 0.05) return true;
    }
    return false;
  }
  function bufferedEnd(buffer, time) {
    const ranges = buffer.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= time + 0.25 && ranges.end(i) >= time - 0.25) return ranges.end(i);
    }
    return time;
  }

  async function append(message) {
    const state = current();
    if (!state || !['video', 'audio'].includes(message.track) || !(message.bytes instanceof ArrayBuffer) ||
        message.bytes.byteLength < 1 || message.bytes.byteLength > 32 * 1024 * 1024 ||
        state.player.classList.contains('ad-showing') || state.video.error) return { ok: false, reason: 'unavailable' };
    const track = state.tracks[message.track];
    const buffer = track.buffer;
    const playingFormat = state.player.getVideoStats?.()?.[message.track === 'video' ? 'fmt' : 'afmt'];
    if (message.videoId !== watchVideoId() ||
        message.sourceId !== sourceIds.get(state.source) || message.bufferId !== track.record.id ||
        String(playingFormat) !== message.format || message.initRevision !== track.record.initRevision ||
        (message.track === 'audio' && (state.player.getAudioTrack?.()?.id || '') !== message.selectionId) ||
        state.video.seeking || message.seekNumber !== seekNumber ||
        !track.record.digest || track.record.digest !== message.initHash) return { ok: false, reason: 'changed' };
    if (!Number.isFinite(message.start) || !Number.isFinite(message.end) ||
        message.start < 0 || message.end <= message.start) return { ok: false, reason: 'invalid' };
    // Do not queue behind YouTube: it can begin another update as soon as the
    // previous one ends. Retry against a fresh player state instead.
    if (buffer.updating || appending.has(buffer)) return { ok: false, reason: 'busy' };
    if (coversSegment(buffer, message.start, message.end, state.video.currentTime)) return { ok: true, skipped: true };
    if (!track.record.boundary.complete) return { ok: false, reason: 'partial' };
    const lead = Math.max(12, Math.min(25, (state.video.playbackRate || 1) * 8));
    if (Date.now() - track.record.lastNativeAt < 1500 ||
        bufferedEnd(buffer, state.video.currentTime) - state.video.currentTime >= lead) return { ok: false, reason: 'busy' };
    if (message.start > bufferedEnd(buffer, state.video.currentTime) + 0.30 ||
        message.end > state.video.currentTime + 75.5) return { ok: false, reason: 'changed' };
    const cachedBoundary = new YTCinemaMediaBoundary(track.record.mime);
    cachedBoundary.push(new Uint8Array(message.bytes));
    if (!cachedBoundary.complete || cachedBoundary.mediaSegments === 0) return { ok: false, reason: 'invalid' };
    return new Promise(resolve => {
      let settled = false;
      let timer;
      const cleanup = () => {
        clearTimeout(timer);
        appending.delete(buffer);
        buffer.removeEventListener('updateend', done);
        buffer.removeEventListener('error', failed);
        buffer.removeEventListener('abort', aborted);
      };
      const finish = result => {
        cleanup();
        if (!settled) { settled = true; resolve(result); }
      };
      const done = () => finish({ ok: true });
      const failed = () => finish({ ok: false, reason: 'decode' });
      const aborted = () => finish({ ok: false, reason: 'changed' });
      appending.add(buffer);
      buffer.addEventListener('updateend', done, { once: true });
      buffer.addEventListener('error', failed, { once: true });
      buffer.addEventListener('abort', aborted, { once: true });
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        // If Firefox is still processing the append, retain the lock until it
        // emits updateend/error/abort; a retry must not overlap that operation.
        if (!buffer.updating) cleanup();
        resolve({ ok: false, reason: 'busy' });
      }, 5000);
      try { nativeAppend.call(buffer, message.bytes); }
      catch (error) {
        const reason = error?.name === 'QuotaExceededError' ? 'quota' :
          error?.name === 'InvalidStateError' ? 'busy' : 'failed';
        finish({ ok: false, reason });
      }
    });
  }

  window.addEventListener('message', event => {
    const data = event.data;
    if (event.source !== window || !data || data.channel !== CHANNEL || data.target !== 'main') return;
    if (data.type === 'quality-preference') {
      const value = data.resolution;
      if (typeof value === 'number' && (value === 0 || (value <= 2160 && Object.hasOwn(qualityLevels, value)))) {
        defaultResolution = value;
        report();
      }
      return;
    }
    if (data.type !== 'append' || typeof data.requestId !== 'string') return;
    append(data).catch(() => ({ ok: false, reason: 'unavailable' })).then(result =>
      window.postMessage({ channel: CHANNEL, target: 'content', type: 'append-result', requestId: data.requestId, ...result }, location.origin));
  });
  setInterval(report, 1000);
  document.addEventListener('yt-navigate-finish', report);
  document.addEventListener('yt-page-data-updated', report);
  document.addEventListener('loadedmetadata', report, true);
  window.postMessage({ channel: CHANNEL, target: 'content', type: 'request-quality-preference' }, location.origin);
  report();
})();
