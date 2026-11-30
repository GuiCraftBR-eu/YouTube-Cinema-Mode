const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

async function fixture(replies, settings = {}) {
  let now = 10000;
  let timerId = 0;
  const timers = new Map();
  const handlers = {};
  const reports = [];
  const requests = [];
  const appendMessages = [];
  const resolutionMessages = [];
  let releaseDeferred = null;
  let holdOpen = false;
  let releaseOpen;
  let holdFetch = false;
  let releaseFetch;
  const root = { dataset: {} };
  const state = { channel: 'yt-cinema-buffer-v1', target: 'content', type: 'state', active: true,
    videoId: 'AdpSBLNN7Oo', sourceId: 1, time: 10, seekNumber: 0,
    audio: { format: '140', initHash: 'audio', bufferId: 1, ranges: [[0, 20]] },
    video: { format: '137', initHash: 'video', bufferId: 2, ranges: [[0, 90]] } };
  const plan = { bytes: 10, limit: 100, tracks: { audio: [{ id: 1, start: 20, end: 25, size: 1, cached: true }], video: [] } };
  const browser = {
    runtime: { sendMessage: async message => {
      requests.push(message);
      if (message.action === 'report') { reports.push(message); return {}; }
      if (message.action === 'open') {
        if (!holdOpen) return {};
        holdOpen = false;
        return new Promise(resolve => { releaseOpen = resolve; });
      }
      if (message.action === 'drop') return {};
      if (message.action === 'plan') return plan;
      if (message.action === 'read') return { data: 'eA==', size: 1, offset: 0, done: true };
      if (message.action === 'fetch' && holdFetch) return new Promise(resolve => { releaseFetch = resolve; });
      throw new Error('Unexpected test request');
    }},
    storage: { local: { get: async defaults => ({ ...defaults, ...settings }) },
      onChanged: { addListener(fn) { handlers.storage = fn; } } }
  };
  const window = {
    addEventListener(type, fn) { handlers[type] = fn; },
    postMessage(message) {
      if (message.type === 'quality-preference') resolutionMessages.push(message.resolution);
      if (message.type !== 'append') return;
      appendMessages.push(message);
      const result = replies.shift() || { ok: true };
      const respond = value => handlers.message({ source: window, data: { channel: 'yt-cinema-buffer-v1',
        target: 'content', type: 'append-result', requestId: message.requestId, ...value } });
      if (result.defer) releaseDeferred = respond;
      else queueMicrotask(() => respond(result));
    }
  };
  const document = { documentElement: root, addEventListener(type, fn) { handlers[type] = fn; } };
  class FakeDate extends Date { static now() { return now; } }
  const location = { origin: 'https://www.youtube.com', href: `https://www.youtube.com/watch?v=${state.videoId}` };
  const context = { window, document, browser, location,
    crypto: webcrypto, Uint8Array, atob, Date: FakeDate, URL,
    setTimeout(fn, delay) { const id = ++timerId; timers.set(id, { fn, at: now + delay }); return id; },
    clearTimeout(id) { timers.delete(id); } };
  vm.runInNewContext(fs.readFileSync('extension/buffer-content.js', 'utf8'), context);
  const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };
  const emit = async () => { handlers.message({ source: window, data: { ...state } }); await flush(); };
  const advance = async amount => {
    now += amount;
    for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); }
    await flush();
  };
  await flush();
  await emit();
  await advance(2100);
  await emit();
  return { state, plan, root, reports, requests, appendMessages, resolutionMessages, advance, emit,
    askForResolution() { handlers.message({ source: window, data: { ...state, type: 'request-quality-preference' } }); },
    changeResolution(value) { handlers.storage({ preferredResolution: { newValue: value } }); },
    async release(value) { assert(releaseDeferred); releaseDeferred(value); await flush(); },
    delayOpen() { holdOpen = true; }, async finishOpen() { assert(releaseOpen); releaseOpen({}); await flush(); },
    delayFetch() { holdFetch = true; }, async finishFetch() { assert(releaseFetch); releaseFetch({ bytes: 10 }); await flush(); },
    async toggle(value) { handlers.storage({ bufferEnabled: { newValue: value } }); await flush(); },
    async navigate(href) {
      handlers['yt-navigate-start']();
      location.href = href;
      handlers['yt-navigate-finish']();
      await flush();
    } };
}

