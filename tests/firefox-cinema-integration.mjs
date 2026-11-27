import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Run only in an isolated temporary profile, never in the user's Firefox profile.
const firefox = process.env.FIREFOX_BINARY || (process.platform === "win32"
  ? "C:\\Program Files\\Mozilla Firefox\\firefox.exe" : "firefox");
const manifest = JSON.parse(await readFile(resolve("extension/manifest.json"), "utf8"));
const signedBase = process.env.YT_BASE_XPI ? resolve(process.env.YT_BASE_XPI) : null;
const updateXpi = process.env.YT_UPDATE_XPI
  ? resolve(process.env.YT_UPDATE_XPI)
  : resolve(`dist/YouTube-Cinema-Mode-${manifest.version}-UNSIGNED.xpi`);
const addonId = manifest.browser_specific_settings.gecko.id;
const requireSignatures = process.env.YT_REQUIRE_SIGNATURES === "1";
const profile = await mkdtemp(join(tmpdir(), "yt-cinema-test-"));

await writeFile(join(profile, "user.js"), [
  `user_pref("xpinstall.signatures.required", ${requireSignatures});`,
  'user_pref("extensions.autoDisableScopes", 0);',
  'user_pref("browser.shell.checkDefaultBrowser", false);',
  'user_pref("browser.aboutwelcome.enabled", false);',
  'user_pref("toolkit.telemetry.enabled", false);',
].join("\n"));

class Bidi {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    this.onEvent = () => {};
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.type === "event") return this.onEvent(message);
      const handlers = this.pending.get(message.id);
      if (!handlers) return;
      this.pending.delete(message.id);
      if (message.type === "error") handlers.reject(new Error(`${message.error}: ${message.message}`));
      else handlers.resolve(message.result);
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

async function launch() {
  const child = spawn(firefox, ["--headless", "--no-remote", "--profile", profile,
    "--remote-debugging-port", "0"], { windowsHide: true });
  const endpoint = await new Promise((resolveEndpoint, reject) => {
    let stderr = "";
    const timeout = setTimeout(() => reject(new Error(`Firefox did not start: ${stderr}`)), 20000);
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      const match = stderr.match(/WebDriver BiDi listening on (ws:\/\/\S+)/);
      if (match) {
        clearTimeout(timeout);
        resolveEndpoint(`${match[1]}/session`);
      }
    });
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`Firefox exited with code ${code}: ${stderr}`)));
  });
  const socket = new WebSocket(endpoint);
  await new Promise((resolveOpen, reject) => {
    socket.onopen = resolveOpen;
    socket.onerror = reject;
  });
  const bidi = new Bidi(socket);
  await bidi.send("session.new", { capabilities: {} });
  return { child, bidi };
}

async function close({ child, bidi }) {
  const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
  try { await bidi.send("browser.close"); } catch { /* Closing Firefox also closes the socket. */ }
  await Promise.race([exited, new Promise((resolveWait) => setTimeout(resolveWait, 5000))]);
  if (child.exitCode === null) child.kill();
}

async function evaluate(bidi, context, expression, userActivation = false) {
  const response = await bidi.send("script.evaluate", {
    expression: `(async () => { ${expression} })()`,
    target: { context }, awaitPromise: true, userActivation,
  });
  if (response.type === "exception") throw new Error(JSON.stringify(response.exceptionDetails));
  return response.result.value;
}

