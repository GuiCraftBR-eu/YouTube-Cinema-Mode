import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const binary = process.env.FIREFOX_BINARY || (process.platform === "win32"
  ? "C:\\Program Files\\Mozilla Firefox\\firefox.exe" : "firefox");
const manifest = JSON.parse(await readFile(resolve("extension/manifest.json"), "utf8"));
const signedBase = process.env.YT_BASE_XPI ? resolve(process.env.YT_BASE_XPI) : null;
const update = process.env.YT_UPDATE_XPI
  ? resolve(process.env.YT_UPDATE_XPI)
  : resolve(`dist/YouTube-Cinema-Mode-${manifest.version}-UNSIGNED.xpi`);
const requireSignatures = process.env.YT_REQUIRE_SIGNATURES === "1";
const profile = await mkdtemp(join(tmpdir(), "yt-hold-test-"));
await writeFile(join(profile, "user.js"), [
  'user_pref("browser.aboutwelcome.enabled", false);',
  `user_pref("xpinstall.signatures.required", ${requireSignatures});`,
].join("\n"));

class Bidi {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      const handler = this.pending.get(message.id);
      if (!handler) return;
      this.pending.delete(message.id);
      if (message.type === "error") handler.reject(new Error(`${message.error}: ${message.message}`));
      else handler.resolve(message.result);
    };
  }
  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolvePromise, reject) => {
      this.pending.set(id, { resolve: resolvePromise, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
}

let child;
let bidi;
try {
  child = spawn(binary, ["--headless", "--no-remote", "--profile", profile, "--remote-debugging-port", "0"], { windowsHide: true });
  const endpoint = await new Promise((resolveEndpoint, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`Firefox did not start: ${output}`)), 20000);
    child.stderr.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/WebDriver BiDi listening on (ws:\/\/\S+)/);
      if (match) { clearTimeout(timer); resolveEndpoint(`${match[1]}/session`); }
    });
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`Firefox exited: ${code} ${output}`)));
  });
  const socket = new WebSocket(endpoint);
  await new Promise((resolveOpen, reject) => { socket.onopen = resolveOpen; socket.onerror = reject; });
  bidi = new Bidi(socket);
  await bidi.send("session.new", { capabilities: {} });
  if (signedBase) {
    await bidi.send("webExtension.install", { extensionData: { type: "archivePath", path: signedBase }, "moz:permanent": true });
  }
  await bidi.send("webExtension.install", { extensionData: { type: "archivePath", path: update }, "moz:permanent": true });
  const tree = await bidi.send("browsingContext.getTree");
  const context = tree.contexts[0].context;
  await bidi.send("browsingContext.setViewport", { context, viewport: { width: 1200, height: 800 } });
  await bidi.send("browsingContext.navigate", { context, url: "https://www.youtube.com/watch?v=aqz-KE-bpKQ", wait: "complete" });
  const evaluate = async (source, userActivation = false) => {
    const response = await bidi.send("script.evaluate", { expression: `(async () => { ${source} })()`,
      target: { context }, awaitPromise: true, userActivation });
    if (response.type === "exception") throw new Error(JSON.stringify(response.exceptionDetails));
    return response.result.value;
  };
  let ready = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    ready = await evaluate(`return Boolean(document.querySelector('#movie_player .ytp-large-play-button') && document.querySelector('video.html5-main-video'));`);
    if (ready) {
      await new Promise((done) => setTimeout(done, 2500));
      ready = await evaluate(`return Boolean(document.querySelector('#movie_player .ytp-large-play-button') && document.querySelector('video.html5-main-video'));`);
      if (ready) break;
    }
    await new Promise((done) => setTimeout(done, 1000));
  }
  assert(ready, "Player did not load");
  const started = await evaluate(`
    const video = document.querySelector('video.html5-main-video');
    if (video.paused) document.querySelector('.ytp-large-play-button').click();
    await new Promise(resolve => setTimeout(resolve, 4000));
    return JSON.stringify({paused:video.paused, rate:video.playbackRate, time:video.currentTime});`, true);
  assert.equal(JSON.parse(started).paused, false);

  const wheel = async (deltaY) => bidi.send("input.performActions", { context, actions: [{
    type: "wheel", id: "wheel", actions: [{ type: "scroll", x: 600, y: 300, deltaX: 0, deltaY, duration: 0 }],
  }] });
  const holdDown = async () => bidi.send("input.performActions", { context, actions: [{
    type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions: [
      { type: "pointerMove", x: 600, y: 300, duration: 50 },
      { type: "pointerDown", button: 0 }, { type: "pause", duration: 1400 },
    ],
  }] });
  const release = async () => {
    await bidi.send("input.performActions", { context, actions: [{ type: "pointer", id: "mouse",
      parameters: { pointerType: "mouse" }, actions: [{ type: "pointerUp", button: 0 }] }] });
    await new Promise((done) => setTimeout(done, 500));
  };
  const status = async () => JSON.parse(await evaluate(`
    const video = document.querySelector('video.html5-main-video');
    const overlay = document.querySelector('.ytp-speedmaster-overlay');
    return JSON.stringify({ rate: video.playbackRate, label: document.querySelector('.ytp-speedmaster-label')?.textContent,
      active: overlay && getComputedStyle(overlay).display !== 'none', scrollY: window.scrollY });`));

  await wheel(600);
  await new Promise((done) => setTimeout(done, 400));
  let result = await status();
  assert.equal(result.rate, 1);
  assert(result.scrollY > 0, "Normal mouse-wheel scrolling was blocked");
  await evaluate(`window.scrollTo(0, 0); await new Promise(resolve=>setTimeout(resolve, 300));`);
  console.log("Normal mouse-wheel scrolling and playback speed are unchanged when the mouse is not held.");

  await holdDown();
  result = await status();
  assert.equal(result.active, true);
  assert.equal(result.rate, 2);
  for (let i = 0; i < 3; i++) await wheel(-10);
  assert.equal((await status()).rate, 2);
  await wheel(-10);
  result = await status();
  assert.equal(result.rate, 2.25);
  assert.equal(result.label, "2.25x");
  assert.equal(result.scrollY, 0);
  await wheel(100);
  result = await status();
  assert.equal(result.rate, 2);
  assert.equal(result.label, "2x");
  await wheel(100);
  result = await status();
  assert.equal(result.rate, 1.75);
  assert.equal(result.label, "1.75x");
  await release();
  result = await status();
  assert.equal(result.rate, 1);
  assert.equal(result.label, "2x");
  console.log("Holding activates YouTube's 2x mode; wheel up and down change the temporary speed and display.");
  console.log("Small trackpad deltas accumulate into one speed step.");

  await evaluate(`document.querySelector('#movie_player').setPlaybackRate(1.5); await new Promise(resolve=>setTimeout(resolve,300));`);
  assert.equal((await status()).rate, 1.5);
  await evaluate(`document.querySelector('#yt-cinema-mode-button').click(); await new Promise(resolve=>setTimeout(resolve,400));`);
  await holdDown();
  assert.equal((await status()).rate, 2);
  await wheel(-100);
  assert.equal((await status()).rate, 2.25);
  await release();
  assert.equal((await status()).rate, 1.5);
  console.log("The control also works in cinema mode and restores the viewer's previous 1.5x speed.");

  await holdDown();
  await evaluate(`document.querySelector('video.html5-main-video').playbackRate = 3.75;`);
  await wheel(-100);
  assert.equal((await status()).rate, 4);
  await wheel(-100);
  assert.equal((await status()).rate, 4);
  await evaluate(`document.querySelector('video.html5-main-video').playbackRate = 0.5;`);
  await wheel(100);
  assert.equal((await status()).rate, 0.25);
  await wheel(100);
  assert.equal((await status()).rate, 0.25);
  await release();
  assert.equal((await status()).rate, 1.5);
  console.log("The temporary speed respects its 0.25x and 4x limits.");

  await holdDown();
  await wheel(-100);
  assert.equal((await status()).rate, 2.25);
  await evaluate(`window.dispatchEvent(new Event('blur')); await new Promise(resolve => setTimeout(resolve, 200));`);
  assert.equal((await status()).rate, 1.5);
  await release();
  console.log("Losing window focus during a hold restores the previous speed.");
} finally {
  if (bidi && child) {
    const exited = new Promise((done) => child.once("exit", done));
    try { await bidi.send("browser.close"); } catch {}
    await Promise.race([exited, new Promise((done) => setTimeout(done, 5000))]);
    if (child.exitCode === null) child.kill();
  }
  await rm(profile, { recursive:true, force:true, maxRetries:5, retryDelay:300 });
}
