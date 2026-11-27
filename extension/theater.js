(() => {
  "use strict";

  const cinemaClass = "yt-cinema-active";
  const chatClass = "yt-cinema-chat-visible";
  const cinemaButtonId = "yt-cinema-mode-button";
  const chatButtonId = "yt-cinema-chat-button";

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

  function createButton(id, icon, onClick) {
    const button = document.createElement("button");
    button.id = id;
    button.type = "button";
    button.className = "ytp-button yt-cinema-button";
    const iconFrame = document.createElement("span");
    iconFrame.className = "yt-cinema-icon";
    iconFrame.append(createIcon(icon));
    button.append(iconFrame);
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
    return button;
  }

  function setButtonState(button, label, pressed) {
    button.title = label;
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", String(pressed));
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

    let cinemaButton = player.querySelector(`#${cinemaButtonId}`);
    if (!cinemaButton) {
      cinemaButton = createButton(cinemaButtonId, [
        "M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm1 2v10h14V7H5Z",
        "M10.25 8.75v6.5L15.5 12l-5.25-3.25Z"
      ], () => {
        watchObserver?.takeRecords();
        cinemaRequested = !cinemaRequested;
        if (!cinemaRequested) {
          chatRequested = false;
          pendingChatOpen = false;
        }
        updateLayout();
      });
      controls.insertBefore(cinemaButton, nativeTheater || null);
    }

    let chatButton = player.querySelector(`#${chatButtonId}`);
    if (!chatButton) {
      chatButton = createButton(chatButtonId, [
        "M4 4h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-5l-3 3-3-3H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm1 2v9h4.8l2.2 2.2 2.2-2.2H19V6H5Z",
        "M7 8h10v1.5H7zM8.5 11h7v1.5h-7z"
      ], () => {
        chatRequested = !chatRequested;
        pendingChatOpen = chatRequested;
        showNativeChatIfNeeded();
        updateLayout();
      });
      controls.insertBefore(chatButton, nativeTheater || null);
    }

    setButtonState(cinemaButton, cinemaActive ? "Exit cinema mode" : "Cinema mode", cinemaActive);
    chatButton.hidden = !cinemaActive || !chatAvailable;
    setButtonState(chatButton, chatRequested ? "Hide live chat" : "Show live chat", chatRequested);
  }

  function disconnectWatchPage() {
    watchObserver?.disconnect();
    structureObserver?.disconnect();
    chatObserver?.disconnect();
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
      if (cinemaRequested && records.some((record) => record.attributeName === "theater")) {
        cinemaRequested = false;
        chatRequested = false;
        pendingChatOpen = false;
      }
      scheduleSync();
    });
    watchObserver.observe(watchPage, {
      attributes: true,
      attributeFilter: ["theater", "fullscreen", "hidden"]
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
  window.addEventListener("popstate", updateLayout);
  updateLayout();
})();