const pause = "await new Promise(resolve => setTimeout(resolve, 250));";
const fixture = `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body { margin: 0; }
  #masthead-container { position: fixed; z-index: 10; height: 56px; width: 100%; background: white; }
  ytd-watch-flexy { display: block; padding-top: 56px; }
  #ytd-player { display: block; width: 640px; height: 360px; }
  ytd-watch-flexy[theater] #ytd-player { width: 900px; height: 500px; }
  #container, #movie_player { width: 100%; height: 100%; }
  #movie_player { position: relative; background: black; }
  .html5-video-container { position: absolute; width: 640px; height: 360px; }
  video { position: absolute; width: 600px; height: 300px; left: 20px; top: 30px; }
  .ytp-right-controls { position: absolute; display: flex; bottom: 0; right: 0; height: 40px; }
  .ytp-button { width: 48px; height: 40px; position: relative; color: white; background: #333; border: 0; }
  #chat { display: flex; width: 330px; height: 500px; }
  #chat[hide-chat-frame] { display: none; }
  #chatframe { width: 100%; height: 100%; }
</style></head><body><ytd-app><div id="masthead-container">Header</div><ytd-watch-flexy>
  <ytd-player id="ytd-player"><div id="container"><div id="movie_player">
  <div class="html5-video-container"><video class="html5-main-video"></video></div>
  <div class="ytp-right-controls"><button class="ytp-size-button ytp-button">Theater</button>
  <button class="ytp-fullscreen-button ytp-button">Full</button></div></div></div></ytd-player>
  <div id="columns"><div id="chat-container"><ytd-live-chat-frame id="chat">
    <iframe id="chatframe" srcdoc="&lt;!doctype html&gt;&lt;body&gt;Live chat fixture&lt;/body&gt;"></iframe>
    <div id="show-hide-button"><button id="native-show-chat">Show chat</button></div>
  </ytd-live-chat-frame></div></div></ytd-watch-flexy></ytd-app>
  <script>
    document.querySelector('.ytp-size-button').addEventListener('click', () => {
      document.querySelector('ytd-watch-flexy').toggleAttribute('theater');
    });
    document.querySelector('#native-show-chat').addEventListener('click', () => {
      const chat = document.querySelector('#chat');
      chat.removeAttribute('collapsed'); chat.removeAttribute('hide-chat-frame');
    });
  </script></body></html>`;

async function useFixture(bidi) {
  await bidi.send("session.subscribe", { events: ["network.beforeRequestSent"] });
  await bidi.send("network.addIntercept", {
    phases: ["beforeRequestSent"],
    urlPatterns: [{ type: "pattern", protocol: "https", hostname: "www.youtube.com" }],
  });
  bidi.onEvent = (event) => {
    if (event.method === "network.beforeRequestSent" && event.params.isBlocked) {
      bidi.send("network.provideResponse", {
        request: event.params.request.request,
        statusCode: 200,
        headers: [{ name: "Content-Type", value: { type: "string", value: "text/html; charset=utf-8" } }],
        body: { type: "string", value: fixture },
      }).catch((error) => console.error(error));
    }
  };
  const tree = await bidi.send("browsingContext.getTree");
  const context = tree.contexts[0].context;
  await bidi.send("browsingContext.setViewport", { context, viewport: { width: 1200, height: 800 } });
  await bidi.send("browsingContext.navigate", {
    context, url: "https://www.youtube.com/watch?v=fixture", wait: "complete",
  });
  return context;
}

const stateExpression = `
  const player = document.querySelector('#ytd-player');
  const rect = player.getBoundingClientRect();
  const chat = document.querySelector('ytd-live-chat-frame#chat');
  const chatRect = chat?.getBoundingClientRect();
  const cinemaButton = document.querySelector('#yt-cinema-mode-button');
  const chatButton = document.querySelector('#yt-cinema-chat-button');
  const video = document.querySelector('#movie_player video');
  return JSON.stringify({
    cinema: document.documentElement.classList.contains('yt-cinema-active'),
    showingChat: document.documentElement.classList.contains('yt-cinema-chat-visible'),
    theater: document.querySelector('ytd-watch-flexy').hasAttribute('theater'),
    overflow: getComputedStyle(document.documentElement).overflow,
    position: getComputedStyle(player).position,
    x: rect.x, y: rect.y, width: rect.width, height: rect.height,
    objectFit: getComputedStyle(video).objectFit,
    playerOnTop: Boolean(document.elementFromPoint(10, 10)?.closest('#ytd-player')),
    chatOnTop: Boolean(document.elementFromPoint(innerWidth - 10, 10)?.closest('ytd-live-chat-frame')),
    chatX: chatRect?.x, chatWidth: chatRect?.width, chatHeight: chatRect?.height,
    chatHidden: chatButton?.hidden, cinemaLabel: cinemaButton?.getAttribute('aria-label'),
    chatLabel: chatButton?.getAttribute('aria-label'),
    cinemaCount: document.querySelectorAll('#yt-cinema-mode-button').length,
    chatCount: document.querySelectorAll('#yt-cinema-chat-button').length
  });`;

