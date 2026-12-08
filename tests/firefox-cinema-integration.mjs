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
  .ytp-button { width: 48px; height: 40px; position: relative; color: white; background: #333; border: 0; overflow: hidden; }
  .ytp-ce-hide-button-container { display: none; position: absolute; z-index: 60; top: 12px; right: 12px; }
  .ytp-ce-hide-button-container.ytp-ce-element-show { display: block; }
  #native-end-screen-toggle { width: 64px; height: 24px; }
  segmented-like-dislike-button-view-model { display: inline-flex; }
  yt-light-shape { position: absolute; background: rgba(255,255,255,0.05); }
  #chat { display: flex; width: 330px; height: 500px; }
  #chat[hide-chat-frame] { display: none; }
  #chatframe { width: 100%; height: 100%; }
</style></head><body><ytd-app><div id="masthead-container"><input id="fixture-search" aria-label="Search"></div><ytd-watch-flexy video-id="aqz-KE-bpKQ">
  <ytd-player id="ytd-player"><div id="container"><div id="movie_player">
  <div class="html5-video-container"><video class="html5-main-video"></video></div>
  <div class="ytp-ce-hide-button-container"><button id="native-end-screen-toggle">Hide</button></div>
  <div class="ytp-right-controls"><button class="ytp-size-button ytp-button">Theater</button>
  <button class="ytp-fullscreen-button ytp-button">Full</button></div></div></div></ytd-player>
  <div id="columns"><ytd-watch-metadata video-id="aqz-KE-bpKQ">
    <h1>A cinema test video</h1>
    <segmented-like-dislike-button-view-model>
      <like-button-view-model><button id="native-like" aria-pressed="false"><span id="native-like-count">120</span></button></like-button-view-model>
      <dislike-button-view-model><button id="native-dislike" aria-pressed="false">Dislike</button></dislike-button-view-model>
      <yt-light-shape aria-hidden="true"></yt-light-shape>
    </segmented-like-dislike-button-view-model>
  </ytd-watch-metadata><div id="chat-container"><ytd-live-chat-frame id="chat">
    <iframe id="chatframe" srcdoc="&lt;!doctype html&gt;&lt;body&gt;Live chat fixture&lt;/body&gt;"></iframe>
    <div id="show-hide-button"><button id="native-show-chat">Show chat</button></div>
  </ytd-live-chat-frame></div></div></ytd-watch-flexy></ytd-app>
  <script>
    document.querySelector('.ytp-size-button').addEventListener('click', () => {
      document.querySelector('ytd-watch-flexy').toggleAttribute('theater');
    });
    document.querySelector('#native-end-screen-toggle').addEventListener('click', ({ currentTarget: button }) => {
      button.textContent = button.textContent === 'Hide' ? 'Show' : 'Hide';
    });
    document.querySelector('#native-show-chat').addEventListener('click', () => {
      const chat = document.querySelector('#chat');
      chat.removeAttribute('collapsed'); chat.removeAttribute('hide-chat-frame');
    });
    document.querySelector('ytd-watch-metadata').addEventListener('click', event => {
      const like = document.querySelector('like-button-view-model button');
      const dislike = document.querySelector('dislike-button-view-model button');
      const button = event.target.closest('button');
      if (button !== like && button !== dislike) return;
      setTimeout(() => {
        const selected = button.getAttribute('aria-pressed') !== 'true';
        like.setAttribute('aria-pressed', String(button === like && selected));
        dislike.setAttribute('aria-pressed', String(button === dislike && selected));
        document.querySelector('#native-like-count').firstChild.data = button === like && selected ? '121' : '120';
      }, 80);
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
    context, url: "https://www.youtube.com/watch?v=aqz-KE-bpKQ", wait: "complete",
  });
  return context;
}

