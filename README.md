# YouTube Cinema Mode

A Firefox extension that adds a full-window cinema mode to YouTube. It keeps the browser's tabs and address bar visible, and leaves YouTube's original theater mode available. YouTube Cinema Mode is not affiliated with YouTube or Google.

## Install

1. Download the signed `.xpi` from the [latest release](https://github.com/GuiCraftBR-eu/YouTube-Cinema-Mode/releases/latest).
2. In Firefox, open `about:addons`, click the gear icon, and choose **Install Add-on From File**.
3. Select the downloaded file, confirm the installation, and reload any open YouTube tabs.

The signed file also updates an existing installation of this extension. New versions must be installed manually.

## Features

- Click the cinema button or press **Z** on a video page to enter or exit cinema mode.
- The video title and YouTube's **Like** and **Dislike** buttons appear with the playback controls. The reactions have a transparent background and show the available like count.
- **Shift + Right Arrow** activates YouTube Premium's **Jump ahead** when YouTube offers it on the current video.
- On streams with chat available, use the chat button in cinema mode to show or hide YouTube's own chat beside the player.
- While a video is playing, hold the left mouse button on it to use YouTube's temporary 2x speed. While holding, scroll up or down to change the speed in 0.25x steps, from 0.25x to 4x. Releasing the mouse restores the previous speed.
- YouTube's theater button and **T** shortcut use its normal theater layout. Selecting theater mode while in cinema mode exits cinema mode.
- Set a default resolution from 144p through 4K in the toolbar popup. A video with a lower maximum uses its highest available resolution. YouTube's quality menu can override the setting for that video.
- When YouTube identifies an original audio track, the extension selects it.

Cinema mode is suspended during YouTube's full-screen mode and restored afterward.

## Build and test

The source is in `extension`. Run `python scripts/build.py` to build an unsigned XPI in `dist`. Standard Firefox requires Mozilla to sign the XPI before it can be installed permanently.

The integration tests require Node.js 22 or later and run Firefox in an isolated temporary profile:

```sh
node --test tests/player-preferences.test.cjs
node tests/firefox-cinema-integration.mjs
node tests/firefox-hold-speed-integration.mjs
```

By default the tests install the locally built unsigned package permanently in Firefox ESR, Developer Edition, or Nightly with signature enforcement disabled **only in the temporary test profile**. Set `FIREFOX_BINARY` if Firefox is not at the default path. To test a signed XPI with signature enforcement enabled, set `YT_UPDATE_XPI` to its path and `YT_REQUIRE_SIGNATURES=1`; optionally set `YT_BASE_XPI` to an older signed version to test an upgrade. Set `YT_CINEMA_LIVE=1` to include a public live-stream test. The hold-speed test always uses a public YouTube video, so it needs internet access.

YouTube changes its layout occasionally; the extension may need updates when that happens.
