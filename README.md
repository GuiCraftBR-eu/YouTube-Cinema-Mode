# YouTube Cinema Mode

A Firefox extension that adds a full-window cinema mode to YouTube. It keeps the browser's tabs and address bar visible, and leaves YouTube's original theater mode available. YouTube Cinema Mode is not affiliated with YouTube or Google.

## Install

1. Download the signed `.xpi` from the [latest release](https://github.com/GuiCraftBR-eu/YouTube-Cinema-Mode/releases/latest).
2. In Firefox, open `about:addons`, click the gear icon, and choose **Install Add-on From File**.
3. Select the downloaded file, confirm the installation, and reload any open YouTube tabs.

The signed file also updates an existing installation of this extension. New versions must be installed manually.

Disk buffering additionally requires the Windows cache companion from the same release. Extract its ZIP and run **Install Cache Companion.bat**, then restart Firefox or reload the extension. In the extension's toolbar popup, turn on **Enable disk buffering** and grant Firefox's requested permission. **Save limits** applies changes to the time and disk limits. For videos that need your account, choose **Enable signed-in access** and approve the separate permission request.

## Features

- **Cinema mode:** Click the cinema button in the player controls to fill the browser window with the player. Click it again to leave cinema mode.
- **Live chat:** On streams with chat available, use the chat button in cinema mode to show or hide YouTube's own chat beside the player.
- **Adjustable hold speed:** While a video is playing, hold the left mouse button on it to use YouTube's temporary 2x speed. While holding, scroll up or down to change the speed in 0.25x steps, from 0.25x to 4x. Releasing the mouse restores the previous speed.
- **Original theater mode:** YouTube's theater button and **T** shortcut continue to use its normal theater layout. Selecting theater mode while in cinema mode exits cinema mode.
- **Temporary disk buffer:** For supported finished videos, save pieces ahead of playback using the chosen time and disk limits. Pieces behind playback are deleted, remaining pieces are removed when the page is left or reloaded, and abandoned caches are cleaned up at a later companion start.

Cinema mode is suspended during YouTube's full-screen mode and restored afterward. Buffering sends the current video ID and player format information to the local companion, which requests matching media from YouTube. It does not replace YouTube's player. Only matching supported tracks can be used, and live streams use YouTube's normal buffering. The sign-in option sends selected YouTube cookies to the companion in memory; they are sent only to YouTube, are never written to a cookie file, and are cleared when the session ends. The extension does not send data to an extension-owned remote service.

## Build and test

The source is in `extension`. Run `python scripts/build.py` to build an unsigned XPI in `dist`. Standard Firefox requires Mozilla to sign the XPI before it can be installed permanently.

To build the Windows companion, prepare the pinned runtimes and dependencies in PowerShell, then run the packager:

```powershell
New-Item -ItemType Directory -Force research/.buffer-lab | Out-Null
Invoke-WebRequest https://www.python.org/ftp/python/3.14.0/python-3.14.0-embed-amd64.zip -OutFile research/.buffer-lab/python-embed.zip
Invoke-WebRequest https://nodejs.org/dist/v22.20.0/node-v22.20.0-win-x64.zip -OutFile research/.buffer-lab/node-win-x64.zip
python -m pip install --target research/.buffer-deps yt-dlp==2026.11.23 yt-dlp-ejs==0.8.0
python scripts/build_companion.py
```

The packager checks both runtime archives against pinned SHA-256 digests. The `research` directory is local build and test data and is not included in the repository.

The integration tests require Node.js 22 or later and run Firefox in an isolated temporary profile:

```sh
python -m unittest discover -s tests -p test_buffer_companion.py
node tests/buffer-background.test.cjs
node tests/buffer-content.test.cjs
node tests/buffer-main.test.cjs
node tests/media-boundary.test.cjs
node tests/buffer-popup.test.cjs
node tests/firefox-cinema-integration.mjs
node tests/firefox-hold-speed-integration.mjs
```

By default the tests install the locally built unsigned package permanently in Firefox ESR, Developer Edition, or Nightly with signature enforcement disabled **only in the temporary test profile**. Set `FIREFOX_BINARY` if Firefox is not at the default path. To test a signed XPI with signature enforcement enabled, set `YT_UPDATE_XPI` to its path and `YT_REQUIRE_SIGNATURES=1`; optionally set `YT_BASE_XPI` to an older signed version to test an upgrade. Set `YT_CINEMA_LIVE=1` to include a public live-stream test. The hold-speed test always uses a public YouTube video, so it needs internet access.

YouTube changes its layout occasionally; the extension may need updates when that happens.
