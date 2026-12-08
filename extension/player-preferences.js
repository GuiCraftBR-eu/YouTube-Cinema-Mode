(() => {
  "use strict";

  const channel = "yt-cinema-preferences";
  const qualityStorageKey = "yt-cinema-manual-quality";
  const levelHeights = { tiny: 144, small: 240, medium: 360, large: 480, hd720: 720,
    hd1080: 1080, hd1440: 1440, hd2160: 2160, hd2880: 2880, hd4320: 4320, highres: 4320 };
  const resolutions = new Set(Object.values(levelHeights));
  let defaultResolution = 0;
  let defaultTarget = null;
  let manualQuality = null;
  let lastQualityRestore = -Infinity;
  let qualityMismatchSince = null;
  let lastAudioSelection;

  function watchVideoId() {
    const url = new URL(location.href);
    const id = url.searchParams.get("v");
    return url.pathname === "/watch" && /^[A-Za-z0-9_-]{11}$/.test(id || "") ? id : null;
  }

  function heightFromLabel(label) {
    return Number(/^\s*(\d{3,4})p/i.exec(label || "")?.[1]) || null;
  }

  try {
    const saved = JSON.parse(sessionStorage.getItem(qualityStorageKey));
    if (saved?.videoId === watchVideoId() && (saved.height === 0 || resolutions.has(saved.height))) {
      manualQuality = saved;
    }
  } catch (_) { /* Tab storage can be unavailable. */ }

  function rememberQuality(event) {
    const item = event.target?.closest?.("#movie_player .ytp-quality-menu .ytp-menuitem");
    const videoId = watchVideoId();
    if (!item || !videoId) return;
    const label = item.querySelector(".ytp-menuitem-label")?.textContent || item.textContent;
    const height = heightFromLabel(label);
    // Choosing Auto in YouTube also overrides the extension's default for this video.
    manualQuality = { videoId, height: resolutions.has(height) ? height : 0 };
    defaultTarget = null;
    lastQualityRestore = Date.now();
    qualityMismatchSince = null;
    try {
      sessionStorage.setItem(qualityStorageKey, JSON.stringify(manualQuality));
    } catch (_) { /* Keep the preference in memory if tab storage is unavailable. */ }
  }

  function syncPlaybackQuality(player, videoId, formats) {
    if (typeof player.setPlaybackQualityRange !== "function") return;
    const override = manualQuality?.videoId === videoId ? manualQuality : null;
    const resolution = override?.height ?? defaultResolution;
    if (!resolution) {
      const release = defaultTarget?.player === player && defaultTarget.videoId === videoId;
      defaultTarget = null;
      qualityMismatchSince = null;
      if (release) {
        player.setPlaybackQualityRange("auto", "auto");
        player.setPlaybackQuality?.("auto");
      }
      return;
    }

    const levels = player.getAvailableQualityLevels?.() || [];
    const choices = levels.map(level => {
      const format = formats.find(item => item.quality === level && item.qualityLabel);
      return { level, height: heightFromLabel(format?.qualityLabel) || levelHeights[level] };
    }).filter(choice => choice.height > 0).sort((a, b) => b.height - a.height);
    const target = override
      ? choices.find(choice => choice.height === resolution)
      : choices.find(choice => choice.height <= resolution) || choices.at(-1);
    if (!target) {
      qualityMismatchSince = null;
      return;
    }

    const { level, height } = target;
    const newDefault = !override && (defaultTarget?.player !== player || defaultTarget.videoId !== videoId ||
      defaultTarget.level !== level || defaultTarget.height !== height);
    const currentQuality = player.getPlaybackQuality?.();
    const videoFormat = player.getVideoStats?.()?.fmt;
    const format = formats.find(item => String(item.itag) === String(videoFormat));
    const streamHeight = heightFromLabel(format?.qualityLabel);
    const settingMismatch = currentQuality && currentQuality !== "unknown" && currentQuality !== level;
    const streamMismatch = streamHeight && streamHeight !== height;
    if (!newDefault && !settingMismatch && !streamMismatch) {
      qualityMismatchSince = null;
      return;
    }

    const now = Date.now();
    qualityMismatchSince ??= now;
    // Let YouTube finish a quality change before attempting to restore it.
    if (newDefault || (now - qualityMismatchSince >= 1500 && now - lastQualityRestore >= 5000)) {
      lastQualityRestore = now;
      if (newDefault) defaultTarget = { player, videoId, level, height };
      player.setPlaybackQualityRange(level, level);
      player.setPlaybackQuality?.(level);
    }
  }

  function isOriginalAudio(track) {
    if (track?.isOriginal === true) return true;
    const encoded = String(track?.id || "").split(";")[1];
    if (!encoded) return false;
    try {
      return atob(encoded.replace(/-/g, "+").replace(/_/g, "/")).includes("acont\x12\x08original");
    } catch (_) { return false; }
  }

  function selectOriginalAudio(player, videoId) {
    if (typeof player.getAvailableAudioTracks !== "function" || typeof player.setAudioTrack !== "function") return true;
    if (isOriginalAudio(player.getAudioTrack?.())) return true;
    const original = (player.getAvailableAudioTracks() || []).find(isOriginalAudio);
    if (!original) return true;

    const now = Date.now();
    if (lastAudioSelection?.player !== player || lastAudioSelection.videoId !== videoId || now - lastAudioSelection.time >= 3000) {
      lastAudioSelection = { player, videoId, time: now };
      player.setAudioTrack(original);
    }
    return false;
  }

  function syncPreferences() {
    const id = watchVideoId();
    if (!id) return;
    const player = document.querySelector("ytd-watch-flexy:not([hidden]) #movie_player") || document.querySelector("#movie_player");
    if (!player || player.classList.contains("ad-showing")) return;

    try {
      const playerResponse = player.getPlayerResponse?.();
      const playingId = player.getVideoData?.()?.video_id || playerResponse?.videoDetails?.videoId;
      if (playingId !== id) return;
      const response = [playerResponse, window.ytInitialPlayerResponse].find(item => item?.videoDetails?.videoId === id);
      const formats = response?.streamingData?.adaptiveFormats || [];
      if (selectOriginalAudio(player, id)) syncPlaybackQuality(player, id, formats);
    } catch (_) { /* YouTube can replace the player during navigation. */ }
  }

  document.addEventListener("click", rememberQuality, true);
  document.addEventListener("keydown", event => {
    if (!event.repeat && (event.key === "Enter" || event.key === " ")) rememberQuality(event);
  }, true);
  window.addEventListener("message", event => {
    const data = event.data;
    if (event.source !== window || event.origin !== location.origin || data?.channel !== channel ||
        data.type !== "set-resolution") return;
    const resolution = data.resolution;
    if (resolution === 0 || (resolutions.has(resolution) && resolution <= 2160)) {
      defaultResolution = resolution;
      syncPreferences();
    }
  });
  for (const event of ["yt-navigate-finish", "yt-page-data-updated", "loadedmetadata"]) {
    document.addEventListener(event, syncPreferences, true);
  }
  setInterval(syncPreferences, 1000);
  window.postMessage({ channel, type: "request-resolution" }, location.origin);
  syncPreferences();
})();