async function state(bidi, context, before = "") {
  return JSON.parse(await evaluate(bidi, context, `{ ${before} } ${pause} ${stateExpression}`));
}

async function clickPlayerControl(bidi, context, selector) {
  await bidi.send("input.performActions", { context, actions: [{
    type: "pointer", id: "mouse", parameters: { pointerType: "mouse" },
    actions: [{ type: "pointerMove", x: 200, y: 200, duration: 50 }],
  }] });
  const target = JSON.parse(await evaluate(bidi, context, `
    await new Promise(resolve => setTimeout(resolve, 400));
    const button = document.querySelector(${JSON.stringify(selector)});
    const rect = button.getBoundingClientRect();
    const x = Math.round(rect.x + rect.width / 2);
    const y = Math.round(rect.y + rect.height / 2);
    return JSON.stringify({ x, y, width: rect.width, height: rect.height,
      onTop: Boolean(document.elementFromPoint(x, y)?.closest(${JSON.stringify(selector)})) });`));
  assert(target.width > 0 && target.height > 0 && target.onTop, `${selector} is not clickable: ${JSON.stringify(target)}`);
  await bidi.send("input.performActions", { context, actions: [{
    type: "pointer", id: "mouse", parameters: { pointerType: "mouse" },
    actions: [{ type: "pointerMove", x: target.x, y: target.y, duration: 50 },
      { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }],
  }] });
}

async function checkIconsCentered(bidi, context) {
  const icons = JSON.parse(await evaluate(bidi, context, `
    return JSON.stringify(['#yt-cinema-mode-button', '#yt-cinema-chat-button'].map(selector => {
      const button = document.querySelector(selector).getBoundingClientRect();
      const element = document.querySelector(selector + ' svg');
      const icon = element.getBoundingClientRect();
      const frame = document.querySelector(selector + ' .yt-cinema-icon').getBoundingClientRect();
      const style = getComputedStyle(element);
      return { selector, width: icon.width, height: icon.height,
        cssWidth: style.width, cssHeight: style.height, cssMinWidth: style.minWidth, cssMaxWidth: style.maxWidth,
        cssMinHeight: style.minHeight, cssMaxHeight: style.maxHeight, padding: style.padding, margin: style.margin,
        cssTransform: style.transform, position: style.position, boxSizing: style.boxSizing,
        frame: frame.toJSON(), svg: element.outerHTML.slice(0,350),
        buttonWidth: button.width, buttonHeight: button.height,
        dx: (icon.left + icon.width / 2) - (button.left + button.width / 2),
        dy: (icon.top + icon.height / 2) - (button.top + button.height / 2) };
    }));`));
  for (const icon of icons) {
    assert.equal(icon.width, 24, `Wrong icon width: ${JSON.stringify(icon)}`);
    assert.equal(icon.height, 24, `Wrong icon height: ${JSON.stringify(icon)}`);
    assert(Math.abs(icon.dx) < 1 && Math.abs(icon.dy) < 1, `${icon.selector} is off center: ${JSON.stringify(icon)}`);
  }
}