const stateExpression = `
  const player = document.querySelector('#ytd-player');
  const rect = player.getBoundingClientRect();
  const chat = document.querySelector('ytd-live-chat-frame#chat');
  const chatRect = chat?.getBoundingClientRect();
  const cinemaButton = document.querySelector('#yt-cinema-mode-button');
  const tooltip = cinemaButton?.querySelector('.yt-cinema-button-tooltip');
  const chatButton = document.querySelector('#yt-cinema-chat-button');
  const video = document.querySelector('#movie_player video');
  const details = player.querySelector('.yt-cinema-details');
  const reactions = document.querySelector('[data-yt-cinema-reactions]');
  const nativeReactions = document.querySelector('ytd-watch-metadata segmented-like-dislike-button-view-model');
  const reactionDecoration = nativeReactions?.querySelector('yt-light-shape');
  const like = reactions?.querySelector('#native-like');
  const dislike = reactions?.querySelector('#native-dislike');
  const likeCount = like?.querySelector('#native-like-count');
  const likeRect = like?.getBoundingClientRect();
  const endScreenToggle = document.querySelector('#native-end-screen-toggle');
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
    shortcut: cinemaButton?.getAttribute('aria-keyshortcuts'),
    cinemaTooltip: tooltip && {
      label: tooltip.querySelector('span').textContent,
      key: tooltip.querySelector('kbd').textContent,
      visibility: getComputedStyle(tooltip).visibility,
      aboveButton: getComputedStyle(cinemaButton).overflow === 'visible' &&
        tooltip.getBoundingClientRect().bottom < cinemaButton.getBoundingClientRect().top,
    },
    cinemaBrowserTooltip: cinemaButton?.hasAttribute('title'),
    videoTitle: details?.querySelector('.yt-cinema-title')?.textContent,
    detailsHidden: details?.hidden, titleStacked: details?.classList.contains('yt-cinema-title-stacked'),
    detailDisplay: details && getComputedStyle(details).display,
    detailOpacity: details && getComputedStyle(details).opacity,
    reactionPosition: nativeReactions && getComputedStyle(nativeReactions).position,
    nativeReactionsReused: Boolean(reactions && reactions === nativeReactions),
    reactionOpacity: reactions && getComputedStyle(reactions).opacity,
    reactionTop: reactions?.getBoundingClientRect().top,
    endScreenToggleBottom: endScreenToggle?.getBoundingClientRect().bottom,
    endScreenToggleLabel: endScreenToggle?.textContent,
    reactionBackgrounds: reactions && [reactions, ...reactions.querySelectorAll('button')].map(element => getComputedStyle(element).backgroundColor),
    reactionDecoration: reactionDecoration && getComputedStyle(reactionDecoration).display,
    likeOnTop: likeRect && like.contains(document.elementFromPoint(likeRect.x + likeRect.width / 2, likeRect.y + likeRect.height / 2)),
    likePressed: like?.getAttribute('aria-pressed'), dislikePressed: dislike?.getAttribute('aria-pressed'),
    likes: likeCount?.textContent, likeHidden: like?.hidden, countHidden: likeCount?.hidden,
    cinemaCount: document.querySelectorAll('#yt-cinema-mode-button').length,
    chatCount: document.querySelectorAll('#yt-cinema-chat-button').length
  });`;

async function state(bidi, context, before = "") {
  return JSON.parse(await evaluate(bidi, context, `{ ${before} } ${pause} ${stateExpression}`));
}

async function moveMouse(bidi, context, x, y, click = false) {
  const actions = [{ type: "pointerMove", x, y, duration: 50 }];
  if (click) actions.push({ type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 });
  await bidi.send("input.performActions", { context, actions: [{
    type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions,
  }] });
}

async function targetPlayerControl(bidi, context, selector, click) {
  await moveMouse(bidi, context, 200, 200);
  const target = JSON.parse(await evaluate(bidi, context, `
    await new Promise(resolve => setTimeout(resolve, 400));
    const button = document.querySelector(${JSON.stringify(selector)});
    const rect = button.getBoundingClientRect();
    const x = Math.round(rect.x + rect.width / 2);
    const y = Math.round(rect.y + rect.height / 2);
    return JSON.stringify({ x, y, width: rect.width, height: rect.height,
      onTop: Boolean(document.elementFromPoint(x, y)?.closest(${JSON.stringify(selector)})) });`));
  assert(target.width > 0 && target.height > 0 && target.onTop, `${selector} is not clickable: ${JSON.stringify(target)}`);
  await moveMouse(bidi, context, target.x, target.y, click);
}

