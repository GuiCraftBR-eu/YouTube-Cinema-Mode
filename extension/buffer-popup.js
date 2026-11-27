(() => {
  'use strict';
  const scope = 'yt-cinema-buffer';
  const form = document.querySelector('#settings');
  const enabled = document.querySelector('#enabled');
  const minutes = document.querySelector('#minutes');
  const gigabytes = document.querySelector('#gigabytes');
  const saved = document.querySelector('#saved');
  const helper = document.querySelector('#helper');
  const activity = document.querySelector('#activity');
  const usage = document.querySelector('#usage');
  const signin = document.querySelector('#signin');
  let signedInEnabled = false;
  browser.storage.local.get({ bufferEnabled: true, bufferMinutes: 15, bufferGigabytes: 1.5 }).then(value => {
    enabled.checked = value.bufferEnabled;
    minutes.value = value.bufferMinutes;
    gigabytes.value = value.bufferGigabytes;
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    try {
      if (enabled.checked) {
        const consent = { data_collection: ['browsingActivity', 'websiteContent'] };
        const allowed = await browser.permissions.request(consent);
        if (!allowed) { saved.textContent = 'Permission is needed for disk buffering.'; return; }
      }
      await browser.storage.local.set({ bufferEnabled: enabled.checked,
        bufferMinutes: Number(minutes.value), bufferGigabytes: Number(gigabytes.value), bufferConsentRevision: Date.now() });
      saved.textContent = 'Saved';
      setTimeout(() => { saved.textContent = ''; }, 2500);
      update();
    } catch (_) { saved.textContent = 'Could not save settings. Please try again.'; }
  });
  signin.addEventListener('click', async () => {
    try {
    if (signedInEnabled) {
      await browser.storage.local.set({ bufferUseSignIn: false });
      await browser.permissions.remove({ permissions: ['cookies'], data_collection: ['authenticationInfo'] });
      signedInEnabled = false;
      saved.textContent = 'Signed-in access disabled.';
    } else {
      const consent = { permissions: ['cookies'], data_collection: ['authenticationInfo'] };
      const allowed = await browser.permissions.request(consent);
      if (!allowed) { saved.textContent = 'Signed-in access was not enabled.'; return; }
      await browser.storage.local.set({ bufferUseSignIn: true });
      signedInEnabled = true;
      saved.textContent = 'Signed-in access enabled.';
    }
    signin.textContent = signedInEnabled ? 'Disable signed-in access' : 'Enable signed-in access';
    update();
    } catch (_) { saved.textContent = 'Could not change signed-in access. Please try again.'; }
  });
  async function update() {
    try {
      const stored = await browser.storage.local.get({ bufferUseSignIn: false });
      signedInEnabled = stored.bufferUseSignIn && await browser.permissions.contains({ permissions: ['cookies'], data_collection: ['authenticationInfo'] });
      signin.textContent = signedInEnabled ? 'Disable signed-in access' : 'Enable signed-in access';
      const status = await browser.runtime.sendMessage({ scope, action: 'helper-status' });
      helper.textContent = status.connected ? 'Cache companion connected' : 'Cache companion not available';
      const tabs = await browser.tabs.query({ active: true, currentWindow: true });
      const tab = tabs[0];
      const value = tab ? await browser.runtime.sendMessage({ scope, action: 'tab-status', tabId: tab.id }) : null;
      activity.textContent = status.connected ? (value?.reason || value?.status || 'Waiting for a YouTube video.') : 'Install or start the cache companion.';
      usage.textContent = value?.limit ? `${(value.bytes / 1_000_000_000).toFixed(2)} / ${(value.limit / 1_000_000_000).toFixed(2)} GB` : '';
    } catch (_) { helper.textContent = 'Cache companion not available'; }
  }
  update();
  setInterval(update, 2000);
})();
