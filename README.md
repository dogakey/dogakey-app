# dogakey

A desktop Apple Music player for long, unattended listening.

dogakey opens the Apple Music web player (music.apple.com) in [castLabs Electron](https://github.com/castlabs/electron-releases), an Electron build with the Widevine CDM. It then adds a small guard script to the page. The guard notices when playback stops or freezes and brings it back, while keeping your queue, order, shuffle and repeat the way you left them.

[한국어](README.ko.md)

> **Beta.** dogakey has been used every day for long, unattended listening, but it depends on how Apple's web player behaves today and could break when Apple changes it. Some recovery paths below have only been exercised in simulated tests so far.

> dogakey is not affiliated with or endorsed by Apple. You need your own Apple Music subscription. The player is Apple's own web player; dogakey does not download, decrypt or store music.

## Why

The web player is fine for an album. Over many hours with a large playlist it tends to stop on its own:
- the clock freezes while it still shows "playing"
- a song that is no longer in the catalog stops the queue with "An unknown error occurred"
- after a reload it comes back on the wrong storefront and plays 30-second previews only
- the queue is lost

dogakey handles these cases without anyone touching the computer.

## What the guard does

The guard checks the player once per second and never reorders your queue.

| Situation | What happens |
|---|---|
| A song in the queue is no longer in your storefront's catalog | It is removed from the play queue (not from your playlist or library) before the player reaches it. |
| Stopped for 4 s | Moves to the next song. |
| Not playing for 10 s | Calls play(). |
| Playing, but the clock has not moved for 10 s | Nudges the playhead slightly forward inside the buffered audio, then restarts the audio element. |
| Still not playing 20 s later | Reloads the page on your account's storefront and rebuilds the same queue in the same order, at the same song. |
| Recoveries keep failing | Stops skipping songs after 2 failures, then waits 1, 2, 5 and 15 minutes before each further attempt instead of burning through the queue (so the reload can come later than 20 s). |
| Network is down | Waits. It does not skip, reload or change the queue until the network is back. |
| Signed out (after playback has started) | Never reloads a signed-out page. Shows a banner and waits; after you sign in it leaves the player alone for two minutes. |
| Apple answers a playback request with 401 or `CONTENT_UNAVAILABLE` while playback is stuck | Asks MusicKit to refresh the sign-in, reloads the current song and checks that it plays within about 10 s; only if that fails does it fall back to a reload. |
| A license request fails with `MEDIA_LICENSE` | Calls play() again after 1 s, at most twice, before any other recovery. |
| Apple's playback server does not answer (license or certificate request pending for more than 5 s, or a connection timeout / 5xx) | Local recovery stops: no seeking, no song reload, no page reload. A bar at the top says the server is being checked and offers a "try now" button. The app checks the same server again after 5, 10, 20 and then every 30 s (every 60 s after 30 minutes), without cookies or tokens. When the server answers it calls play() once; if nothing plays within 5 s it reloads the song. Pause or next track ends the wait. The bar text is currently in Korean. |
| Apple's page shows an error dialog ("An error occurred" and similar) | The dialog is logged and saved (see Logs). If it has exactly one visible button labelled OK (or the Korean 확인 / 승인), that button is clicked once after 3 s; at most 3 times in 10 minutes, and not again if the dialog comes back within 5 s. Anything else is left alone. Start with `DOGAKEY_NO_AUTOCLOSE=1` to turn this off. This has passed simulated tests only; it has not yet met a real Apple error dialog. |
| Page on the wrong storefront (previews only) | Reloads on your account's storefront and restores the queue. |

Nothing happens until you start playback yourself. When you pause, dogakey never starts playback again by itself, not even after a reload or an app restart; it waits until you press play.

Other details:
- **Fast start.** Playing a large library playlist starts with one song (the first one, or a random one when shuffle is on), then reads the whole playlist, leaves out songs the catalog does not have and adds the rest in the background in playlist order or shuffled, in blocks of 100. Next, previous, shuffle and repeat work from the first song. Songs that cannot be resolved get a second try at the end before they are dropped. The playlist's song IDs are kept in `localStorage` for 14 days, so the next start of the same playlist skips the read and the first song plays in well under a second.
- **Shuffle and repeat** survive app restarts.
- **Back:** on a detail view use the ‹ button next to the Apple Music logo in the sidebar, Alt+Left (Cmd+[ on macOS) or the mouse back button; Alt+Right goes forward. It never goes back to an entry that would need a full page load, so playback is not interrupted.
- **Locked down.** Only Apple's own pages open inside the app; other links open in your browser, and only as web addresses. Camera, microphone, location and notification requests are refused.
- **Key delay.** When a song changes, the previous song's decryption session is closed about 20 s later instead of at once, so the last frames of the old song can still be decoded. Turn it off with `localStorage.setItem('dogakey.keydelay', JSON.stringify({enabled:false}))`.
- **Signing in with an iPhone does not work.** Electron has no passkey dialog, so the app refuses passkey requests in Apple's sign-in frame straight away and the sheet falls back to the password step. Sign in with your Apple Account email and password (and the verification code, if Apple asks for one).

## Requirements

- Node.js 22.12 or newer and npm
- An Apple Music subscription
- Linux (x86_64), Windows (x64) or macOS (Apple Silicon). Long-running daily use has been tested on **Linux only** (Debian 13, X11; the .deb was also installed and started on Ubuntu 24.04). The macOS and Windows builds sign in and play, but have **not had a long-running stability test**; behaviour after sleep and with media keys is untested there.

## Install

Download from the [Releases](https://github.com/dogakey/dogakey-app/releases) page and check the SHA-256 sums listed there. On first start the Widevine CDM is downloaded from Google, which takes a few seconds; it is not included in these files. Sign in to Apple Music in the window, then start a playlist.

- **Debian / Ubuntu**: `dogakey_0.2.1-beta_amd64.deb`, then `sudo apt install ./dogakey_0.2.1-beta_amd64.deb`.
- **Other Linux distributions**: `dogakey-0.2.1-beta.AppImage`, then `chmod +x dogakey-0.2.1-beta.AppImage` and run it.
- **Windows**: run `dogakey-0.2.1-beta_win_x64_setup.exe`. The installer has no code-signing certificate, so SmartScreen may warn you (More info, then Run anyway).
- **macOS (Apple Silicon)**: open `dogakey_0.2.1-beta_mac_arm64.dmg` and drag dogakey to Applications. The app is not notarized by Apple, so the first start may be blocked: allow it under System Settings, Privacy & Security, "Open Anyway".

The macOS and Windows builds carry a Widevine VMP signature (castLabs EVS), which playback on those systems needs.

## Run from source

```sh
git clone https://github.com/dogakey/dogakey-app.git
cd dogakey-app
npm install          # downloads castLabs Electron (with Widevine) from GitHub
scripts/run.sh       # Linux
```

On Windows, run `scripts\run.cmd`. Running from source adds no VMP signature, so playback may fail on Windows and macOS.

To build the packages yourself (output in `dist/`):

- Linux: `npm run dist:linux`
- macOS and Windows need your own free [castLabs EVS](https://github.com/castlabs/electron-releases/wiki/EVS) account for the VMP signature (`pip install castlabs-evs`, then `python3 -m castlabs_evs.account signup`). Set `EVS_PYTHON` to that Python if it is not the default one.
  - macOS: `npm run dist:mac`
  - Windows: `npm run pack:win`, then `powershell -ExecutionPolicy Bypass -File scripts\evs-sign-win.ps1`

On first start the Widevine CDM is downloaded, which takes a few seconds. Sign in to Apple Music in the window, then start a playlist.

### Linux machines where the window stays blank

On some machines Chromium's GPU process or sandbox cannot start (for example older NVIDIA cards on the nouveau driver). The log then shows GPU process errors and no page appears. Start the app like this instead:

```sh
DOGAKEY_LINUX_COMPAT=1 scripts/run.sh
```

This adds `--no-sandbox --no-zygote --in-process-gpu`. It turns Chromium's sandbox off, so use it only when the normal start does not work.

## Logs

The app writes one log file per day, capped at 2 MB. Files older than 14 days are deleted, and the oldest files go first when the log folder passes 50 MB. By default only the basic log is written: start-up, errors and warnings, guard actions, error dialogs, licence retries, sign-in timeline and media state when playback freezes. The per-song diagnostic lines (`diag-boundary`, `diag-sb`, `diag-key`, `diag-samples`, `diag-summary` and `keydelay ran/close`) are written only when the app is started with `DOGAKEY_DEBUG=1`.

| OS | Folder |
|---|---|
| Linux | `~/.local/state/dogakey/` |
| Windows | `%LOCALAPPDATA%\dogakey\logs\` |
| macOS | `~/Library/Logs/dogakey/` |

What the log contains:
- **App start and page loads**, and whether the Widevine component was ready.
- **Every guard action and the reason for it.** For example "clock frozen for 10s ... nudging the playhead", "reloading page, will resume at queue index 24 of 1095" or "restore complete".
- **The audio element's state when playback freezes**: ready state, current time, buffered ranges, errors and recent media events. This is the data needed to tell a stalled stream from a stuck decoder.
- **Page warnings and errors, and failed requests** (HTTP 4xx/5xx and network errors), at most 10 lines a minute. Query strings and `#` fragments are cut off, because stream and license URLs carry tokens there. Cookies, tokens and passwords are never written.
- **Sign-in timeline** (`auth-trace` lines): when MusicKit appeared, when you became signed in, and token changes as the first 6 hex digits of a hash only.
- **Stall diagnostics**: when playback stalls, the media buffer operations around it and the last 60 s of Chromium media events (`media-<time>.log`). Media buffer errors are counted by operation and error name.
- **Error dialogs** (`page-dialog` lines): when Apple's page shows an error dialog, its text, a summary of failed Apple responses in the 20 s before it, and when it went away. A copy of the page (`dialog-<time>.html`) and a screenshot (`dialog-<time>.png`) are saved next to the logs, readable only by you, at most 5 a day and 30 in total.

The logs do contain the titles of the songs you played, playlist IDs and your storefront. The saved dialog pages and screenshots show whatever was on screen, including your library. Check them before you attach a log to a public issue.

`scripts/stats.sh [date-glob]` summarises the logs: app starts, recoveries, reloads, network drops, sign-outs and restore problems.

## Advanced settings

The guard's timings can be overridden with a JSON object in the page's `localStorage` under the key `dogakey.config` (open DevTools with Ctrl+Shift+I, then the Console tab). Only the keys below are used, and only non-negative numbers. For example:

```js
localStorage.setItem('dogakey.config', JSON.stringify({ frozenMs: 15000, refreshHours: 12 }))
```

| Key | Default | Meaning |
|---|---|---|
| `stoppedMs` | 4000 | Stopped this long, move to the next song |
| `notPlayingMs` | 10000 | Not playing this long, call play() |
| `frozenMs` | 10000 | Clock frozen this long, start freeze recovery |
| `stage2Ms` | 20000 | Still not playing this long after the first step, reload |
| `refreshHours` | 0 | Planned restart at the end of a song after this many hours (0 = off) |
| `ahead` | 100 | How many upcoming songs are checked against the catalog |
| `removeAtRemaining` | 4 | While playing, unavailable songs are removed only in the last this-many seconds of a song |
| `restoreValidMs` | 2592000000 | How long a saved queue is kept for restoring (30 days) |

## Tests

```sh
npm test                                                        # unit tests with a fake player, clock and network
node test/guard-sim.js src/guard/player-guard.js stopped 40    # also: frozen, signedout, recover, paused
```

`npm test` runs the URL, license-retry, key-delay, queue, server-wait, sign-in recovery, stall-diagnostics and error-dialog tests. `guard-sim.js` runs the guard against a simulated player for the given number of minutes and counts what it did. The `*-electron.js` files need a display and start a real Electron window.

## Project layout

```
src/main.js                 Electron main process: window, user agent, logging, passkey fallback
src/guard/player-guard.js   The guard, injected into the music.apple.com page
src/guard/srvwait-main.js   Main-process watcher for unresponsive Apple playback servers
src/guard/keydelay.js       Delayed close of the previous song's decryption session
src/guard/authtrace.js      Sign-in timeline for the log (observation only)
src/guard/diag.js, appendlog.js  Stall diagnostics (observation only)
src/nav.js                  Back/forward handling
scripts/                    Launchers and the log summary
test/                       Unit, simulation and Electron tests
assets/icon.png             App icon
```

## License

[MIT](LICENSE).

The Widevine CDM is downloaded at run time by castLabs Electron and is covered by Google's own terms. Apple Music and MusicKit are trademarks of Apple Inc.
