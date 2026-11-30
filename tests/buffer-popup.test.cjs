const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function element() {
  return { listeners: {}, textContent: '', checked: false, value: '',
    addEventListener(type, fn) { this.listeners[type] = fn; }, reportValidity: () => true };
}

async function main() {
  const ids = ['settings', 'enabled', 'minutes', 'gigabytes', 'saved', 'helper', 'activity', 'usage', 'signin',
    'resolution', 'resolution-feedback'];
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
    { browser, document, clearTimeout: () => {}, setTimeout: () => {}, setInterval: () => {}, Date });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements.enabled.checked, false, 'The popup must reflect missing buffering permission');
  assert.equal(elements.helper.textContent, 'Disk buffering is off');
  assert.equal(elements.resolution.value, '0');
  assert.equal(elements.resolution.disabled, false);
  elements.resolution.value = '2160';
  await elements.resolution.listeners.change();
  assert.equal(stored.preferredResolution, 2160, 'Save the resolution with disk buffering off');
  assert.equal(elements['resolution-feedback'].textContent, 'Saved');
  assert.equal(requests.length, 0, 'The resolution setting must not require buffer consent');
  elements.minutes.value = '15';
  elements.gigabytes.value = '1.5';
  const submit = () => elements.settings.listeners.submit({ preventDefault() {} });
  const toggle = checked => {
    elements.enabled.checked = checked;
    return elements.enabled.listeners.click();
  };

  let operation = toggle(true);
  assert.equal(requests.length, 1, 'Consent request must start during the user action');
  await operation;
  assert.match(elements.saved.textContent, /Firefox permission/);
  assert.equal(elements.enabled.checked, false);
  assert.equal(stored.bufferEnabled, undefined);

  allow = true;
  await toggle(true);
  assert.equal(stored.bufferEnabled, true, 'The checkbox must enable buffering without submitting the form');
  assert.equal(stored.bufferMinutes, undefined, 'Toggling must preserve unsaved limit changes');
  await toggle(false);
  assert.equal(stored.bufferEnabled, false, 'Unchecking must disable buffering without submitting the form');
  assert.equal(elements.helper.textContent, 'Disk buffering is off');
  await submit();
  assert.equal(stored.bufferEnabled, false, 'Saving limits must preserve the toggle state');
  await toggle(true);
  assert.equal(stored.bufferEnabled, true);
  assert.equal(stored.bufferMinutes, 15);
  assert.equal(stored.bufferGigabytes, 1.5);
  assert.equal(stored.preferredResolution, 2160, 'Saving limits must preserve the resolution');
  assert.equal(requests.length, 2, 'An already granted permission must not prompt again');

  operation = elements.signin.listeners.click();
  assert.equal(requests.length, 3, 'Sign-in consent must start during the user action');
  await operation;
  assert.equal(stored.bufferUseSignIn, true);
  assert.equal(elements.signin.textContent, 'Disable signed-in access');
  await elements.signin.listeners.click();
  assert.equal(stored.bufferUseSignIn, false);
  assert.equal(removed.length, 1);
  assert.equal(granted.has('cookies'), false);
  console.log('Independent resolution saving, buffering toggle, limits, and sign-in checks passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