async function clickPlayerControl(bidi, context, selector) {
  await targetPlayerControl(bidi, context, selector, true);
}

async function pressCinemaShortcut(bidi, context) {
  await bidi.send("input.performActions", { context, actions: [{
    type: "key", id: "keyboard",
    actions: [{ type: "keyDown", value: "z" }, { type: "keyUp", value: "z" }],
  }] });
}

async function checkJumpAheadShortcut(bidi, context) {
  await evaluate(bidi, context, `
    const player = document.querySelector('#movie_player');
    const jumpAhead = player.appendChild(document.createElement('button'));
    jumpAhead.id = 'native-jump';
    jumpAhead.textContent = 'Jump ahead';
    window.jumpCalls = [];
    window.jumps = 0;
    jumpAhead.addEventListener('click', () => window.jumps++);
    player.handleGlobalKeyDown = (...args) => {
      window.jumpCalls.push(args);
      if (!jumpAhead.hidden) jumpAhead.click();
    };
  `);
  const pressShiftRight = () => bidi.send("input.performActions", { context, actions: [{
    type: "key", id: "keyboard", actions: [
      { type: "keyDown", value: "\uE008" }, { type: "keyDown", value: "\uE014" },
      { type: "keyUp", value: "\uE014" }, { type: "keyUp", value: "\uE008" },
    ],
  }] });
  const readJumps = async () => JSON.parse(await evaluate(bidi, context,
    "return JSON.stringify({ calls: window.jumpCalls, jumps: window.jumps, mac: navigator.platform.startsWith('Mac') });"));
  await pressShiftRight();
  const first = await readJumps();
  assert.deepEqual(first.calls, [[39, false, !first.mac, first.mac, false, "ArrowRight", "ArrowRight", false]]);
  assert.equal(first.jumps, 1);

  await evaluate(bidi, context, `
    const input = document.querySelector('#fixture-search');
    input.value = 'Find a video';
    input.focus();
    input.setSelectionRange(0, 0);
  `);
  await pressShiftRight();
  assert.deepEqual(await readJumps(), first);
  assert.equal(await evaluate(bidi, context, "return document.querySelector('#fixture-search').selectionEnd;"), 1);

  await evaluate(bidi, context, `
    document.activeElement.blur();
    document.querySelector('#fixture-search').value = '';
    document.body.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'ArrowRight', shiftKey: true, repeat: true, cancelable: true, bubbles: true,
    }));
    document.querySelector('#native-jump').hidden = true;
  `);
  assert.deepEqual(await readJumps(), first);
  await pressShiftRight();
  assert.equal((await readJumps()).jumps, 1);
  assert.equal((await readJumps()).calls.length, 2);
  console.log("Shift+Right Arrow invokes one native Jump ahead action when available and preserves text selection.");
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
  assert.equal(s.shortcut, "Z");
  assert.equal(s.cinemaBrowserTooltip, false);
  assert.equal(s.cinemaTooltip.visibility, "hidden");
  await targetPlayerControl(bidi, context, "#yt-cinema-mode-button");
  assert.deepEqual((await state(bidi, context)).cinemaTooltip, {
    label: "Cinema mode", key: "Z", visibility: "visible", aboveButton: true,
  });
  await moveMouse(bidi, context, 200, 200);
  assert.equal((await state(bidi, context)).cinemaTooltip.visibility, "hidden");
  assert.equal(s.videoTitle, undefined);
  assert.equal(s.reactionPosition, "static");
  assert.notEqual(s.reactionDecoration, "none");

  await checkJumpAheadShortcut(bidi, context);

  await evaluate(bidi, context, `document.querySelector('#fixture-search').focus();`);
  await pressCinemaShortcut(bidi, context);
  assert.equal((await state(bidi, context)).cinema, false);
  assert.equal(await evaluate(bidi, context, `return document.querySelector('#fixture-search').value;`), "z");
  await evaluate(bidi, context, `document.activeElement.blur();`);
  await pressCinemaShortcut(bidi, context);
  assert.equal((await state(bidi, context)).cinema, true);
  s = await state(bidi, context, `
    for (const option of [{repeat: true}, {ctrlKey: true}, {isComposing: true}]) {
      document.body.dispatchEvent(new KeyboardEvent('keydown', {key: 'z', bubbles: true, ...option}));
    }
  `);
  assert.equal(s.cinema, true);
  await pressCinemaShortcut(bidi, context);
  assert.equal((await state(bidi, context)).cinema, false);
  console.log("Z toggles cinema mode and leaves text input and modified keystrokes alone.");

  s = await state(bidi, context, `document.querySelector('.ytp-size-button').click();`);
  assert.equal(s.theater, true);
  assert.equal(s.cinema, false);
  assert.equal(s.width, 900);
  assert.notEqual(s.overflow, "hidden");
  console.log("Original YouTube theater mode is independent from cinema mode.");

  await evaluate(bidi, context, `
    for (const button of document.querySelectorAll('.yt-cinema-button')) button.replaceWith(button.cloneNode(true));
  `);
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
  await targetPlayerControl(bidi, context, "#yt-cinema-mode-button");
  assert.deepEqual((await state(bidi, context)).cinemaTooltip, {
    label: "Exit cinema mode", key: "Z", visibility: "visible", aboveButton: true,
  });
  console.log("The cinema tooltip matches both button states and displays Z in its own key badge.");
  await checkIconsCentered(bidi, context);
  console.log("Both player icons are the same size and centered in their buttons.");

  s = await state(bidi, context, `document.querySelector('ytd-watch-flexy').setAttribute('theater', '');`);
  assert.equal(s.cinema, true);
  console.log("Rebuilt toolbar buttons accept mouse clicks and reapplying the current theater state leaves cinema active.");

  assert.equal(s.videoTitle, "A cinema test video");
  assert.equal(s.likes, "120");
  assert.equal(s.reactionPosition, "fixed");
  assert.equal(s.nativeReactionsReused, true);
  assert.deepEqual(s.reactionBackgrounds, Array(3).fill("rgba(0, 0, 0, 0)"));
  assert.equal(s.reactionDecoration, "none");
  assert.equal(s.detailDisplay, "block");
  assert.equal(s.detailOpacity, "1");
  assert.equal(s.reactionOpacity, "1");
  assert.equal(s.likeOnTop, true);

  s = await state(bidi, context, `document.querySelector('#movie_player').classList.add('ytp-autohide');`);
  assert.equal(s.detailOpacity, "0");
  assert.equal(s.reactionOpacity, "0");
  assert.equal(s.likeOnTop, false);
  s = await state(bidi, context, `document.querySelector('#movie_player').classList.remove('ytp-autohide');`);
  assert.equal(s.detailOpacity, "1");
  assert.equal(s.reactionOpacity, "1");
  assert.equal(s.likeOnTop, true);
  console.log("The title and transparent reaction buttons follow the player's visibility and hidden reactions let clicks through.");

  const normalReactionTop = s.reactionTop;
  s = await state(bidi, context, `document.querySelector('.ytp-ce-hide-button-container').classList.add('ytp-ce-element-show');`);
  assert(s.reactionTop > s.endScreenToggleBottom, "Reactions overlap the end-screen control");
  assert.equal(s.likeOnTop, true);
  await clickPlayerControl(bidi, context, "#native-end-screen-toggle");
  assert.equal((await state(bidi, context)).endScreenToggleLabel, "Show");
  await clickPlayerControl(bidi, context, "#native-end-screen-toggle");
  assert.equal((await state(bidi, context)).endScreenToggleLabel, "Hide");
  s = await state(bidi, context, `document.querySelector('.ytp-ce-hide-button-container').classList.remove('ytp-ce-element-show');`);
  assert.equal(s.reactionTop, normalReactionTop);
  console.log("The reactions move clear of the native Hide and Show controls and return after the end screen.");

  await clickPlayerControl(bidi, context, "[data-yt-cinema-reactions] #native-like");
  s = await state(bidi, context);
  assert.equal(s.likePressed, "true");
  assert.equal(s.likes, "121");
  await clickPlayerControl(bidi, context, "[data-yt-cinema-reactions] #native-dislike");
  s = await state(bidi, context);
  assert.equal(s.likePressed, "false");
  assert.equal(s.dislikePressed, "true");
  assert.equal(s.likes, "120");
  await clickPlayerControl(bidi, context, "[data-yt-cinema-reactions] #native-dislike");
  assert.equal((await state(bidi, context)).dislikePressed, "false");
  s = await state(bidi, context, `document.querySelector('#native-like-count').hidden = true;`);
  assert.equal(s.countHidden, true);
  assert.equal(s.likeHidden, false);
  await evaluate(bidi, context, `document.querySelector('#native-like-count').hidden = false;`);
  console.log("Cinema mode uses the original joined reaction control, including its vote state and displayed count.");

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
  assert.equal(s.titleStacked, true);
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
    const carriedTitle = document.querySelector('#movie_player > .yt-cinema-details').cloneNode(true);
    document.dispatchEvent(new Event('yt-navigate-start'));
    const oldWatch = document.querySelector('ytd-watch-flexy');
    const newWatch = oldWatch.cloneNode(true);
    newWatch.querySelector('#movie_player').append(carriedTitle);
    newWatch.setAttribute('video-id', 'wC-8eQFHOxk');
    newWatch.querySelector('#yt-cinema-mode-button')?.remove();
    newWatch.querySelector('#yt-cinema-chat-button')?.remove();
    const newChat = newWatch.querySelector('#chat');
    newChat.setAttribute('collapsed', ''); newChat.setAttribute('hide-chat-frame', '');
    newWatch.querySelector('.ytp-size-button').addEventListener('click', () => newWatch.toggleAttribute('theater'));
    newWatch.querySelector('#native-show-chat').addEventListener('click', () => {
      newChat.removeAttribute('collapsed'); newChat.removeAttribute('hide-chat-frame');
    });
    oldWatch.replaceWith(newWatch);
    history.pushState({}, '', '/watch?v=wC-8eQFHOxk');
    document.dispatchEvent(new Event('yt-navigate-finish'));`);
  assert.equal(s.cinema, true);
  assert.equal(s.showingChat, true);
  assert.equal(s.chatWidth, 360);
  assert.equal(s.cinemaCount, 1);
  assert.equal(s.chatCount, 1);
  assert.equal(s.detailsHidden, true);
  assert.equal(s.nativeReactionsReused, false);
  s = await state(bidi, context, `
    const metadata = document.querySelector('ytd-watch-metadata');
    metadata.setAttribute('video-id', 'wC-8eQFHOxk');
    metadata.querySelector('h1').textContent = 'The next stream';
    metadata.querySelector('#native-like-count').firstChild.data = '1.6K';
  `);
  assert.equal(s.videoTitle, "The next stream");
  assert.equal(s.likes, "1.6K");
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
  assert.equal(s.videoTitle, undefined);
  assert.equal(s.reactionPosition, "static");
  s = await state(bidi, context, `document.querySelector('ytd-watch-flexy').removeAttribute('fullscreen');`);
  assert.equal(s.cinema, true);
  console.log("A simulated full-screen transition suspends and restores cinema mode.");

  s = await state(bidi, context, `
    const titlePanel = document.querySelector('#movie_player > .yt-cinema-details');
    const copiedTitle = titlePanel.cloneNode(true);
    titlePanel.after(copiedTitle);
    document.querySelector('#yt-cinema-mode-button').click();
    document.querySelector('#movie_player').append(copiedTitle);
    window.copiedTitleDisplay = getComputedStyle(copiedTitle).display;
  `);
  assert.equal(s.cinema, false);
  assert.equal(s.theater, true);
  assert.equal(s.width, 900);
  assert.notEqual(s.overflow, "hidden");
  assert.equal(s.videoTitle, undefined, "A copied cinema title survived the return to YouTube theater mode");
  assert.equal(await evaluate(bidi, context, "return window.copiedTitleDisplay;"), "none");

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