async function checkFixture(bidi, context) {
  let s = await state(bidi, context);
  assert.equal(s.cinema, false);
  assert.equal(s.theater, false);
  assert.equal(s.width, 640);
  assert.equal(s.chatHidden, true);
  assert.equal(s.cinemaLabel, "Cinema mode");

  s = await state(bidi, context, `document.querySelector('.ytp-size-button').click();`);
  assert.equal(s.theater, true);
  assert.equal(s.cinema, false);
  assert.equal(s.width, 900);
  assert.notEqual(s.overflow, "hidden");
  console.log("Original YouTube theater mode is independent from cinema mode.");

  await clickPlayerControl(bidi, context, "#yt-cinema-mode-button");
  s = await state(bidi, context);
  assert.equal(s.cinema, true);
  assert.equal(s.theater, true);
  assert.equal(s.width, 1200);
  assert.equal(s.height, 800);
  assert.equal(s.x, 0);
  assert.equal(s.y, 0);
  assert.equal(s.playerOnTop, true);
  assert.equal(s.objectFit, "contain");
  assert.equal(s.chatHidden, false);
  assert.equal(s.cinemaLabel, "Exit cinema mode");
  assert.equal(s.chatLabel, "Show live chat");
  await checkIconsCentered(bidi, context);
  console.log("Both player icons are the same size and centered in their buttons.");

  await clickPlayerControl(bidi, context, "#yt-cinema-chat-button");
  s = await state(bidi, context);
  assert.equal(s.showingChat, true);
  assert.equal(s.width, 840);
  assert.equal(s.chatX, 840);
  assert.equal(s.chatWidth, 360);
  assert.equal(s.chatHeight, 800);
  assert.equal(s.chatOnTop, true);
  assert.equal(s.chatLabel, "Hide live chat");
  console.log("Cinema mode shows the original chat alongside the player.");

  await bidi.send("browsingContext.setViewport", { context, viewport: { width: 500, height: 900 } });
  s = await state(bidi, context);
  assert.equal(s.width + s.chatWidth, 500);
  assert.equal(s.height, 900);
  assert(s.width > 0 && s.chatWidth > 0);
  await bidi.send("browsingContext.setViewport", { context, viewport: { width: 1200, height: 800 } });
  console.log("Cinema and chat adapt to a narrow browser window.");

  s = await state(bidi, context, `document.querySelector('#yt-cinema-chat-button').click();`);
  assert.equal(s.showingChat, false);
  assert.equal(s.width, 1200);

  s = await state(bidi, context, `
    const chat = document.querySelector('#chat');
    chat.setAttribute('collapsed', ''); chat.setAttribute('hide-chat-frame', '');`);
  assert.equal(s.chatHidden, false);
  s = await state(bidi, context, `document.querySelector('#yt-cinema-chat-button').click();`);
  assert.equal(s.showingChat, true);
  assert.equal(s.chatWidth, 360);
  const collapsed = await evaluate(bidi, context, `return document.querySelector('#chat').hasAttribute('collapsed');`);
  assert.equal(collapsed, false);
  console.log("A previously collapsed native chat opens from the cinema control.");

  s = await state(bidi, context, `
    document.dispatchEvent(new Event('yt-navigate-start'));
    const oldWatch = document.querySelector('ytd-watch-flexy');
    const newWatch = oldWatch.cloneNode(true);
    newWatch.querySelector('#yt-cinema-mode-button')?.remove();
    newWatch.querySelector('#yt-cinema-chat-button')?.remove();
    const newChat = newWatch.querySelector('#chat');
    newChat.setAttribute('collapsed', ''); newChat.setAttribute('hide-chat-frame', '');
    newWatch.querySelector('.ytp-size-button').addEventListener('click', () => newWatch.toggleAttribute('theater'));
    newWatch.querySelector('#native-show-chat').addEventListener('click', () => {
      newChat.removeAttribute('collapsed'); newChat.removeAttribute('hide-chat-frame');
    });
    oldWatch.replaceWith(newWatch);
    history.pushState({}, '', '/watch?v=another-stream');
    document.dispatchEvent(new Event('yt-navigate-finish'));`);
  assert.equal(s.cinema, true);
  assert.equal(s.showingChat, true);
  assert.equal(s.chatWidth, 360);
  assert.equal(s.cinemaCount, 1);
  assert.equal(s.chatCount, 1);
  assert.equal(await evaluate(bidi, context, `return document.querySelector('#chat').hasAttribute('collapsed');`), false);
  console.log("Cinema and the chosen chat state carry over to another stream.");

  s = await state(bidi, context, `document.querySelector('#chat').setAttribute('collapsed', '');`);
  assert.equal(s.showingChat, false);
  assert.equal(s.width, 1200);
  console.log("Closing YouTube's chat also restores the full-width player.");

  s = await state(bidi, context, `
    const chat = document.querySelector('#chat');
    chat.setAttribute('hide-chat-frame', '');
    chat.querySelector('#show-hide-button').remove();`);
  assert.equal(s.chatHidden, true);
  console.log("Streams with disabled chat do not show a nonfunctional chat button.");

  s = await state(bidi, context, `document.querySelector('ytd-watch-flexy').setAttribute('fullscreen', '');`);
  assert.equal(s.cinema, false);
  s = await state(bidi, context, `document.querySelector('ytd-watch-flexy').removeAttribute('fullscreen');`);
  assert.equal(s.cinema, true);
  console.log("A simulated full-screen transition suspends and restores cinema mode.");

  s = await state(bidi, context, `document.querySelector('#yt-cinema-mode-button').click();`);
  assert.equal(s.cinema, false);
  assert.equal(s.theater, true);
  assert.equal(s.width, 900);
  assert.notEqual(s.overflow, "hidden");

  s = await state(bidi, context, `
    document.querySelector('#yt-cinema-mode-button').click();
    await new Promise(resolve => setTimeout(resolve, 100));
    document.querySelector('.ytp-size-button').click();`);
  assert.equal(s.cinema, false);
  assert.equal(s.theater, false);
  assert.equal(s.width, 640);
  assert.equal(s.cinemaCount, 1);
  assert.equal(s.chatCount, 1);
  console.log("Exiting cinema and using the native theater control restore YouTube's layouts.");

  s = await state(bidi, context, `
    document.dispatchEvent(new Event('yt-navigate-start'));
    history.pushState({}, '', '/');
    document.dispatchEvent(new Event('yt-navigate-finish'));`);
  assert.equal(s.cinema, false);
  assert.notEqual(s.overflow, "hidden");
  console.log("Leaving the watch page removes the cinema layout.");
}

