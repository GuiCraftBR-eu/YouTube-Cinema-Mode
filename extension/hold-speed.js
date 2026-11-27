(() => {
  "use strict";

  const minSpeed = 0.25;
  const maxSpeed = 4;
  const speedStep = 0.25;
  const trackpadThreshold = 40;
  const interactiveSelector = [
    "button", "a", "input", "select", "textarea", "[contenteditable='true']",
    "[role='button']", "[role='slider']", ".ytp-chrome-top", ".ytp-chrome-bottom",
    ".ytp-progress-bar-container", ".ytp-contextmenu", ".ytp-popup", ".ytp-ce-element"
  ].join(",");

  let hold = null;

  function beginHold(event) {
    if (event.pointerType !== "mouse" || event.button !== 0 || !event.isPrimary ||
        !(event.target instanceof Element) || event.target.closest(interactiveSelector)) return;

    const player = event.target.closest("#movie_player");
    const video = player?.querySelector("video.html5-main-video");
    if (!player || !video || video.paused || player.classList.contains("ad-showing")) return;

    hold = {
      pointerId: event.pointerId,
      player,
      video,
      previousRate: video.playbackRate,
      appliedRate: null,
      accumulatedDelta: 0,
      label: null,
      previousLabel: "",
      appliedLabel: "",
      fallback: null
    };
  }

  function youtubeHoldIsActive(player) {
    const overlay = player.querySelector(".ytp-speedmaster-overlay");
    if (!overlay) return false;
    const style = getComputedStyle(overlay);
    return style.display !== "none" && style.visibility !== "hidden";
  }

  function directionForWheel(event) {
    if (event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL || Math.abs(event.deltaY) >= trackpadThreshold) {
      hold.accumulatedDelta = 0;
      return Math.sign(event.deltaY);
    }

    if (hold.accumulatedDelta * event.deltaY < 0) hold.accumulatedDelta = 0;
    hold.accumulatedDelta += event.deltaY;
    if (Math.abs(hold.accumulatedDelta) < trackpadThreshold) return 0;
    const direction = Math.sign(hold.accumulatedDelta);
    hold.accumulatedDelta = 0;
    return direction;
  }

  function showSpeed(rate) {
    const text = `${Number(rate.toFixed(2))}x`;
    const label = hold.player.querySelector(".ytp-speedmaster-label");
    if (label) {
      if (hold.label !== label) {
        hold.label = label;
        hold.previousLabel = label.textContent;
      }
      hold.appliedLabel = text;
      label.textContent = text;
      return;
    }

    if (!hold.fallback) {
      hold.fallback = document.createElement("div");
      hold.fallback.className = "yt-cinema-speed-feedback";
      hold.fallback.setAttribute("role", "status");
      hold.player.append(hold.fallback);
      hold.player.classList.add("yt-cinema-custom-speed");
    }
    hold.fallback.textContent = text;
  }

  function onWheel(event) {
    if (!hold || !event.deltaY || event.ctrlKey || event.metaKey || event.altKey ||
        !hold.player.isConnected || !hold.video.isConnected || hold.video.paused ||
        hold.player.classList.contains("ad-showing") ||
        !(event.target instanceof Element) || !hold.player.contains(event.target) ||
        !youtubeHoldIsActive(hold.player)) return;

    event.preventDefault();
    event.stopPropagation();
    const direction = directionForWheel(event);
    if (!direction) return;

    const rate = Math.min(maxSpeed, Math.max(minSpeed,
      Math.round((hold.video.playbackRate - direction * speedStep) / speedStep) * speedStep));
    try {
      hold.video.playbackRate = rate;
      hold.appliedRate = rate;
      showSpeed(rate);
    } catch {
      // Some videos or browser configurations may refuse a playback rate.
    }
  }

  function finishHold(immediate = false) {
    if (!hold) return;
    const finished = hold;
    hold = null;

    if (finished.label?.isConnected && finished.label.textContent === finished.appliedLabel) {
      finished.label.textContent = finished.previousLabel;
    }
    finished.fallback?.remove();
    finished.player.classList.remove("yt-cinema-custom-speed");

    if (finished.appliedRate === null) return;
    const restoreIfNeeded = () => {
      // YouTube normally restores this itself; cover a lost mouse-up as well.
      if (!hold && finished.video.isConnected && finished.video.playbackRate === finished.appliedRate) {
        finished.video.playbackRate = finished.previousRate;
      }
    };
    if (immediate) restoreIfNeeded();
    else setTimeout(restoreIfNeeded, 0);
  }

  document.addEventListener("pointerdown", beginHold, true);
  document.addEventListener("pointerup", (event) => {
    if (hold && event.pointerId === hold.pointerId) finishHold();
  }, true);
  document.addEventListener("pointercancel", (event) => {
    if (hold && event.pointerId === hold.pointerId) finishHold(true);
  }, true);
  document.addEventListener("wheel", onWheel, { capture: true, passive: false });
  document.addEventListener("yt-navigate-start", () => finishHold(true));
  window.addEventListener("blur", () => finishHold(true));
})();
