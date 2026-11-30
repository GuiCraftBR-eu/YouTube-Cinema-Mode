(() => {
  'use strict';
  const scope = 'yt-cinema-buffer';
  const resolution = document.querySelector('#resolution');
  const resolutionFeedback = document.querySelector('#resolution-feedback');
  const form = document.querySelector('#settings');
  const enabled = document.querySelector('#enabled');
  const minutes = document.querySelector('#minutes');
  const gigabytes = document.querySelector('#gigabytes');
  const saved = document.querySelector('#saved');
  const helper = document.querySelector('#helper');
  const activity = document.querySelector('#activity');
  const usage = document.querySelector('#usage');
  const signin = document.querySelector('#signin');
  const cacheConsent = { data_collection: ['browsingActivity', 'websiteContent'] };
  const defaults = { preferredResolution: 0, bufferEnabled: true, bufferMinutes: 15, bufferGigabytes: 1.5, bufferUseSignIn: false };
  let savedResolution = '0';
  let buffering = false;
  let cacheAllowed = false;
  let refreshing = false;
  let statusRevision = 0;
  let feedbackTimer;
  let signedInEnabled = false;

  function feedback(message, temporary = false) {
    clearTimeout(feedbackTimer);
    saved.textContent = message;
    if (temporary) feedbackTimer = setTimeout(() => { saved.textContent = ''; }, 2500);
  }

  function showAvailability() {
    helper.textContent = buffering ? 'Checking cache companion…' : 'Disk buffering is off';
    activity.textContent = '';
    usage.textContent = '';
  }

  async function initialize() {
    try {
      const value = await browser.storage.local.get(defaults);
      resolution.value = String(value.preferredResolution);
      savedResolution = resolution.value || '0';
      resolution.value = savedResolution;
      resolution.disabled = false;
      minutes.value = value.bufferMinutes;
      gigabytes.value = value.bufferGigabytes;
      cacheAllowed = await browser.permissions.contains(cacheConsent);
      buffering = value.bufferEnabled === true && cacheAllowed;
      enabled.checked = buffering;
      enabled.disabled = false;
      showAvailability();
      update();
      setInterval(update, 2000);
    } catch (_) { feedback('Could not load buffer settings. Reopen this popup to try again.'); }
  }

  resolution.addEventListener('change', async () => {
    const next = resolution.value;
    resolution.disabled = true;
    resolutionFeedback.textContent = '';
    try {
      await browser.storage.local.set({ preferredResolution: Number(next) });
      savedResolution = next;
      resolutionFeedback.textContent = 'Saved';
    } catch (_) {
      resolution.value = savedResolution;
      resolutionFeedback.textContent = 'Could not save the resolution. Please try again.';
    } finally { resolution.disabled = false; }
  });

  enabled.addEventListener('click', async () => {
    if (enabled.disabled) return;
    const next = enabled.checked;
    enabled.disabled = true;
    statusRevision++;
    feedback('');
    try {
      if (next && !cacheAllowed) {
        cacheAllowed = await browser.permissions.request(cacheConsent);
        if (!cacheAllowed) { feedback('Allow the Firefox permission to enable disk buffering.'); return; }
      }
      await browser.storage.local.set({ bufferEnabled: next, bufferConsentRevision: Date.now() });
      buffering = next;
      showAvailability();
    } catch (_) { feedback('Could not change disk buffering. Please try again.'); }
    finally {
      enabled.checked = buffering;
      enabled.disabled = false;
      update();
    }
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    try {
      await browser.storage.local.set({ bufferMinutes: Number(minutes.value), bufferGigabytes: Number(gigabytes.value),
        bufferConsentRevision: Date.now() });
      feedback('Saved', true);
      update();
    } catch (_) { feedback('Could not save limits. Please try again.'); }
  });
  signin.addEventListener('click', async () => {
    try {
      if (signedInEnabled) {
        await browser.storage.local.set({ bufferUseSignIn: false });
        await browser.permissions.remove({ permissions: ['cookies'], data_collection: ['authenticationInfo'] });
        signedInEnabled = false;
      } else {
        const consent = { permissions: ['cookies'], data_collection: ['authenticationInfo'] };
        const allowed = await browser.permissions.request(consent);
        if (!allowed) { feedback('Signed-in access was not enabled.'); return; }
        await browser.storage.local.set({ bufferUseSignIn: true });
        signedInEnabled = true;
      }
      signin.textContent = signedInEnabled ? 'Disable signed-in access' : 'Enable signed-in access';
      feedback(signedInEnabled ? 'Signed-in access enabled.' : 'Signed-in access disabled.');
      update();
    } catch (_) { feedback('Could not change signed-in access. Please try again.'); }
  });
  async function update() {
    if (refreshing || enabled.disabled) return;
    refreshing = true;
    const revision = statusRevision;
    try {
      const stored = await browser.storage.local.get(defaults);
      const allowed = await browser.permissions.contains(cacheConsent);
      const signedIn = stored.bufferUseSignIn && await browser.permissions.contains({ permissions: ['cookies'], data_collection: ['authenticationInfo'] });
      if (revision !== statusRevision) return;
      cacheAllowed = allowed;
      const next = stored.bufferEnabled === true && cacheAllowed;
      if (next !== buffering) {
        buffering = next;
        enabled.checked = next;
        showAvailability();
      }
      signedInEnabled = signedIn;
      signin.textContent = signedInEnabled ? 'Disable signed-in access' : 'Enable signed-in access';
      if (!buffering) return;
      const [status, tabs] = await Promise.all([
        browser.runtime.sendMessage({ scope, action: 'helper-status' }),
        browser.tabs.query({ active: true, currentWindow: true })
      ]);
      const tab = tabs[0];
      const value = tab ? await browser.runtime.sendMessage({ scope, action: 'tab-status', tabId: tab.id }) : null;
      if (revision !== statusRevision) return;
      helper.textContent = status.connected ? 'Cache companion connected' : 'Cache companion not available';
      let activityText = 'Open a YouTube video to start buffering.';
      if (!status.connected) activityText = 'Install or start the cache companion.';
      else if (value && value.status !== 'Disabled') activityText = value.reason || value.status || activityText;
      activity.textContent = activityText;
      usage.textContent = value?.limit ? `${(value.bytes / 1_000_000_000).toFixed(2)} / ${(value.limit / 1_000_000_000).toFixed(2)} GB` : '';
    } catch (_) {
      if (revision === statusRevision && buffering) helper.textContent = 'Cache companion not available';
    } finally { refreshing = false; }
  }
  initialize();
})();