async function checkLive(bidi) {
  const tree = await bidi.send("browsingContext.getTree");
  const context = tree.contexts[0].context;
  await bidi.send("browsingContext.setViewport", { context, viewport: { width: 1200, height: 800 } });
  await bidi.send("browsingContext.navigate", {
    context,
    url: process.env.YT_CINEMA_TEST_URL || "https://www.youtube.com/watch?v=N2HrNQxH7f8",
    wait: "complete",
  });

  let ready = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    ready = await evaluate(bidi, context, `
      const watch = document.querySelector('ytd-watch-flexy:not([hidden])');
      const frame = watch?.querySelector('#chatframe');
      return Boolean(watch?.querySelector('#yt-cinema-mode-button') && frame?.contentDocument?.URL.includes('/live_chat'));
    `);
    if (ready) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 1500));
      ready = await evaluate(bidi, context, `return Boolean(document.querySelector('#yt-cinema-mode-button') && document.querySelector('#chatframe')?.contentDocument?.URL.includes('/live_chat'));`);
      if (ready) break;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 1000));
  }
  assert(ready, "Live player or native live chat did not load");

  let s = await state(bidi, context, `
    const watch = document.querySelector('ytd-watch-flexy:not([hidden])');
    if (!watch.hasAttribute('theater')) watch.querySelector('.ytp-size-button').click();`);
  assert.equal(s.theater, true);
  assert.equal(s.cinema, false);
  assert.notEqual(s.position, "fixed");
  console.log("On YouTube, the original theater button still uses YouTube's layout.");

  // Exercise the harder case: the viewer had already closed YouTube's chat.
  const closed = await evaluate(bidi, context, `
    for (let attempt = 0; attempt < 20; attempt++) {
      const chat = document.querySelector('ytd-live-chat-frame#chat');
      if (chat?.hasAttribute('collapsed')) return true;
      const close = chat?.querySelector('iframe')?.contentDocument?.querySelector('button[aria-label="Close"]');
      if (close) close.click();
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    return false;`);
  assert.equal(closed, true);

  await clickPlayerControl(bidi, context, "#yt-cinema-mode-button");
  s = await state(bidi, context);
  assert.equal(s.cinema, true);
  assert.equal(s.width, 1200);
  assert.equal(s.chatHidden, false);
  assert.equal(s.playerOnTop, true);
  if (process.env.YT_CINEMA_SCREENSHOT === "1") {
    const screenshot = await bidi.send("browsingContext.captureScreenshot", { context });
    await writeFile(resolve("tests/cinema-icons.png"), Buffer.from(screenshot.data, "base64"));
  }
  await checkIconsCentered(bidi, context);

  await clickPlayerControl(bidi, context, "#yt-cinema-chat-button");
  s = await state(bidi, context);
  assert.equal(s.showingChat, true);
  assert.equal(s.width, 840);
  assert.equal(s.chatX, 840);
  assert.equal(s.chatWidth, 360);
  assert.equal(s.chatHeight, 800);
  assert.equal(s.chatOnTop, true);
  if (process.env.YT_CINEMA_SCREENSHOT === "1") {
    const screenshot = await bidi.send("browsingContext.captureScreenshot", { context });
    await writeFile(resolve("tests/cinema-controls.png"), Buffer.from(screenshot.data, "base64"));
  }
  const chatLoaded = await evaluate(bidi, context, `
    await new Promise(resolve => setTimeout(resolve, 2000));
    const chat = document.querySelector('ytd-live-chat-frame#chat');
    const frame = chat.querySelector('iframe');
    return Boolean(!chat.hasAttribute('collapsed') && frame.contentDocument?.URL.includes('/live_chat') &&
      frame.contentDocument?.body?.innerText.length > 0);`);
  assert.equal(chatLoaded, true);
  console.log("The cinema button reopened and displayed YouTube's real live chat beside the player.");

  const playback = JSON.parse(await evaluate(bidi, context, `
    const video = document.querySelector('#movie_player video');
    const before = video.currentTime;
    if (video.paused) document.querySelector('#movie_player .ytp-large-play-button')?.click();
    await new Promise(resolve => setTimeout(resolve, 4500));
    return JSON.stringify({ paused: video.paused, advancing: video.currentTime > before, videoWidth: video.videoWidth });`, true));
  assert.equal(playback.paused, false);
  assert.equal(playback.advancing, true);
  assert(playback.videoWidth > 0);
  if (process.env.YT_CINEMA_SCREENSHOT === "1") {
    const screenshot = await bidi.send("browsingContext.captureScreenshot", { context });
    await writeFile(resolve("tests/cinema-live.png"), Buffer.from(screenshot.data, "base64"));
  }
  console.log("The real live stream plays while chat is visible.");

  s = await state(bidi, context, `document.querySelector('#yt-cinema-chat-button').click();`);
  assert.equal(s.showingChat, false);
  assert.equal(s.width, 1200);
  s = await state(bidi, context, `document.querySelector('#yt-cinema-chat-button').click();`);
  assert.equal(s.showingChat, true);

  s = await state(bidi, context, `
    document.querySelector('#chatframe').contentDocument.querySelector('button[aria-label="Close"]').click();`);
  assert.equal(s.showingChat, false);
  assert.equal(s.width, 1200);
  console.log("Both the extension's toggle and YouTube's native close button hide chat.");

  s = await state(bidi, context, `document.querySelector('.ytp-size-button').click();`);
  assert.equal(s.cinema, false);
  assert.equal(s.theater, false);
  assert.notEqual(s.position, "fixed");
  console.log("The native theater button exits cinema and restores the normal page.");
}

