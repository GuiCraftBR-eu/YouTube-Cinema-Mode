(() => {
  'use strict';
  const CHANNEL = 'yt-cinema-buffer-v1';
  const SCOPE = 'yt-cinema-buffer';
  let enabled = true;
  let state = null;
  let sessionKey = null;
  let observedKey = null;
  let observedAt = 0;
  let busy = false;
  let retryAt = 0;
  let generation = 0;
  let lastSeekNumber = null;
  const injected = new Set();
  const appendFailures = new Map();
  const acknowledgements = new Map();

  const request = (action, fields = {}) => browser.runtime.sendMessage({ scope: SCOPE, action, ...fields });
  function key(value) {
    return value?.active ? [value.videoId, value.video?.format, value.video?.initHash, value.audio?.format, value.audio?.initHash].join(':') : null;
  }
  function report(status, details = {}) {
    if (document.documentElement) {
      document.documentElement.dataset.ytCinemaBufferStatus = status;
      document.documentElement.dataset.ytCinemaBufferBytes = String(Number(details.bytes) || 0);
      document.documentElement.dataset.ytCinemaBufferReason = String(details.reason || '').slice(0, 140);
    }
    request('report', { status, ...details }).catch(() => {});
  }
  async function drop() {
    generation++;
    sessionKey = null;
    injected.clear();
    appendFailures.clear();
    try { await request('drop'); } catch (_) { /* The helper cleans abandoned sessions on startup. */ }
  }
  function bufferedEnd(ranges, time) {
    if (!Array.isArray(ranges)) return time;
    for (const range of ranges) {
      if (Array.isArray(range) && range[0] <= time + 0.25 && range[1] >= time - 0.25) return range[1];
    }
    return time;
  }
  async function loadSegment(track, segment, currentGeneration) {
    const bytes = new Uint8Array(segment.size);
    let offset = 0;
    while (offset < bytes.length) {
      if (generation !== currentGeneration || !state) throw new Error('Video changed');
      const part = await request('read', { seconds: state.time, track, id: segment.id, offset });
      const binary = atob(part.data);
      if (!binary.length || part.offset !== offset || part.size !== bytes.length) throw new Error('Incomplete cached segment');
      for (let i = 0; i < binary.length; i++) bytes[offset + i] = binary.charCodeAt(i);
      offset += binary.length;
    }
    return bytes.buffer;
  }
  function append(track, data, initHash) {
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { acknowledgements.delete(requestId); reject(new Error('Player did not accept cached media')); }, 6000);
      acknowledgements.set(requestId, { resolve, reject, timer });
      window.postMessage({ channel: CHANNEL, target: 'main', type: 'append', requestId, track, initHash, bytes: data }, location.origin, [data]);
    });
  }

  async function run() {
    if (busy || !enabled || !state?.active || Date.now() < retryAt) return;
    const currentKey = key(state);
    if (!currentKey || currentKey !== observedKey || Date.now() - observedAt < 2000) return;
    busy = true;
    try {
      if (sessionKey !== currentKey) {
        await drop();
        const opening = state;
        const version = generation;
        report('Preparing cache');
        await request('open', { videoId: opening.videoId, seconds: opening.time, video: opening.video, audio: opening.audio });
        if (generation !== version || key(state) !== currentKey || !enabled) { await drop(); return; }
        sessionKey = currentKey;
      }
      const version = generation;
      const plan = await request('plan', { seconds: state.time });
      if (version !== generation || key(state) !== sessionKey) return;
      report('Buffering', { bytes: plan.bytes, limit: plan.limit });

      // Keep a small window in Firefox's media buffers; the larger window stays on disk.
      for (const track of ['audio', 'video']) {
        const end = bufferedEnd(state[track].ranges, state.time);
        if (end >= state.time + 60) continue;
        const next = (plan.tracks[track] || []).find(segment => segment.cached &&
          !injected.has(`${track}:${segment.id}`) && segment.start <= end + 0.30 && segment.end > end + 0.05 &&
          segment.end <= state.time + 75);
        if (!next) continue;
        const data = await loadSegment(track, next, version);
        if (version !== generation || key(state) !== sessionKey) return;
        const marker = `${track}:${next.id}`;
        try {
          await append(track, data, state[track].initHash);
          appendFailures.delete(marker);
        } catch (error) {
          const attempts = (appendFailures.get(marker) || 0) + 1;
          appendFailures.set(marker, attempts);
          if (attempts >= 3) throw error;
          report('Waiting for the YouTube player', { bytes: plan.bytes, limit: plan.limit });
          retryAt = Date.now() + 2000;
          return;
        }
        injected.add(`${track}:${next.id}`);
        if (document.documentElement) {
          const root = document.documentElement;
          root.dataset.ytCinemaBufferAppends = String((Number(root.dataset.ytCinemaBufferAppends) || 0) + 1);
        }
        return;
      }

      const missing = [];
      for (const track of ['audio', 'video']) {
        const end = bufferedEnd(state[track].ranges, state.time);
        for (const segment of plan.tracks[track] || []) {
          if (!segment.cached && segment.end > end - 0.15) missing.push({ track, ...segment });
        }
      }
      missing.sort((a, b) => a.start - b.start || a.end - b.end);
      const next = missing[0];
      if (next) {
        try {
          const result = await request('fetch', { seconds: state.time, track: next.track, id: next.id });
          report(result.full ? 'Cache limit reached' : 'Buffering', { bytes: result.bytes, limit: plan.limit });
          if (result.full) retryAt = Date.now() + 5000;
        } catch (_) {
          // Keep the already-downloaded pieces available during network failures.
          report('Waiting for connection', { bytes: plan.bytes, limit: plan.limit });
          retryAt = Date.now() + 5000;
        }
      } else {
        report('Cache is up to date', { bytes: plan.bytes, limit: plan.limit });
        retryAt = Date.now() + 1500;
      }
    } catch (error) {
      if (generation === 0 || enabled) {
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
        data.ok ? item.resolve() : item.reject(new Error('Player did not accept cached media'));
      }
    } else if (data.type === 'state') {
      state = data;
      if (state.active && lastSeekNumber !== null && state.seekNumber !== lastSeekNumber) { injected.clear(); appendFailures.clear(); }
      if (state.active) lastSeekNumber = state.seekNumber;
      const next = key(state);
      if (next !== observedKey) { observedKey = next; observedAt = Date.now(); }
      if (!next && sessionKey) { drop(); report('Waiting for a video'); }
      else run();
    }
  });
  browser.storage.local.get({ bufferEnabled: true }).then(value => { enabled = value.bufferEnabled === true; if (enabled) run(); });
  browser.storage.onChanged.addListener(changes => {
    if ('bufferEnabled' in changes) {
      enabled = changes.bufferEnabled.newValue === true;
      if (!enabled) { drop(); report('Disabled'); } else { retryAt = 0; run(); }
    }
    if ('bufferUseSignIn' in changes || 'bufferConsentRevision' in changes) {
      retryAt = 0;
      if ('bufferUseSignIn' in changes) drop();
      if (enabled) run();
    }
  });
  document.addEventListener('yt-navigate-start', () => { state = null; observedKey = null; drop(); report('Waiting for a video'); });
  window.addEventListener('pagehide', () => { drop(); });
})();
