(() => {
  "use strict";

  const cinemaClass = "yt-cinema-active";
  const chatClass = "yt-cinema-chat-visible";
  const cinemaButtonId = "yt-cinema-mode-button";
  const chatButtonId = "yt-cinema-chat-button";
  const cinemaShortcut = "Z";
  const cinemaReactionsAttribute = "data-yt-cinema-reactions";

  let watchPage = null;
  let chatFrame = null;
  let watchObserver = null;
  let structureObserver = null;
  let chatObserver = null;
  let waitingObserver = null;
  let syncFrame = null;
  let resizeFrame = null;
  let cinemaRequested = false;
  let chatRequested = false;
  let pendingChatOpen = false;
  let cinemaDetails = null;

  function notifyPlayerOfResize() {
    if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
    // Let the browser apply the layout before YouTube measures its player.
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = null;
        window.dispatchEvent(new Event("resize"));
      });
    });
  }

  function scheduleSync() {
    if (syncFrame !== null) return;
    syncFrame = requestAnimationFrame(() => {
      syncFrame = null;
      updateLayout();
    });
  }

  function setRootState(cinemaActive, chatVisible) {
    const root = document.documentElement;
    if (!root) return;
    const changed = root.classList.contains(cinemaClass) !== cinemaActive ||
      root.classList.contains(chatClass) !== chatVisible;
    root.classList.toggle(cinemaClass, cinemaActive);
    root.classList.toggle(chatClass, chatVisible);
    if (changed) notifyPlayerOfResize();
  }

  function createIcon(paths) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "24");
    svg.setAttribute("height", "24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    for (const pathData of paths) {
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", pathData);
      svg.append(path);
    }
    return svg;
  }

  function createButton(id, icon) {
    const button = document.createElement("button");
    button.id = id;
    button.type = "button";
    button.className = "ytp-button yt-cinema-button";
    const iconFrame = document.createElement("span");
    iconFrame.className = "yt-cinema-icon";
    iconFrame.append(createIcon(icon));
    button.append(iconFrame);
    return button;
  }

  function createCinemaButton() {
    const frame = "M3 3h18a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z";
    const play = "M10 8v8l6-4Z";
    const button = createButton(cinemaButtonId, [
      `${frame}M3 5v14h18V5Z${play}`,
      `${frame}${play}`
    ]);
    button.querySelector("svg").setAttribute("fill-rule", "evenodd");
    button.setAttribute("aria-keyshortcuts", cinemaShortcut);

    const tooltip = document.createElement("span");
    tooltip.className = "yt-cinema-button-tooltip";
    tooltip.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    const shortcut = document.createElement("kbd");
    shortcut.textContent = cinemaShortcut;
    tooltip.append(label, shortcut);
    button.append(tooltip);
    return button;
  }

  function setButtonState(button, label, pressed) {
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", String(pressed));
  }

  function toggleCinema() {
    watchObserver?.takeRecords();
    cinemaRequested = !cinemaRequested;
    if (!cinemaRequested) {
      chatRequested = false;
      pendingChatOpen = false;
    }
    updateLayout();
  }

  function onPlayerControlClick(event) {
    const button = event.target instanceof Element ? event.target.closest("button.yt-cinema-button") : null;
    if (!button || event.button !== 0 || button.disabled || button.hidden ||
        (button.id !== cinemaButtonId && button.id !== chatButtonId) ||
        !watchPage?.querySelector("#movie_player")?.contains(button)) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    if (button.id === cinemaButtonId) {
      toggleCinema();
      return;
    }
    chatRequested = !chatRequested;
    pendingChatOpen = chatRequested;
    showNativeChatIfNeeded();
    updateLayout();
  }

  function jumpAhead(event, player) {
    const nativePlayer = player.wrappedJSObject;
    if (typeof nativePlayer?.handleGlobalKeyDown !== "function" || player.classList.contains("ad-showing")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat) return;

    // YouTube activates Jump ahead on keydown and checks for a chapter skip on keyup.
    const mac = navigator.platform.startsWith("Mac");
    nativePlayer.handleGlobalKeyDown(39, false, !mac, mac, false, "ArrowRight", "ArrowRight", false);
  }

  function onShortcut(event) {
    const isJumpShortcut = event.key === "ArrowRight" && event.shiftKey;
    const isCinemaShortcut = event.key?.toUpperCase() === cinemaShortcut && !event.shiftKey;
    if ((!isJumpShortcut && !isCinemaShortcut) || event.defaultPrevented || event.isComposing ||
        event.altKey || event.ctrlKey || event.metaKey || location.pathname !== "/watch") return;
    const player = watchPage?.querySelector("#movie_player");
    if (!player) return;
    if (event.composedPath().some(element => element instanceof HTMLElement && (element.isContentEditable ||
        element.matches("input, textarea, select, [role='textbox'], [role='searchbox'], [role='combobox']")))) return;
    if (isJumpShortcut) {
      jumpAhead(event, player);
      return;
    }

    if (event.repeat || document.fullscreenElement || watchPage.hasAttribute("fullscreen")) return;
    event.preventDefault();
    event.stopPropagation();
    toggleCinema();
  }

  function currentMetadata(metadata = watchPage?.querySelector("ytd-watch-metadata")) {
    if (!metadata || metadata.hidden) return null;
    const id = new URLSearchParams(location.search).get("v");
    const pageId = watchPage.getAttribute("video-id");
    const metadataId = metadata.getAttribute("video-id");
    if ((pageId && pageId !== id) || (metadataId && metadataId !== id)) return null;
    return metadata;
  }

  function createCinemaDetails(player) {
    const panel = document.createElement("div");
    panel.className = "yt-cinema-details";
    const title = document.createElement("p");
    title.className = "yt-cinema-title";
    panel.append(title);
    player.append(panel);
    return { panel, title, reactions: null, metadata: null, observer: new MutationObserver(scheduleSync) };
  }

  function removeCinemaDetails() {
    cinemaDetails?.observer.disconnect();
    cinemaDetails?.reactions?.removeAttribute(cinemaReactionsAttribute);
    cinemaDetails?.panel.remove();
    cinemaDetails = null;
  }

  function updateCinemaDetails(player, active) {
    // A rebuilt player can contain copies of the old title panel.
    for (const panel of player?.querySelectorAll(":scope > .yt-cinema-details") ?? []) {
      if (panel !== cinemaDetails?.panel) panel.remove();
    }
    if (!active) {
      removeCinemaDetails();
      return;
    }
    if (cinemaDetails?.panel.parentElement !== player) {
      removeCinemaDetails();
      cinemaDetails = createCinemaDetails(player);
    }
    const { panel, title, observer } = cinemaDetails;
    const watchMetadata = watchPage.querySelector("ytd-watch-metadata");
    if (watchMetadata !== cinemaDetails.metadata) {
      observer.disconnect();
      if (watchMetadata) observer.observe(watchMetadata, {
        subtree: true, characterData: true, attributes: true,
        attributeFilter: ["hidden", "video-id"]
      });
      cinemaDetails.metadata = watchMetadata;
    }

    const metadata = currentMetadata(watchMetadata);
    const text = metadata?.querySelector("h1")?.textContent.trim() || "";
    if (title.textContent !== text) title.textContent = text;
    title.hidden = !text;

    // Position the native group over the player without moving it out of YouTube's metadata tree.
    const reactions = metadata?.querySelector("segmented-like-dislike-button-view-model:not([hidden])") ||
      metadata?.querySelector("ytd-segmented-like-dislike-button-renderer:not([hidden])") || null;
    if (reactions !== cinemaDetails.reactions) {
      cinemaDetails.reactions?.removeAttribute(cinemaReactionsAttribute);
      reactions?.setAttribute(cinemaReactionsAttribute, "");
      cinemaDetails.reactions = reactions;
    }
    const reactionBox = reactions?.getBoundingClientRect();
    const reactionWidth = reactionBox?.width || 0;
    const stackTitle = reactionWidth && player.clientWidth - reactionWidth < 230;
    panel.classList.toggle("yt-cinema-title-stacked", Boolean(stackTitle));
    panel.style.setProperty("--yt-cinema-reaction-space", `${reactionWidth ? Math.ceil(reactionWidth + 16) : 0}px`);
    panel.style.setProperty("--yt-cinema-reaction-height", `${Math.ceil(reactionBox?.height || 0)}px`);
    panel.hidden = title.hidden && !reactions;
  }

  function hasUsableChat(chat) {
    // YouTube uses hide-chat-frame for both a collapsed chat and disabled chat.
    // A collapsed but available chat has its native "Show chat" button.
    return Boolean(chat && (!chat.hasAttribute("hide-chat-frame") ||
      chat.querySelector("#show-hide-button button")));
  }

  function showNativeChatIfNeeded() {
    if (!pendingChatOpen || !chatFrame || !hasUsableChat(chatFrame)) return;
    if (!chatFrame.hasAttribute("collapsed")) {
      pendingChatOpen = false;
      return;
    }
    const button = chatFrame.querySelector("#show-hide-button button");
    if (button) {
      pendingChatOpen = false;
      button.click();
    }
  }

  function ensurePlayerButtons(player, cinemaActive, chatAvailable) {
    const nativeTheater = player?.querySelector(".ytp-size-button");
    const controls = nativeTheater?.parentElement || player?.querySelector(".ytp-right-controls");
    if (!controls) return;

    let cinemaButton = controls.querySelector(`#${cinemaButtonId}`) || player.querySelector(`#${cinemaButtonId}`);
    let tooltipLabel = cinemaButton?.querySelector(".yt-cinema-button-tooltip > span");
    if (!tooltipLabel) {
      cinemaButton?.remove();
      cinemaButton = createCinemaButton();
      tooltipLabel = cinemaButton.querySelector(".yt-cinema-button-tooltip > span");
    }
    if (cinemaButton.parentElement !== controls) {
      controls.insertBefore(cinemaButton, nativeTheater || null);
    }

    let chatButton = controls.querySelector(`#${chatButtonId}`) || player.querySelector(`#${chatButtonId}`);
    if (!chatButton) {
      chatButton = createButton(chatButtonId, [
        "M4 4h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-5l-3 3-3-3H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm1 2v9h4.8l2.2 2.2 2.2-2.2H19V6H5Z",
        "M7 8h10v1.5H7zM8.5 11h7v1.5h-7z"
      ]);
    }
    if (chatButton.parentElement !== controls) {
      controls.insertBefore(chatButton, nativeTheater || null);
    }

    const cinemaLabel = cinemaActive ? "Exit cinema mode" : "Cinema mode";
    setButtonState(cinemaButton, cinemaLabel, cinemaActive);
    if (tooltipLabel.textContent !== cinemaLabel) tooltipLabel.textContent = cinemaLabel;

    chatButton.hidden = !cinemaActive || !chatAvailable;
    const chatLabel = chatRequested ? "Hide live chat" : "Show live chat";
    setButtonState(chatButton, chatLabel, chatRequested);
    chatButton.title = chatLabel;
  }

  function disconnectWatchPage() {
    watchObserver?.disconnect();
    structureObserver?.disconnect();
    chatObserver?.disconnect();
    removeCinemaDetails();
    watchObserver = null;
    structureObserver = null;
    chatObserver = null;
    watchPage = null;
    chatFrame = null;
  }

  function observeWatchPage(nextWatchPage) {
    disconnectWatchPage();
    watchPage = nextWatchPage;
    if (!watchPage) return;

    watchObserver = new MutationObserver((records) => {
      // YouTube's theater control must keep its original behavior.
      const theaterChange = records.find((record) => record.attributeName === "theater");
      if (cinemaRequested && theaterChange && (theaterChange.oldValue !== null) !== watchPage.hasAttribute("theater")) {
        cinemaRequested = false;
        chatRequested = false;
        pendingChatOpen = false;
      }
      scheduleSync();
    });
    watchObserver.observe(watchPage, {
      attributes: true,
      attributeFilter: ["theater", "fullscreen", "hidden", "video-id"],
      attributeOldValue: true
    });

    // The player controls and chat are often added after the watch page itself.
    structureObserver = new MutationObserver(scheduleSync);
    structureObserver.observe(watchPage, { childList: true, subtree: true });
  }

  function observeChat(nextChat) {
    if (nextChat === chatFrame) return;
    chatObserver?.disconnect();
    chatFrame = nextChat;
    if (!chatFrame) return;
    if (chatRequested) pendingChatOpen = true;
    chatObserver = new MutationObserver((records) => {
      // The close button inside YouTube's chat should also close our panel.
      if (chatRequested && chatFrame.hasAttribute("collapsed") && records.some((record) =>
        record.attributeName === "collapsed" && record.oldValue === null)) {
        chatRequested = false;
        pendingChatOpen = false;
      }
      scheduleSync();
    });
    chatObserver.observe(chatFrame, {
      attributes: true,
      attributeFilter: ["collapsed", "hide-chat-frame", "hidden"],
      attributeOldValue: true
    });
  }

  function updateLayout() {
    const isWatchPage = location.pathname === "/watch";
    const nextWatchPage = isWatchPage
      ? document.querySelector("ytd-watch-flexy:not([hidden])")
      : null;

    if (nextWatchPage !== watchPage) observeWatchPage(nextWatchPage);

    if (watchPage || !isWatchPage) {
      waitingObserver?.disconnect();
      waitingObserver = null;
    } else if (!waitingObserver) {
      waitingObserver = new MutationObserver(scheduleSync);
      waitingObserver.observe(document, { childList: true, subtree: true });
    }

    if (!isWatchPage) {
      cinemaRequested = false;
      chatRequested = false;
      pendingChatOpen = false;
    }

    const player = watchPage?.querySelector("#movie_player") || null;
    observeChat(watchPage?.querySelector("ytd-live-chat-frame#chat") || null);
    showNativeChatIfNeeded();
    const chatAvailable = hasUsableChat(chatFrame);
    const cinemaActive = Boolean(cinemaRequested && watchPage && player &&
      !watchPage.hasAttribute("fullscreen") && !document.fullscreenElement);
    const chatVisible = Boolean(cinemaActive && chatRequested && chatAvailable);

    setRootState(cinemaActive, chatVisible);
    ensurePlayerButtons(player, cinemaActive, chatAvailable);
    updateCinemaDetails(player, cinemaActive);
  }

  function onNavigationStart() {
    setRootState(false, false);
    pendingChatOpen = chatRequested;
    disconnectWatchPage();
    waitingObserver?.disconnect();
    waitingObserver = null;
  }

  document.addEventListener("yt-navigate-start", onNavigationStart);
  document.addEventListener("yt-navigate-finish", updateLayout);
  document.addEventListener("yt-page-data-updated", updateLayout);
  document.addEventListener("fullscreenchange", updateLayout);
  document.addEventListener("keydown", onShortcut, true);
  // YouTube can replace toolbar buttons, so handle clicks at the window.
  window.addEventListener("click", onPlayerControlClick, true);
  window.addEventListener("popstate", updateLayout);
  window.addEventListener("resize", scheduleSync);
  updateLayout();
})();