let browser;
try {
  browser = await launch();
  for (const path of [signedBase, updateXpi].filter(Boolean)) {
    const result = await browser.bidi.send("webExtension.install", {
      extensionData: { type: "archivePath", path }, "moz:permanent": true,
    });
    assert.equal(result.extension, addonId);
  }
  console.log(signedBase
    ? `Upgraded the same add-on to ${manifest.version} in an isolated Firefox profile.`
    : `Installed version ${manifest.version} in an isolated Firefox profile.`);
  let context = await useFixture(browser.bidi);
  await checkFixture(browser.bidi, context);

  await close(browser);
  browser = null;
  const extensions = JSON.parse(await readFile(join(profile, "extensions.json"), "utf8"));
  const record = extensions.addons.find((addon) => addon.id === addonId);
  assert(record && record.active && record.version === manifest.version && !record.temporarilyInstalled);
  browser = await launch();
  context = await useFixture(browser.bidi);
  const restarted = await state(browser.bidi, context);
  assert.equal(restarted.cinemaLabel, "Cinema mode");
  assert.equal(restarted.cinema, false);
  console.log("The upgraded add-on remains active after Firefox restarts.");

  if (process.env.YT_CINEMA_LIVE === "1") {
    await close(browser);
    browser = await launch();
    await checkLive(browser.bidi);
  }
} finally {
  if (browser) await close(browser);
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
