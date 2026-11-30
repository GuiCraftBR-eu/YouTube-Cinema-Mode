const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

function event() {
  const listeners = [];
  return { listeners, addListener: fn => listeners.push(fn) };
}

async function main() {
  const posts = [];
  const cookieCalls = [];
  const granted = { cache: false, signin: false };
  const stored = { bufferEnabled: true, bufferUseSignIn: false };
  const onMessage = event();
  let deferOpen = false;
  let releaseOpen = null;
  let failOpen = false;
  const port = { onMessage: event(), onDisconnect: event(), postMessage(message) {
    posts.push(structuredClone(message));
    const respond = () => this.onMessage.listeners.forEach(fn => fn(failOpen && message.action === 'open' ?
      { requestId: message.requestId, ok: false, error: 'Synthetic open failure' } :
      { requestId: message.requestId, ok: true, result: { session: message.session, duration: 120 } }));
    if (deferOpen && message.action === 'open') releaseOpen = respond;
    else queueMicrotask(respond);
  }};
  const tab = { id: 42, url: 'https://www.youtube.com/watch?v=AdpSBLNN7Oo',
    cookieStoreId: 'firefox-container-2', incognito: false };
  const cookie = { name: 'SAPISID', value: 'synthetic-cookie', domain: '.youtube.com', path: '/', session: true };
  const browser = {
    runtime: { onMessage, onStartup: event(), connectNative: () => port },
    tabs: { onRemoved: event(), onUpdated: event(), get: async () => tab },
    storage: { onChanged: event(), local: { get: async defaults => ({ ...defaults, ...stored }) } },
    permissions: { onRemoved: event(), contains: async details =>
      details.data_collection.includes('authenticationInfo') ? granted.signin : granted.cache },
    cookies: { getAll: async details => {
      cookieCalls.push(details);
      return [cookie, { ...cookie, name: 'NOT_USED' }, { ...cookie, domain: '.example.com' },
        { ...cookie, name: 'SID', value: 'bad\nvalue' }];
    }}
  };
  const source = fs.readFileSync('extension/buffer-background.js', 'utf8');
  vm.runInNewContext(source, { browser, crypto: webcrypto, URL, setTimeout, clearTimeout, console });
  const send = (action, extra = {}) => onMessage.listeners[0](
    { scope: 'yt-cinema-buffer', action, seconds: 1, videoId: 'AdpSBLNN7Oo', video: {}, audio: {}, ...extra },
    { tab, frameId: 0 });

  await assert.rejects(send('open'), /allow buffering/);
  assert.equal(posts.length, 0);
  assert.equal(cookieCalls.length, 0);

  granted.cache = true;
  await send('open');
  assert.equal(posts.at(-1).cookies.length, 0);
  assert.equal(cookieCalls.length, 0);

  stored.bufferUseSignIn = true;
  await send('open');
  assert.equal(posts.at(-1).cookies.length, 0);
  assert.equal(cookieCalls.length, 0);

  granted.signin = true;
  const result = await send('open');
  assert.equal(cookieCalls.length, 1);
  assert.equal(cookieCalls[0].url, 'https://www.youtube.com/');
  assert.equal(cookieCalls[0].storeId, tab.cookieStoreId);
  assert.equal(posts.at(-1).cookies.length, 1);
  assert.equal(posts.at(-1).cookies[0].value, 'synthetic-cookie');
  assert.equal('cookies' in result, false);
  const reusedSession = posts.at(-1).session;

  failOpen = true;
  await assert.rejects(send('open'), /Synthetic open failure/);
  assert.equal(posts.at(-1).action, 'open', 'A failed format change must preserve the existing cache');
  assert.equal(posts.at(-1).session, reusedSession);
  await send('drop');
  await assert.rejects(send('open'), /Synthetic open failure/);
  assert.equal(posts.at(-1).action, 'drop', 'A failed open must queue cleanup');
  failOpen = false;

  deferOpen = true;
  const opening = send('open');
  while (!releaseOpen) await new Promise(resolve => setImmediate(resolve));
  const openingSession = posts.at(-1).session;
  browser.permissions.onRemoved.listeners[0]({ data_collection: ['authenticationInfo'] });
  releaseOpen();
  await assert.rejects(opening, /Video changed/);
  assert(posts.some(item => item.action === 'drop' && item.session === openingSession),
    'Revoking consent during an open must clean up the pending session');
  const status = async () => (await send('tab-status', { tabId: tab.id })).status;
  assert.equal(await status(), 'Waiting for the YouTube player');
  await send('report', { status: 'Buffering' });
  assert.equal(await status(), 'Buffering');
  tab.url = 'https://www.youtube.com/watch?v=wC-8eQFHOxk';
  await send('report', { status: 'An old video sent a late message' });
  assert.equal(await status(), 'Waiting for the YouTube player', 'The former video must not supply this tab\'s status');
  tab.url = 'https://www.youtube.com/';
  await send('drop');
  assert.equal(await status(), 'Open a YouTube video to start buffering.');
  console.log('Background consent, cookie filtering, and session cleanup checks passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
