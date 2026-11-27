const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function element() {
  return { listeners: {}, textContent: '', checked: false, value: '',
    addEventListener(type, fn) { this.listeners[type] = fn; }, reportValidity: () => true };
}

async function main() {
  const ids = ['settings', 'enabled', 'minutes', 'gigabytes', 'saved', 'helper', 'activity', 'usage', 'signin'];
  const elements = Object.fromEntries(ids.map(id => [id, element()]));
  const stored = {};
  const requests = [];
  const removed = [];
  const granted = new Set();
  let allow = false;
  const browser = {
    storage: { local: {
      get: async defaults => ({ ...defaults, ...stored }),
      set: async values => { Object.assign(stored, values); }
    }},
    permissions: {
      request(details) {
        requests.push(details);
        if (allow) for (const value of [...(details.permissions || []), ...(details.data_collection || [])]) granted.add(value);
        return Promise.resolve(allow);
      },
      contains: async details => [...(details.permissions || []), ...(details.data_collection || [])].every(x => granted.has(x)),
      remove: async details => { removed.push(details); for (const x of [...details.permissions, ...details.data_collection]) granted.delete(x); }
    },
    runtime: { sendMessage: async () => ({ connected: true }) },
    tabs: { query: async () => [] }
  };
  const document = { querySelector: selector => elements[selector.slice(1)] };
  vm.runInNewContext(fs.readFileSync('extension/buffer-popup.js', 'utf8'),
    { browser, document, setTimeout: () => {}, setInterval: () => {}, Date });
  await new Promise(resolve => setImmediate(resolve));
  elements.enabled.checked = true;
  elements.minutes.value = '15';
  elements.gigabytes.value = '1.5';
  const submit = () => elements.settings.listeners.submit({ preventDefault() {} });

  let operation = submit();
  assert.equal(requests.length, 1, 'Consent request must start during the user action');
  await operation;
  assert.equal(elements.saved.textContent, 'Permission is needed for disk buffering.');
  assert.equal(stored.bufferEnabled, undefined);

  allow = true;
  await submit();
  assert.equal(stored.bufferEnabled, true);
  assert.equal(stored.bufferMinutes, 15);
  assert.equal(stored.bufferGigabytes, 1.5);
  assert.equal(elements.saved.textContent, 'Saved');

  operation = elements.signin.listeners.click();
  assert.equal(requests.length, 3, 'Sign-in consent must start during the user action');
  await operation;
  assert.equal(stored.bufferUseSignIn, true);
  assert.equal(elements.signin.textContent, 'Disable signed-in access');
  await elements.signin.listeners.click();
  assert.equal(stored.bufferUseSignIn, false);
  assert.equal(removed.length, 1);
  assert.equal(granted.has('cookies'), false);
  console.log('Popup consent, settings, and sign-in opt-out checks passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