async function main() {
  {
    const f = await fixture([], { bufferEnabled: false, preferredResolution: 1440 });
    assert.deepEqual(f.resolutionMessages, [1440]);
    f.askForResolution();
    f.changeResolution(2160);
    assert.deepEqual(f.resolutionMessages, [1440, 1440, 2160], 'The player must receive the preference regardless of listener order or disk buffering');
    assert(!f.requests.some(request => request.action === 'open'));
  }
  {
    const f = await fixture([{ ok: false, reason: 'busy' }, { ok: false, reason: 'busy' },
      { ok: false, reason: 'busy' }, { ok: false, reason: 'busy' }, { ok: true }]);
    for (let i = 0; i < 4; i++) await f.advance(1100);
    assert.equal(f.appendMessages.length, 5, 'Temporary player activity should be retried');
    assert.equal(f.requests.filter(r => r.action === 'open').length, 1, 'Retries must keep the cache session');
    assert(!f.reports.some(r => r.status === 'Cache unavailable'));
    assert.equal(f.root.dataset.ytCinemaBufferAppends, '1');
  }
  {
    const f = await fixture([{ ok: false, reason: 'quota' }, { ok: true }]);
    assert.equal(f.root.dataset.ytCinemaBufferStatus, 'Waiting for player buffer space');
    await f.advance(5000);
    assert.equal(f.appendMessages.length, 1, 'A full buffer should have time to recover');
    await f.advance(5100);
    await f.emit(); // The player reports its current state once per second.
    assert.equal(f.appendMessages.length, 2);
    assert.equal(f.root.dataset.ytCinemaBufferAppends, '1');
  }
  {
    const f = await fixture([{ ok: false, reason: 'decode' }, { ok: true }]);
    assert.equal(f.root.dataset.ytCinemaBufferStatus, 'Waiting for YouTube to load this part');
    for (let i = 0; i < 3; i++) await f.advance(6000);
    assert.equal(f.appendMessages.length, 1, 'A rejected piece must not be repeatedly injected');
    assert.equal(f.root.dataset.ytCinemaBufferStatus, 'Waiting for YouTube to load this part');
    f.state.seekNumber++;
    await f.emit();
    f.state.sourceId++;
    f.state.audio.bufferId++;
    await f.emit();
    assert.equal(f.appendMessages.length, 1, 'A seek or player rebuild must not repeat a decode failure');
  }
  {
    const f = await fixture([{ ok: true, skipped: true }]);
    assert.equal(f.root.dataset.ytCinemaBufferAppends, undefined, 'Already-buffered data was not appended');
  }
  {
    const f = await fixture([{ ok: true }]);
    const opens = f.requests.filter(r => r.action === 'open').length;
    const bytes = f.root.dataset.ytCinemaBufferBytes;
    f.state.active = false;
    await f.emit();
    assert.equal(f.requests.filter(r => r.action === 'drop').length, 0, 'A player restart must retain the native cache');
    assert.equal(f.root.dataset.ytCinemaBufferBytes, bytes);
    f.state.active = true;
    f.state.sourceId++;
    await f.emit();
    await f.advance(2100);
    await f.emit();
    assert.equal(f.requests.filter(r => r.action === 'open').length, opens, 'Matching media should reuse the session after a player restart');
  }
  {
    const f = await fixture([{ ok: true }]);
    await f.navigate(`https://www.youtube.com/watch?v=${f.state.videoId}&t=15`);
    assert.equal(f.requests.filter(request => request.action === 'drop').length, 0, 'Same-video navigation must keep cached media');
    await f.navigate('https://www.youtube.com/watch?v=wC-8eQFHOxk');
    assert.equal(f.requests.filter(request => request.action === 'drop').length, 1, 'Leaving a video must clear its cache');
    assert.equal(f.root.dataset.ytCinemaBufferStatus, 'Waiting for the YouTube player');
    await f.emit();
    assert.equal(f.requests.filter(request => request.action === 'open').length, 1, 'Ignore a late state from the old video');
    f.state.videoId = 'wC-8eQFHOxk';
    f.state.active = false;
    f.state.cacheStatus = 'ad';
    await f.emit();
    assert.equal(f.root.dataset.ytCinemaBufferStatus, 'Waiting for the ad to finish');
    f.state.cacheStatus = 'tracks';
    await f.emit();
    assert.equal(f.root.dataset.ytCinemaBufferStatus, 'Waiting for compatible media tracks');
    assert.equal(f.reports.at(-1).videoId, f.state.videoId);
    f.state.active = true;
    await f.emit();
    await f.advance(2100);
    await f.emit();
    assert.equal(f.requests.filter(request => request.action === 'open').at(-1).videoId, f.state.videoId);
  }
  {
    const f = await fixture([{ ok: true }]);
    f.delayOpen();
    f.state.video = { ...f.state.video, format: '136' };
    await f.emit();
    await f.advance(2100);
    await f.emit();
    f.state.video = { ...f.state.video, format: '137' };
    await f.emit();
    await f.finishOpen();
    await f.advance(2100);
    await f.emit();
    assert.deepEqual(f.requests.filter(request => request.action === 'open').map(request => request.video.format),
      ['137', '136', '137'], 'A late format switch must reopen the actual player track before reading its cache');
  }
  {
    const f = await fixture([{ ok: true }]);
    f.plan.tracks.audio[0].cached = false;
    f.delayFetch();
    await f.advance(300);
    assert(f.requests.some(request => request.action === 'fetch'));
    await f.toggle(false);
    await f.finishFetch();
    assert.equal(f.root.dataset.ytCinemaBufferStatus, 'Disabled', 'A late download must not overwrite the off state');
    assert.equal(f.root.dataset.ytCinemaBufferBytes, '0');
    assert.equal(f.requests.filter(request => request.action === 'drop').length, 1);
  }
  {
    const f = await fixture([{ defer: true }, { ok: true }]);
    f.state.sourceId++;
    f.state.audio.bufferId++;
    f.state.seekNumber++;
    await f.emit();
    await f.release({ ok: false, reason: 'decode' });
    await f.advance(300);
    assert.equal(f.appendMessages.length, 2, 'A stale error must not suppress media in the new player');
    assert.equal(f.root.dataset.ytCinemaBufferAppends, '1');
  }
  console.log('Cache retries, quota recovery, rejected-piece fallback, and seeking checks passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
