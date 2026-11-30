(() => {
  'use strict';
  const CHANNEL = 'yt-cinema-buffer-v1';
  const SCOPE = 'yt-cinema-buffer';
  let preferredResolution;
  let enabled = false;
  let state = null;
  let sessionKey = null;
  let sessionVideoId = null;
  let observedKey = null;
  let observedAt = 0;
  let busy = false;
  let retryAt = 0;
  let generation = 0;
  let lastSeekNumber = null;
  let lastPlayerIdentity = null;
  const injected = new Map();
  const rejected = new Set();
  const acknowledgements = new Map();
  let lastUsage = { bytes: 0, limit: 0 };

  const request = (action, fields = {}) => browser.runtime.sendMessage({ scope: SCOPE, action, ...fields });
  function watchVideoId() {
    const url = new URL(location.href);
    const id = url.searchParams.get('v');
    return url.pathname === '/watch' && /^[A-Za-z0-9_-]{11}$/.test(id || '') ? id : null;
  }
  function sendResolution() {
    if (preferredResolution === undefined) return;
    window.postMessage({ channel: CHANNEL, target: 'main', type: 'quality-preference',
      resolution: preferredResolution }, location.origin);
  }
  function key(value) {
    return value?.active ? [value.videoId, value.video?.format, value.video?.initHash, value.audio?.format,
      value.audio?.initHash, value.audio?.selectionId || ''].join(':') : null;
  }
  function playerIdentity(value) {
    return value?.active ? [value.sourceId, value.video?.bufferId, value.video?.initRevision,
      value.audio?.bufferId, value.audio?.initRevision].join(':') : null;
  }
  function validRun(trackKey, version) {
    return enabled && version === generation && state?.videoId === watchVideoId() && key(state) === trackKey;
  }
  function stillCurrent(snapshot, version) {
    return validRun(sessionKey, version) && state?.seekNumber === snapshot.seekNumber &&
      playerIdentity(state) === playerIdentity(snapshot);
  }
  function report(status, details = {}) {
    details = { ...lastUsage, ...details };
    lastUsage = { bytes: Number(details.bytes) || 0, limit: Number(details.limit) || 0 };
    if (document.documentElement) {
      document.documentElement.dataset.ytCinemaBufferStatus = status;
      document.documentElement.dataset.ytCinemaBufferBytes = String(Number(details.bytes) || 0);
      document.documentElement.dataset.ytCinemaBufferReason = String(details.reason || '').slice(0, 140);
    }
    const videoId = watchVideoId();
    if (videoId) request('report', { status, videoId, ...details }).catch(() => {});
  }
  function reportPlayerWait() {
    if (!enabled || !watchVideoId() || state?.active) return;
    if (state?.cacheStatus === 'ad') report('Waiting for the ad to finish');
    else if (state?.cacheStatus === 'live') report('Live streams use YouTube\'s buffer');
    else if (state?.cacheStatus === 'tracks') report('Waiting for compatible media tracks');
    else report('Waiting for the YouTube player');
  }
  async function drop() {
    generation++;
    retryAt = 0;
    sessionKey = null;
    sessionVideoId = null;
    injected.clear();
    rejected.clear();
    lastUsage = { bytes: 0, limit: 0 };
    try { await request('drop'); } catch (_) { /* The helper cleans abandoned sessions on startup. */ }
  }
  function bufferedEnd(ranges, time) {
    if (!Array.isArray(ranges)) return time;
    for (const range of ranges) {
      if (Array.isArray(range) && range[0] <= time + 0.25 && range[1] >= time - 0.25) return range[1];
    }
    return time;
  }
  async function loadSegment(track, segment, snapshot, version) {
    const bytes = new Uint8Array(segment.size);
    let offset = 0;
    while (offset < bytes.length) {
      if (!stillCurrent(snapshot, version)) return null;
      const part = await request('read', { seconds: state.time, track, id: segment.id, offset });
      const binary = atob(part.data);
      if (!binary.length || part.offset !== offset || part.size !== bytes.length) throw new Error('Incomplete cached segment');
      for (let i = 0; i < binary.length; i++) bytes[offset + i] = binary.charCodeAt(i);
      offset += binary.length;
    }
    return bytes.buffer;
  }
  function append(track, data, snapshot, segment) {
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        acknowledgements.delete(requestId);
        reject(Object.assign(new Error('Player did not respond'), { code: 'busy' }));
      }, 8000);
      acknowledgements.set(requestId, { resolve, reject, timer });
      window.postMessage({ channel: CHANNEL, target: 'main', type: 'append', requestId, track, bytes: data,
        videoId: snapshot.videoId, sourceId: snapshot.sourceId, bufferId: snapshot[track].bufferId,
        format: snapshot[track].format, initHash: snapshot[track].initHash, initRevision: snapshot[track].initRevision,
        selectionId: snapshot[track].selectionId, seekNumber: snapshot.seekNumber,
        start: segment.start, end: segment.end }, location.origin, [data]);
    });
  }
  function canInject(track, segment) {
    const marker = `${track}:${segment.id}`;
    if (rejected.has(marker)) return false;
    const last = injected.get(marker);
    if (last === undefined) return true;
    const stillBuffered = Array.isArray(state[track].ranges) &&
      state[track].ranges.some(range => range[0] <= segment.end - 0.05 && range[1] >= segment.end - 0.05);
    if (Date.now() - last < 5000 || stillBuffered) return false;
    injected.delete(marker); // Firefox may have evicted a previously appended piece.
    return true;
  }

  async function run() {
    if (busy || !enabled || !state?.active || state.videoId !== watchVideoId() || Date.now() < retryAt) return;
    const currentKey = key(state);
    if (!currentKey || currentKey !== observedKey || Date.now() - observedAt < 2000) return;
    busy = true;
    let version = generation;
    try {
      if (sessionKey !== currentKey) {
        version = ++generation;
        injected.clear();
        rejected.clear();
        const opening = state;
        sessionKey = null;
        sessionVideoId = opening.videoId;
        report('Preparing cache');
        await request('open', { videoId: opening.videoId, seconds: opening.time, video: opening.video, audio: opening.audio });
        if (generation !== version || !enabled) return;
        // This describes what the helper opened, even if the player moved on
        // during the request. The next run will select the current tracks.
        sessionKey = currentKey;
        if (key(state) !== currentKey) return;
      }
      const plan = await request('plan', { seconds: state.time });
      if (!validRun(currentKey, version)) return;
      report('Buffering', { bytes: plan.bytes, limit: plan.limit });

      // Keep a small window in Firefox's media buffers; the larger window stays on disk.
      for (const track of ['audio', 'video']) {
        const end = bufferedEnd(state[track].ranges, state.time);
        const lead = Math.max(12, Math.min(25, (state.playbackRate || 1) * 8));
        if (end >= state.time + lead || state[track].canAppend === false) continue;
        const next = (plan.tracks[track] || []).find(segment => segment.cached &&
          segment.start <= end + 0.30 && segment.end > end + 0.05 && canInject(track, segment) &&
          segment.end <= state.time + 75);
        if (!next) continue;
        const snapshot = state;
        const data = await loadSegment(track, next, snapshot, version);
        if (!data || !stillCurrent(snapshot, version)) return;
        const marker = `${track}:${next.id}`;
        try {
          const result = await append(track, data, snapshot, next);
          if (!stillCurrent(snapshot, version)) return;
          if (result.skipped) { retryAt = Date.now() + 1000; return; }
        } catch (error) {
          if (!stillCurrent(snapshot, version)) return;
          const code = error?.code;
          if (code === 'quota') {
            report('Waiting for player buffer space', { bytes: plan.bytes, limit: plan.limit });
            retryAt = Date.now() + 10000;
          } else if (['busy', 'changed', 'unavailable', 'partial'].includes(code)) {
            report('Waiting for the YouTube player', { bytes: plan.bytes, limit: plan.limit });
            retryAt = Date.now() + (code === 'busy' ? 1000 : 2000);
          } else {
            // An asynchronous decode error can put the player in an error
            // state. Let YouTube load this piece instead of repeatedly injecting it.
            rejected.add(marker);
            report('Waiting for YouTube to load this part', { bytes: plan.bytes, limit: plan.limit });
            retryAt = Date.now() + 5000;
          }
          return;
        }
        injected.set(marker, Date.now());
        if (document.documentElement) {
          const root = document.documentElement;
          root.dataset.ytCinemaBufferAppends = String((Number(root.dataset.ytCinemaBufferAppends) || 0) + 1);
        }
        return;
      }

      const missing = [];
      let waitingForYouTube = false;
      for (const track of ['audio', 'video']) {
        const end = bufferedEnd(state[track].ranges, state.time);
        for (const segment of plan.tracks[track] || []) {
          if (segment.cached && rejected.has(`${track}:${segment.id}`) &&
              segment.start <= end + 0.30 && segment.end > end + 0.05) waitingForYouTube = true;
          if (!segment.cached && segment.end > end - 0.15) missing.push({ track, ...segment });
        }
      }
      missing.sort((a, b) => a.start - b.start || a.end - b.end);
      const next = missing[0];
      if (next) {
        try {
          const result = await request('fetch', { seconds: state.time, track: next.track, id: next.id });
          if (!validRun(currentKey, version)) return;
          report(result.full ? 'Cache limit reached' : 'Buffering', { bytes: result.bytes, limit: plan.limit });
          if (result.full) retryAt = Date.now() + 5000;
        } catch (_) {
          if (!validRun(currentKey, version)) return;
          // Keep the already-downloaded pieces available during network failures.
          report('Waiting for connection', { bytes: plan.bytes, limit: plan.limit });
          retryAt = Date.now() + 5000;
        }
      } else {
        report(waitingForYouTube ? 'Waiting for YouTube to load this part' : 'Cache is up to date',
          { bytes: plan.bytes, limit: plan.limit });
        retryAt = Date.now() + 1500;
      }
    } catch (error) {
      if (validRun(currentKey, version)) {
        report('Cache unavailable', { reason: String(error?.message || 'The helper could not buffer this video').slice(0, 140) });
        retryAt = Date.now() + 15000;
        sessionKey = null;
      }
    } finally {
      busy = false;
      if (enabled && state?.active) setTimeout(run, 250);
    }
  }

  window.addEventListener('message', event => {
    const data = event.data;
    if (event.source !== window || !data || data.channel !== CHANNEL || data.target !== 'content') return;
    if (data.type === 'append-result') {
      const item = acknowledgements.get(data.requestId);
      if (item) {
        acknowledgements.delete(data.requestId);
        clearTimeout(item.timer);
        if (data.ok) item.resolve({ skipped: data.skipped === true });
        else item.reject(Object.assign(new Error('Player could not use cached media'), {
          code: ['busy', 'quota', 'changed', 'unavailable', 'partial', 'decode', 'failed', 'invalid'].includes(data.reason) ? data.reason : 'failed'
        }));
      }
    } else if (data.type === 'request-quality-preference') {
      sendResolution();
    } else if (data.type === 'state') {
      if (data.videoId !== watchVideoId()) return;
      if (sessionVideoId && data.videoId !== sessionVideoId) drop();
      state = data;
      const identity = playerIdentity(state);
      if (state.active && ((lastSeekNumber !== null && state.seekNumber !== lastSeekNumber) ||
          (lastPlayerIdentity !== null && identity !== lastPlayerIdentity))) {
        // A seek or new SourceBuffer may need previously appended pieces again.
        // Do not retry a piece that already caused a decode failure.
        injected.clear(); retryAt = 0;
      }
      if (state.active) { lastSeekNumber = state.seekNumber; lastPlayerIdentity = identity; }
      else { lastSeekNumber = null; lastPlayerIdentity = null; injected.clear(); }
      const next = key(state);
      if (next !== observedKey) {
        if (next && observedKey) retryAt = 0;
        observedKey = next;
        observedAt = Date.now();
      }
      if (!next) reportPlayerWait();
      else run();
    }
  });
  browser.storage.local.get({ bufferEnabled: true, preferredResolution: 0 }).then(value => {
    if (preferredResolution === undefined) preferredResolution = Number(value.preferredResolution) || 0;
    sendResolution();
    enabled = value.bufferEnabled === true;
    reportPlayerWait();
    if (enabled) run();
  });
  browser.storage.onChanged.addListener(changes => {
    if ('preferredResolution' in changes) {
      preferredResolution = Number(changes.preferredResolution.newValue) || 0;
      sendResolution();
    }
    if ('bufferEnabled' in changes) {
      enabled = changes.bufferEnabled.newValue === true;
      if (!enabled) { drop(); report('Disabled'); } else { retryAt = 0; reportPlayerWait(); run(); }
    }
    if ('bufferUseSignIn' in changes || 'bufferConsentRevision' in changes) {
      retryAt = 0;
      if ('bufferUseSignIn' in changes) drop();
      if (enabled) run();
    }
  });
  document.addEventListener('yt-navigate-start', () => { state = null; observedKey = null; });
  document.addEventListener('yt-navigate-finish', () => {
    const id = watchVideoId();
    if (sessionVideoId && id !== sessionVideoId) drop();
    if (state?.videoId !== id) { state = null; observedKey = null; }
    reportPlayerWait();
    run();
  });
  window.addEventListener('pagehide', () => { drop(); });
})();
