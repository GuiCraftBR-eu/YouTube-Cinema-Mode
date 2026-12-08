(() => {
  "use strict";

  const resolution = document.querySelector("#resolution");
  const feedback = document.querySelector("#feedback");
  let savedResolution = "0";

  resolution.addEventListener("change", async () => {
    const next = resolution.value;
    resolution.disabled = true;
    feedback.textContent = "";
    try {
      await browser.storage.local.set({ preferredResolution: Number(next) });
      savedResolution = next;
      feedback.textContent = "Saved";
    } catch (_) {
      resolution.value = savedResolution;
      feedback.textContent = "Could not save the resolution. Please try again.";
    } finally { resolution.disabled = false; }
  });

  browser.storage.local.get({ preferredResolution: 0 }).then(settings => {
    resolution.value = String(settings.preferredResolution);
    savedResolution = resolution.value || "0";
    resolution.value = savedResolution;
    resolution.disabled = false;
  }).catch(() => { feedback.textContent = "Could not load the resolution setting."; });
})();
