(() => {
  "use strict";

  const channel = "yt-cinema-preferences";
  let preferredResolution;

  function sendResolution() {
    if (preferredResolution !== undefined) {
      window.postMessage({ channel, type: "set-resolution", resolution: preferredResolution }, location.origin);
    }
  }

  window.addEventListener("message", event => {
    if (event.source === window && event.origin === location.origin && event.data?.channel === channel &&
        event.data.type === "request-resolution") sendResolution();
  });
  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && changes.preferredResolution) {
      preferredResolution = Number(changes.preferredResolution.newValue) || 0;
      sendResolution();
    }
  });
  browser.storage.local.get({ preferredResolution: 0 }).then(settings => {
    preferredResolution ??= Number(settings.preferredResolution) || 0;
    sendResolution();
  }).catch(() => {});
})();
