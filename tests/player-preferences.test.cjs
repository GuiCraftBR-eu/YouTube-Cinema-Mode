const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

const origin = "https://www.youtube.com";
const channel = "yt-cinema-preferences";

test("resolution and original audio apply without a media source or companion", () => {
  const location = { origin, href: `${origin}/watch?v=aqz-KE-bpKQ` };
  const handlers = new Map();
  const window = { addEventListener: (event, fn) => handlers.set(event, fn), postMessage() {} };
  const original = { id: "original", isOriginal: true };
  const dub = { id: "dub" };
  const qualityChanges = [];
  const player = {
    classList: { contains: () => false },
    id: "aqz-KE-bpKQ",
    level: "hd720",
    levels: ["hd720", "hd1440"],
    audio: dub,
    getPlayerResponse() { return { videoDetails: { videoId: this.id } }; },
    getAvailableQualityLevels() { return this.levels; },
    getPlaybackQuality() { return this.level; },
    setPlaybackQualityRange(min, max) {
      assert.equal(min, max);
      qualityChanges.push(min);
      this.level = min;
    },
    getAvailableAudioTracks: () => [dub, original],
    getAudioTrack() { return this.audio; },
    setAudioTrack(track) { this.audio = track; },
  };
  const document = {
    querySelector: () => player,
    addEventListener: (event, fn) => handlers.set(event, fn),
  };
  const stored = new Map();
  let now = 10000;
  let tick;
  vm.runInNewContext(fs.readFileSync("extension/player-preferences.js", "utf8"), {
    window, document, location, URL, atob, Date: { now: () => now },
    sessionStorage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) },
    setInterval(fn) { tick = fn; },
  });
  assert.equal(player.audio, original);

  const chooseDefault = resolution => handlers.get("message")({
    source: window, origin, data: { channel, type: "set-resolution", resolution },
  });
  chooseDefault(2160);
  assert.deepEqual(qualityChanges, ["hd1440"], "4K falls back to the video's available maximum");

  handlers.get("click")({ target: { closest: () => ({ querySelector: () => ({ textContent: "720p" }) }) } });
  player.level = "hd720";
  now += 6000;
  tick();
  assert.deepEqual(qualityChanges, ["hd1440"], "the video's manual preference takes priority");
  player.level = "large";
  tick();
  now += 2000;
  tick();
  assert.equal(qualityChanges.at(-1), "hd720", "manual quality is restored after a player fallback");

  player.id = "wC-8eQFHOxk";
  player.levels.push("hd2160");
  location.href = `${origin}/watch?v=${player.id}`;
  handlers.get("yt-navigate-finish")();
  assert.equal(player.level, "hd2160", "the next video uses the default again");
  chooseDefault(0);
  assert.equal(player.level, "auto");
});

test("the content script reads and updates the existing saved resolution", async () => {
  const handlers = new Map();
  const resolutions = [];
  const window = {
    addEventListener: (event, fn) => handlers.set(event, fn),
    postMessage(message) { resolutions.push(message.resolution); },
  };
  const browser = { storage: {
    local: { get: async () => ({ preferredResolution: 720 }) },
    onChanged: { addListener: fn => handlers.set("storage", fn) },
  } };
  vm.runInNewContext(fs.readFileSync("extension/player-preferences-content.js", "utf8"), { window, browser, location: { origin } });
  await Promise.resolve();
  handlers.get("message")({ source: window, origin, data: { channel, type: "request-resolution" } });
  handlers.get("storage")({ preferredResolution: { newValue: 1440 } }, "local");
  assert.deepEqual(resolutions, [720, 720, 1440]);
});
