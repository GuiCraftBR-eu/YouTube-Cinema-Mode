const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const MediaBoundary = require('../extension/media-boundary.js');

// Run the actual player-side script against controllable MediaSource objects.
async function fixture(options = {}) {
  class FakeBuffer {
    constructor() { this.updating = false; this.listeners = new Map(); this.calls = 0; this.ranges = [[0, 20]]; }
    get buffered() { return { length: this.ranges.length, start: i => this.ranges[i][0], end: i => this.ranges[i][1] }; }
    addEventListener(type, callback) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(callback);
    }
    removeEventListener(type, callback) { this.listeners.get(type)?.delete(callback); }
    emit(type) {
      const event = { type, stopped: false, stopImmediatePropagation() { this.stopped = true; } };
      for (const fn of [...(this.listeners.get(type) || [])]) {
        fn(event);
        if (event.stopped) break;
      }
    }
    appendBuffer() {
      if (this.updating) throw new DOMException('buffer busy', 'InvalidStateError');
      if (this.failure) { const failure = this.failure; this.failure = null; throw new DOMException('simulated', failure); }
      this.calls++;
      this.updating = true;
    }
    complete(type = 'updateend') {
      this.updating = false;
      this.emit(type);
      if (type !== 'updateend') this.emit('updateend');
    }
  }
  class FakeMediaSource extends EventTarget {
    constructor() { super(); this.readyState = 'open'; this.sourceBuffers = []; }
    addSourceBuffer() { const b = new FakeBuffer(); this.sourceBuffers.push(b); return b; }
  }
  class FakeURL extends URL {}
  FakeURL.createObjectURL = () => 'blob:player';
  FakeURL.revokeObjectURL = () => {};
  const posts = [];
  const listeners = {};
  const documentListeners = {};
  const timers = new Map();
  let nextTimer = 0;
  let tick;
  let now = 10000;
  class FakeDate extends Date { static now() { return now; } }
  const window = { postMessage(message) { posts.push(message); },
    addEventListener(type, callback) { listeners[type] = callback; } };
  const video = { currentSrc: '', duration: 120, readyState: 4, currentTime: 10, paused: false, seeking: false, error: null,
    matches: selector => selector === 'video.html5-main-video' };
  const videoId = options.videoId || 'AdpSBLNN7Oo';
  const qualityFormats = { hd2160: '313', hd1440: '264', hd1080: '137', hd720: '136', large: '135' };
  const formats = [['313', '2160p'], ['264', '1440p60'], ['137', '1080p'], ['136', '720p'], ['135', '480p'], ['140']]
    .map(([itag, qualityLabel]) => ({ itag, qualityLabel, lastModified: '1', initRange: { start: 0, end: 7 },
      indexRange: { start: 8, end: 15 } }));
  const qualityWrites = [];
  const player = { classList: { contains: () => false }, getVideoStats() { return { fmt: this.videoFormat, afmt: '140' }; },
    videoId, quality: 'hd720', videoFormat: '136', qualities: options.qualities || Object.keys(qualityFormats),
    getPlaybackQuality() { return this.quality; }, getAvailableQualityLevels() { return this.qualities; },
    querySelector: selector => selector === 'video.html5-main-video' ? video : null,
    setPlaybackQualityRange(quality, maximum) {
      assert.equal(quality, maximum);
      qualityWrites.push(quality);
      this.quality = quality === 'auto' ? 'hd720' : quality;
      this.videoFormat = qualityFormats[this.quality];
    },
    getPlayerResponse() { return { videoDetails: { videoId: this.videoId, isLive: options.live,
      isLiveContent: options.live || options.replay }, streamingData: { adaptiveFormats: formats } }; } };
  const audioSelections = [];
  if (options.originalAudio) {
    const dub = { id: '140;' + Buffer.from('acont\x12\x0bdubbed-auto').toString('base64url'),
      languageCode: 'pt-BR', audioIsDefault: true };
    const original = { id: '140;' + Buffer.from('acont\x12\x08original').toString('base64url'), languageCode: 'ja-JP' };
    player.audioTrack = dub;
    player.getAvailableAudioTracks = () => [dub, original];
    player.getAudioTrack = () => player.audioTrack;
    player.setAudioTrack = track => {
      audioSelections.push({ track, attached: Boolean(video.currentSrc) });
      player.audioTrack = track;
    };
  }
  const storage = options.storage || new Map();
  const sessionStorage = { getItem: name => storage.get(name) ?? null,
    setItem: (name, value) => storage.set(name, value), removeItem: name => storage.delete(name) };
  const document = { querySelector(selector) {
    if (selector === 'ytd-watch-flexy:not([hidden]) #movie_player') return player;
    if (selector === '#movie_player') return options.hiddenPlayer ? {} : player;
    return null;
  },
    addEventListener(type, callback) { documentListeners[type] = callback; } };
  const context = { window, document, sessionStorage, location: { href: `https://www.youtube.com/watch?v=${videoId}`,
    pathname: '/watch', origin: 'https://www.youtube.com' }, URL: FakeURL, MediaSource: FakeMediaSource,
    SourceBuffer: FakeBuffer, crypto: webcrypto, ArrayBuffer, Uint8Array, DOMException, Number,
    YTCinemaMediaBoundary: MediaBoundary, Date: FakeDate, atob, queueMicrotask,
    setInterval(callback) { tick = callback; },
    setTimeout(callback, delay) { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); } };
  vm.runInNewContext(fs.readFileSync('extension/buffer-main.js', 'utf8'), context);
  function setResolution(resolution) {
    listeners.message({ source: window, data: { channel: 'yt-cinema-buffer-v1', target: 'main', type: 'quality-preference', resolution } });
  }
  if (options.preferredResolution !== undefined) setResolution(options.preferredResolution);
  const source = new FakeMediaSource();
  video.currentSrc = FakeURL.createObjectURL(source);
  const videoBuffer = source.addSourceBuffer('video/mp4');
  const audioBuffer = source.addSourceBuffer('audio/mp4');
  for (const b of [videoBuffer, audioBuffer]) {
    b.appendBuffer(Uint8Array.from([0, 0, 0, 8, 102, 116, 121, 112]));
    b.complete();
  }
  now += 2000;
  await tick();
  for (let i = 0; i < 20 && !options.live && !posts.some(p => p.type === 'state' && p.active); i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
    await tick();
  }
  const state = posts.find(p => p.type === 'state' && p.active);
  if (!options.live) assert(state, 'Player state was not reported');
  function send(id, overrides = {}) {
    listeners.message({ source: window, data: { channel: 'yt-cinema-buffer-v1', target: 'main', type: 'append',
      requestId: id, track: 'audio', initHash: state.audio.initHash,
      bytes: Uint8Array.from([0,0,0,8,109,111,111,102,0,0,0,8,109,100,97,116]).buffer,
      videoId: state.videoId, sourceId: state.sourceId, bufferId: state.audio.bufferId,
      format: state.audio.format, initRevision: state.audio.initRevision, selectionId: state.audio.selectionId,
      start: 20, end: 30, seekNumber: state.seekNumber, ...overrides } });
  }
  async function response(id) {
    for (let i = 0; i < 10; i++) {
      await new Promise(resolve => setImmediate(resolve));
      const result = posts.find(p => p.type === 'append-result' && p.requestId === id);
      if (result) return result;
    }
    assert.fail(`No append response for ${id}`);
  }
  function clickQuality(text) {
    documentListeners.click({ target: { closest: () => ({ querySelector: () => ({ textContent: text }) }) } });
  }
  return { audioBuffer, videoBuffer, video, player, source, documentListeners, state, send, response, timers,
    audioSelections, qualityWrites, posts, storage, clickQuality, setResolution,
    revokeSource() { FakeURL.revokeObjectURL(video.currentSrc); },
    async navigate(id) {
      context.location.href = `https://www.youtube.com/watch?v=${id}`;
      player.videoId = id;
      await documentListeners['yt-navigate-finish']();
    },
    advance(ms) { now += ms; }, async report() { await tick(); } };
}

