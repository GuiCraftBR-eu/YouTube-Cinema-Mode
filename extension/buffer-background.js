(() => {
  'use strict';
  const HOST = 'youtube_cinema_buffer';
  const DEFAULTS = { bufferEnabled: true, bufferMinutes: 15, bufferGigabytes: 1.5, bufferUseSignIn: false };
  const CACHE_CONSENT = ['browsingActivity', 'websiteContent'];
  const SIGNIN_NAMES = new Set([
    'SAPISID', 'APISID', 'HSID', 'SSID', 'SID', 'SIDCC', 'LOGIN_INFO',
    '__Secure-1PAPISID', '__Secure-3PAPISID', '__Secure-1PSID', '__Secure-3PSID',
    '__Secure-1PSIDTS', '__Secure-3PSIDTS', '__Secure-1PSIDCC', '__Secure-3PSIDCC',
    'VISITOR_INFO1_LIVE', 'VISITOR_PRIVACY_METADATA', 'PREF', 'CONSENT', 'SOCS', 'YSC'
  ]);
  let port = null;
  let nextRequest = 0;
  const pending = new Map();
  const sessions = new Map();
  const epochs = new Map();
  const statuses = new Map();

  function connect() {
    if (port) return port;
    const next = browser.runtime.connectNative(HOST);
    port = next;
    next.onMessage.addListener(message => {
      const item = pending.get(message?.requestId);
      if (!item) return;
      pending.delete(message.requestId);
      clearTimeout(item.timer);
      if (message.ok) item.resolve(message.result);
      else item.reject(new Error(message.error || 'The cache helper failed'));
    });
    next.onDisconnect.addListener(() => {
      if (port === next) port = null;
      const error = browser.runtime.lastError?.message || 'The cache helper is not installed or stopped';
      for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error(error)); }
      pending.clear();
      sessions.clear();
    });
    return next;
  }

  function native(action, payload = {}) {
    return new Promise((resolve, reject) => {
      let connection;
      try { connection = connect(); } catch (_) { reject(new Error('The cache helper is not installed')); return; }
      const requestId = String(++nextRequest);
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error('The cache helper timed out'));
      }, action === 'open' ? 60000 : action === 'fetch' ? 60000 : 15000);
      pending.set(requestId, { resolve, reject, timer });
      try { connection.postMessage({ ...payload, action, requestId }); }
      catch (_) { clearTimeout(timer); pending.delete(requestId); reject(new Error('The cache helper is unavailable')); }
    });
  }

  async function settings() {
    const saved = await browser.storage.local.get(DEFAULTS);
    return {
      bufferEnabled: saved.bufferEnabled === true,
      bufferUseSignIn: saved.bufferUseSignIn === true,
      bufferMinutes: Math.max(1, Math.min(180, Number(saved.bufferMinutes) || DEFAULTS.bufferMinutes)),
      bufferGigabytes: Math.max(0.01, Math.min(20, Number(saved.bufferGigabytes) || DEFAULTS.bufferGigabytes))
    };
  }

  async function youtubeCookies(tab, options) {
    if (!options.bufferUseSignIn || !(await browser.permissions.contains({
      permissions: ['cookies'], data_collection: ['authenticationInfo']
    }))) return [];
    const details = { url: 'https://www.youtube.com/' };
    if (tab.cookieStoreId) details.storeId = tab.cookieStoreId;
    let cookies;
    try { cookies = await browser.cookies.getAll(details); }
    catch (_) { cookies = await browser.cookies.getAll({ ...details, firstPartyDomain: 'youtube.com' }); }
    const selected = cookies.filter(cookie => SIGNIN_NAMES.has(cookie.name) &&
      ['youtube.com', 'www.youtube.com'].includes(cookie.domain.replace(/^\./, '')) &&
      typeof cookie.value === 'string' && cookie.value.length <= 8192 && !/[\r\n;]/.test(cookie.value))
      .slice(0, 100).map(cookie => ({
        name: cookie.name, value: cookie.value, domain: cookie.domain, path: cookie.path,
        hostOnly: cookie.hostOnly, httpOnly: cookie.httpOnly, session: cookie.session,
        expirationDate: cookie.expirationDate
      }));
    if (JSON.stringify(selected).length > 60000) throw new Error('YouTube sign-in data is too large');
    return selected;
  }

  function pageId(url) {
    try {
      const parsed = new URL(url);
      const id = parsed.searchParams.get('v');
      return parsed.origin === 'https://www.youtube.com' && parsed.pathname === '/watch' && /^[A-Za-z0-9_-]{11}$/.test(id || '') ? id : null;
    } catch (_) { return null; }
  }

  async function drop(tabId) {
    epochs.set(tabId, (epochs.get(tabId) || 0) + 1);
    const session = sessions.get(tabId);
    sessions.delete(tabId);
    if (session && port) {
      try { await native('drop', { session: session.id }); } catch (_) { /* Cleanup is retried at helper startup. */ }
    }
  }

  browser.runtime.onMessage.addListener((message, sender) => {
    if (!message || message.scope !== 'yt-cinema-buffer') return undefined;
    return (async () => {
      if (message.action === 'settings') return settings();
      if (message.action === 'helper-status') {
        try { await native('hello'); return { connected: true }; }
        catch (_) { return { connected: false }; }
      }
      if (message.action === 'tab-status') {
        const tab = await browser.tabs.get(Number(message.tabId)).catch(() => null);
        const id = pageId(tab?.url);
        if (!id) return { status: 'Open a YouTube video to start buffering.' };
        const activity = statuses.get(tab.id);
        return activity?.videoId === id ? activity : { status: 'Waiting for the YouTube player' };
      }
      const tab = sender.tab;
      if (!tab || tab.incognito || sender.frameId !== 0) throw new Error('Cache is unavailable on this page');
      if (message.action === 'drop' &&
          [tab.url, sender.url].some(url => url?.startsWith('https://www.youtube.com/'))) {
        await drop(tab.id);
        return {};
      }
      const id = pageId(tab.url);
      if (!id) throw new Error('Cache is unavailable on this page');
      if (message.action === 'report') {
        if (message.videoId !== id) return {};
        statuses.set(tab.id, { videoId: id, status: String(message.status || '').slice(0, 60),
          reason: String(message.reason || '').slice(0, 140), bytes: Number(message.bytes) || 0, limit: Number(message.limit) || 0 });
        return {};
      }
      const options = await settings();
      if (!options.bufferEnabled) throw new Error('Buffering is disabled');
      if (!(await browser.permissions.contains({ data_collection: CACHE_CONSENT }))) {
        throw new Error('Open extension settings and save to allow buffering.');
      }
      const seconds = Number(message.seconds);
      if (!Number.isFinite(seconds) || seconds < 0) throw new Error('Invalid playback position');
      const common = { seconds, ahead: options.bufferMinutes * 60, maxBytes: Math.floor(options.bufferGigabytes * 1_000_000_000) };
      if (message.action === 'open') {
        if (message.videoId !== id) throw new Error('Video changed');
        const previous = sessions.get(tab.id);
        const reusing = previous?.videoId === id;
        if (reusing) epochs.set(tab.id, (epochs.get(tab.id) || 0) + 1);
        else await drop(tab.id);
        const epoch = epochs.get(tab.id);
        const session = reusing ? previous.id : crypto.randomUUID().replaceAll('-', '');
        const video = message.video;
        const audio = message.audio;
        if (JSON.stringify({ video, audio }).length > 50000) throw new Error('Invalid player data');
        const cookies = await youtubeCookies(tab, options);
        let result;
        try {
          result = await native('open', { ...common, session, videoId: id, video, audio, cookies });
        } catch (error) {
          // The helper may finish opening after our request times out. Queue a
          // drop even then, so the session and its in-memory cookies are cleared.
          if (port && !reusing) await native('drop', { session }).catch(() => {});
          throw error;
        } finally {
          for (const cookie of cookies) cookie.value = '';
          cookies.length = 0;
        }
        const activeTab = await browser.tabs.get(tab.id).catch(() => null);
        if (!activeTab || pageId(activeTab.url) !== id || epochs.get(tab.id) !== epoch || !(await settings()).bufferEnabled) {
          if (!reusing || sessions.get(tab.id)?.id !== session || !activeTab || pageId(activeTab.url) !== id) {
            await native('drop', { session }).catch(() => {});
          }
          throw new Error('Video changed');
        }
        sessions.set(tab.id, { id: session, videoId: id });
        return result;
      }
      const active = sessions.get(tab.id);
      if (!active || active.videoId !== id) throw new Error('Cache session is closed');
      if (!['plan', 'fetch', 'read'].includes(message.action)) throw new Error('Unknown cache request');
      const fields = { ...common, session: active.id };
      if (message.action !== 'plan') {
        fields.track = message.track;
        fields.id = message.id;
      }
      if (message.action === 'read') fields.offset = message.offset;
      return native(message.action, fields);
    })();
  });

  browser.tabs.onRemoved.addListener(tabId => { drop(tabId); epochs.delete(tabId); statuses.delete(tabId); });
  browser.tabs.onUpdated.addListener((tabId, changes, tab) => {
    const session = sessions.get(tabId);
    const id = pageId(tab.url);
    if (changes.status === 'loading' || (session && id !== session.videoId)) drop(tabId);
    if (changes.status === 'loading' || statuses.get(tabId)?.videoId !== id) statuses.delete(tabId);
  });
  function dropAll() {
    for (const tabId of new Set([...epochs.keys(), ...sessions.keys()])) drop(tabId);
  }
  browser.storage.onChanged.addListener(changes => {
    if (changes.bufferEnabled?.newValue === false || 'bufferUseSignIn' in changes) {
      dropAll();
    }
  });
  browser.permissions.onRemoved.addListener(removed => {
    if (removed.permissions?.includes('cookies') || removed.data_collection?.some(type =>
      [...CACHE_CONSENT, 'authenticationInfo'].includes(type))) {
      dropAll();
    }
  });
  browser.runtime.onStartup.addListener(() => { native('hello').catch(() => {}); });
})();