async function main() {
  {
    const f = await fixture({ preferredResolution: 2160, qualities: ['large', 'hd1440', 'hd720'], hiddenPlayer: true });
    assert.deepEqual(f.qualityWrites, ['hd1440'], 'Use the highest available resolution below a 4K preference');
    assert.equal(f.state.video.format, '264', 'Read the active watch player when another player is present');
    f.player.qualities = ['hd2160', 'hd1440', 'large'];
    await f.navigate('wC-8eQFHOxk');
    assert.deepEqual(f.qualityWrites, ['hd1440', 'hd2160'], 'Recalculate the default when opening the next video');

    f.setResolution(0);
    assert.equal(f.qualityWrites.at(-1), 'auto');
    f.setResolution(144);
    assert.equal(f.qualityWrites.at(-1), 'large', 'Pick the lowest available option when all resolutions are higher');

    f.clickQuality('Auto');
    f.player.quality = 'hd1440';
    f.player.videoFormat = '264';
    f.advance(6000);
    await f.report();
    assert.equal(f.player.quality, 'hd1440', 'The native Auto choice must override the default for this video');
    const reloaded = await fixture({ videoId: 'wC-8eQFHOxk', preferredResolution: 2160, storage: f.storage });
    assert.deepEqual(reloaded.qualityWrites, [], 'The native override survives reloading the same video');
  }
  {
    const f = await fixture({ replay: true });
    f.revokeSource();
    await f.report();
    assert.equal(f.posts.at(-1).active, true, 'A livestream replay remains cacheable after YouTube revokes the attached URL');
    f.source.readyState = 'closed';
    f.source.dispatchEvent(new Event('sourceclose'));
    f.source.readyState = 'open';
    await f.report();
    assert.equal(f.posts.at(-1).cacheStatus, 'tracks', 'A closed and revoked source is no longer owned by the player');
    f.video.currentSrc = '';
    f.video.srcObject = f.source;
    await f.report();
    assert.equal(f.posts.at(-1).active, true, 'A directly attached MediaSource should be detected');
  }
  {
    const f = await fixture({ live: true, preferredResolution: 720 });
    assert.deepEqual(f.qualityWrites, ['hd720']);
    assert.equal(f.posts.at(-1).cacheStatus, 'live');
  }
  {
    const f = await fixture();
    assert.deepEqual(f.qualityWrites, [], 'Native Auto must be left alone before a manual selection');
    f.clickQuality('1440p60 HD');
    const currentSrc = f.video.currentSrc;
    f.video.currentSrc = '';
    f.player.quality = 'large';
    f.player.videoFormat = '135';
    await f.report();
    assert.equal(f.posts.at(-1).active, false, 'The fallback track must not replace the cache session');
    f.advance(6000);
    await f.report();
    assert.equal(f.player.quality, 'hd1440', 'Restore the selected quality while the player is rebuilding');
    f.video.currentSrc = currentSrc;
    await f.report();
    assert.equal(f.posts.at(-1).video.format, '264');
    f.player.videoFormat = '135';
    await f.report();
    f.advance(6000);
    await f.report();
    assert.equal(f.player.videoFormat, '264', 'Check the actual track even when the player still reports 1440p');

    const reloaded = await fixture({ storage: f.storage });
    assert.deepEqual(reloaded.qualityWrites, ['hd1440'], 'Restore the manual choice after reloading this video');
    const otherVideo = await fixture({ storage: f.storage, videoId: 'wC-8eQFHOxk' });
    assert.deepEqual(otherVideo.qualityWrites, [], 'Do not apply the previous choice to another video');
    const unavailable = await fixture({ storage: f.storage, qualities: ['hd720', 'large'] });
    assert.deepEqual(unavailable.qualityWrites, [], 'Do not force a quality YouTube does not offer');

    f.clickQuality('720p');
    await f.report();
    f.advance(6000);
    await f.report();
    assert.equal(f.player.quality, 'hd720', 'A new manual selection replaces the previous choice');
    f.clickQuality('Auto (720p)');
    f.player.quality = 'large';
    f.player.videoFormat = '135';
    f.advance(6000);
    await f.report();
    assert.equal(f.player.quality, 'large', 'Selecting Auto must release the quality preference');
    assert.equal(JSON.parse([...f.storage.values()][0]).height, 0);
  }
  {
    const f = await fixture({ originalAudio: true });
    const original = f.player.getAvailableAudioTracks()[1];
    assert.equal(f.player.getAudioTrack(), original);
    assert.deepEqual(f.audioSelections, [{ track: original, attached: false }], 'Select original audio before buffers exist');
    assert.equal(f.state.audio.selectionId, f.player.getAudioTrack().id);
    f.player.audioTrack = f.player.getAvailableAudioTracks()[0];
    const calls = f.audioBuffer.calls;
    f.send('stale-audio');
    assert.equal((await f.response('stale-audio')).reason, 'changed');
    assert.equal(f.audioBuffer.calls, calls, 'A language switch must invalidate queued audio');
  }
  {
    const f = await fixture();
    const partial = Uint8Array.from([0,0,0,8,109,111,111,102,0,0,0,12,109,100,97,116,1,2]);
    f.audioBuffer.appendBuffer(partial);
    f.audioBuffer.complete();
    f.advance(2000);
    f.send('partial');
    assert.equal((await f.response('partial')).reason, 'partial');
    f.audioBuffer.appendBuffer(Uint8Array.from([3,4]));
    f.audioBuffer.complete();
    f.advance(2000);
    f.send('complete');
    f.audioBuffer.complete();
    assert.equal((await f.response('complete')).ok, true);
  }
  {
    const f = await fixture();
    f.audioBuffer.updating = true;
    const calls = f.audioBuffer.calls;
    f.send('busy');
    const result = await f.response('busy');
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'busy');
    assert.equal(f.audioBuffer.calls, calls, 'Must not append while YouTube is updating');
    f.audioBuffer.complete();
    f.send('retry');
    f.audioBuffer.complete();
    assert.equal((await f.response('retry')).ok, true, 'A busy buffer must recover');
  }
  {
    const f = await fixture();
    f.audioBuffer.failure = 'QuotaExceededError';
    f.send('quota');
    assert.equal((await f.response('quota')).reason, 'quota');
    f.send('quota-retry');
    f.audioBuffer.complete();
    assert.equal((await f.response('quota-retry')).ok, true);
  }
  {
    const f = await fixture();
    f.audioBuffer.ranges = [[0, 35]];
    const calls = f.audioBuffer.calls;
    f.send('covered');
    const result = await f.response('covered');
    assert.equal(result.ok, true);
    assert.equal(result.skipped, true);
    assert.equal(f.audioBuffer.calls, calls, 'Must not append a piece already buffered by YouTube');
  }
  {
    const f = await fixture();
    const calls = f.audioBuffer.calls;
    f.documentListeners.seeking({ target: f.video });
    f.send('stale');
    assert.equal((await f.response('stale')).reason, 'changed');
    assert.equal(f.audioBuffer.calls, calls, 'Must not append a piece selected before seeking');
  }
  {
    const f = await fixture();
    const calls = f.audioBuffer.calls;
    f.audioBuffer.ranges = [[0, 15]];
    f.send('gap');
    assert.equal((await f.response('gap')).reason, 'changed');
    assert.equal(f.audioBuffer.calls, calls, 'Must not append beyond a new gap in the player buffer');
  }
  {
    const f = await fixture();
    const replacement = f.source.addSourceBuffer('audio/mp4');
    f.source.sourceBuffers[1] = replacement;
    f.send('replaced');
    assert.equal((await f.response('replaced')).reason, 'changed');
    assert.equal(replacement.calls, 0, 'Must not append to a replacement SourceBuffer');
  }
  {
    const f = await fixture();
    f.send('decode');
    f.audioBuffer.complete('error');
    assert.equal((await f.response('decode')).reason, 'decode');
  }
  {
    const f = await fixture();
    f.send('first');
    f.send('overlap');
    assert.equal((await f.response('overlap')).reason, 'busy');
    f.audioBuffer.complete();
    assert.equal((await f.response('first')).ok, true);
  }
  {
    const f = await fixture();
    f.send('slow');
    const timeout = [...f.timers.values()].find(item => item.delay === 5000);
    assert(timeout, 'An append needs a bounded acknowledgement');
    timeout.callback();
    assert.equal((await f.response('slow')).reason, 'busy');
    f.send('during-slow');
    assert.equal((await f.response('during-slow')).reason, 'busy');
    f.audioBuffer.complete();
    f.send('after-slow');
    f.audioBuffer.complete();
    assert.equal((await f.response('after-slow')).ok, true, 'An overdue append must release its lock when it finishes');
  }
  console.log('Original audio, manual quality, and player buffer checks passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
