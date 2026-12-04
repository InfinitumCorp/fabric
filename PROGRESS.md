# FabriC++ progress

Status on 2026-12-02. The full feature list, settings and layout are in [README.md](README.md).

## Where FabriC++ runs

| Piece | Where | Notes |
|---|---|---|
| Relay and web client | `https://relay.infinitumfabric.app` on the Yandex Cloud server `fabric-russia` | DNS only, no Cloudflare proxy, so it is reachable in Russia without a VPN. nginx terminates HTTPS (Let's Encrypt) in front of the `fabric-relay` systemd unit. |
| Landing page | `https://infinitumfabric.app` (Cloudflare) | `.github/workflows/auto-deploy.yml` deploys `main` when CI on it finishes green (no schedule). Cumulus ID and billing return links live here as Android App Links. |
| Android (WebView shell) | `android/` | Loads the relay web client. Release builds are signed with the FabriC++ release key. |
| Android (native) | `android-native/` | Kotlin app with Cumulus ID sign-in (Russia mirror fallback), plans and billing, Amplitude. Talks to the relay host. |
| Desktop | `desktop/` | Electron app for Windows and macOS. Loads the relay web client. Builds are unsigned. |
| React Native app | `app/` | Expo app from the Matrix track with Cumulus ID sign-in and billing screens. |

## Rules these builds follow

- Sign-in is Cumulus ID everywhere, with "Create a Cumulus ID" in the same flow, and a mirror (`ru.id.cumuluscloud.app`) where Cloudflare is throttled.
- Amplitude: page views and sessions only (Browser SDK 2.49.2 vendored, Android SDK 1.37.1). Off: autocapture of clicks and forms, session replay, remote config, diagnostics, IP tracking; on Android also city, DMA, location and advertising IDs. On the web it waits for a clean URL, so sign-in secrets in the URL never reach a page view.
- The repository is public until launch: no keys, passwords or `.env` files in git.

## Done in the 2026-12-02 session

- Burner bundles can be bought in the app in Stripe test mode: `FABRIC_BURNER_CHECKOUT_LINKS` maps each bundle (`1:month`, `5:year`, …) to a test-mode Payment Link; `burner_checkout` returns it with an opaque reference; the existing signed webhook (`/api/plus/stripe`) adds the bundle and extends it on each paid invoice. Tests: `test/burner-checkout.test.js`.
- Post-quantum ratchet step for v3 sessions (`shared/ratchet.js`): periodic ML-KEM-768 offers (`kp`) answered with an encapsulation (`kc`/`kk`) mixed into the root KDF; backward compatible with apps that don't offer. Tests: `test/pq-ratchet.test.js`.
- Expo app: minimatch 11.0.10 under `@expo/fingerprint` (two high advisories); `npm audit` is clean in every package.
- Desktop CI (`.github/workflows/desktop.yml`): the end-to-end smoke test (message, reply, settings bridge, scheduled send, voice call, navigation guard) runs against a throwaway relay under xvfb, then an unpacked Linux package is built.
- Desktop packaged builds have hardened Electron fuses: no `ELECTRON_RUN_AS_NODE`, no `NODE_OPTIONS`, no `--inspect`, app loaded only from its asar with integrity checked. Verified on a Windows build and in the unsigned macOS build.
- Android WebView shell: `dataExtractionRules` keep the WebView's keys out of Android 12+ device-to-device transfer (`allowBackup=false` alone does not); the shell is now linted and built in the Android CI job.
- Number change (Phase 3): verifying a new number moves the link and keeps the account and the discoverable choice; tested.
- On-device AI: the open assistant (~0.5 GB) is not offered on phones reporting under 4 GB of memory, so it can't crash the page; summaries fall back to the extractive one there. Tested (`assistantFits`).
- Relay: clean shutdown on SIGTERM/SIGINT even without backups (tested on Linux CI); `FABRIC_HOST=127.0.0.1` binds to loopback behind nginx; hardened reference unit `deploy/fabric-relay.service`. **To do on fabric-russia once SSH works:** compare the live unit with it and set `FABRIC_HOST=127.0.0.1`.
- **Private number lookup** (Phase 3): the web client (dialer history badges, search by number, "Find by number") no longer sends phone numbers to the relay. RFC 9497 OPRF over ristretto255: the relay evaluates blinded numbers and serves 16-bit buckets of tags and AES-GCM-sealed handles; it learns only a 16-bit prefix per lookup. Older untagged links are still found the old way until re-verified. Tests: `test/number-private-lookup.test.js`; checked in Chrome.
- On-device translation: **Portuguese** both ways (`Xenova/opus-mt-ROMANCE-en`, `Xenova/opus-mt-en-ROMANCE`, ~113 MB each way, pinned by SHA-256). The worker puts the `>>pt<<` target token in front itself, because this Transformers.js version would split it into ordinary pieces. Checked in Chrome: "Bom dia. Ainda nos encontramos amanhã no escritório?" and back. **English→Turkish and English→Polish** through `Xenova/opus-mt-en-mul` (`>>tur<<`, `>>pol<<`), also checked in Chrome. **Romanian and Catalan** both ways through the same Romance models (`>>ro<<`, `>>ca<<`), with words and letters for both in the fallback detector; checked in Chrome. Galician is left out (the model mixes in Portuguese). **Into English from Czech, Finnish, Croatian, Serbian, Slovenian, Bulgarian, Lithuanian, Estonian, Hebrew and Thai** through `Xenova/opus-mt-mul-en` (pinned), and on through English; each checked on real sentences, and the languages where it changed the meaning (Slovak, Danish, Norwegian, Latvian, Greek, Hungarian, Persian, Swahili) are left out. Fix: two-step routes split into sentences again between the steps, so the second model no longer drops a sentence the first one produced. English→Korean is still missing (no trusted ONNX model). `tools/pin-models.mjs <id>…` pins only new models.
- Tests for `server/social.js` (`test/social.test.js`): reports keep only a category and a clipped note; last seen is stored only for "everyone" and deleted when the choice narrows.
- CI runs less: Android only when `android/` or `android-native/` change; the unsigned macOS/iOS builds use a push path filter (a pull-request filter is checked against the whole PR, so it re-ran on every commit).
- Bot Forge fix: while it waits for a command list or a description, slash lines are data. Before, the `/empty` its own prompt offers answered "I don't know /empty", and a list starting `/start - …` showed the help text instead of saving. New end-to-end test drives every menu button (commands, description, privacy, new token, delete) and checks that someone else's presses change nothing.
- Spaces fixes, each with a test that failed first: accepting a join request into a **channel** told every subscriber who joined (subscriber lists are private; now only the new subscriber is told); accepting a request ignored the group's plan cap and an existing ban; deleting a space left its pending requests, its community links, other channels' discussion link, and (for an announcement channel) the whole community behind.
- Scalvs' open model on the relay host is pinned like the browser's models: fetched from the commit in `server/model-pins.json` (not the moving `main`), and a file is kept or loaded only when its size and SHA-256 match. The 8-bit build only Scalvs uses has its own pin, checked against a full download. A changed file in the cache is fetched again. `FABRIC_MODEL_PINS=0` turns pinning off for both.
- Link previews (relay-side fetch) hardened against server-side request forgery: the name is resolved and checked once and the page is fetched from that same address (DNS rebinding could pass the check with a public answer and connect to loopback); IPv6 checks now catch `::`, IPv4-compatible, NAT64, 6to4, Teredo, documentation and multicast addresses that embed or reach private ones; at most 64 KB of a page is read. Tests fail on the old code. Bot webhooks get the same treatment: the address checked at delivery is the one the update is POSTed to (`pinnedRequest`), and the IPv6 check is shared with link previews.
- SFU media nodes shut down cleanly on SIGTERM/SIGINT (peer connections and sockets closed, so devices rejoin through the relay at once); tests for the node's control socket (unknown and malformed messages, a replaced relay connection, members dropped when the relay goes).
- Checked green: relay `npm test`, `app` core tests and typecheck, `core` tests and typecheck, desktop smoke test, `android-native` lint, unit tests and debug build.

## Android shell 0.21.0 (feat/fabric-android-8h-claude-build)

- **Notifications**: a WebView has no `Notification` API, so new-message notifications never showed in the Android app. `public/android-shell.js` puts a stand-in on the page that hands them to the shell (`Notifier.java`): one per chat (tag), private on the lock screen, tap opens that chat. Android 13+ asks for the permission when notifications are switched on in Settings.
- **Downloads**: `<a download>` blob:/data: links (backup file, chat files and photos, exports) were dropped silently. The page script hands them to `Saver.java`: Downloads on Android 10+, the system "save as" picker on 8 and 9. Names and MIME types are sanitised; 64 MB cap.
- **Cumulus://ID sign-in pop-up**: `window.open` sign-in now shows over the app (`AuthPopup.java`) until `/cid-callback.html` closes it; only the relay and `*.cumuluscloud.app` stay in the app, anything else opens in the browser. Back closes it.
- AdMob unchanged: banner on Status and public channels only, Google TEST units unless `FABRIC_ADMOB_*` / `-PfabricAdmob*` are set; a release build refuses test units unless `FABRIC_ALLOW_TEST_ADS=1`.
- Shell unit tests (`android/test`, JUnit, run in CI): saved file names, MIME types, which hosts may show the sign-in window, notification text. CI now uploads the shell's debug APK (`fabric-shell-debug`).
- android-native: the unused `ads/Ads.kt` and its `ADS_ENABLED=false` flag are gone (the banner actually shown is `ui/FabricAds.kt`, which ignored the flag); the banner is destroyed when Status/Channels close.
- Expo app (`app/`, the iOS target): AdMob through `react-native-google-mobile-ads` 17.4.0. Google **TEST** app IDs in `app.json` and TEST banner units; real units via `EXPO_PUBLIC_ADMOB_BANNER_ANDROID` / `EXPO_PUBLIC_ADMOB_BANNER_IOS`, and the app IDs in `app.json` must be swapped at the same time. One consent-gated banner under the signed-in screen; none on MIL builds. Tests: `app/src/core/ads.test.ts`.
- desktop: `tar` 8.0.5 override under electron-builder clears the open Dependabot alerts; `npm audit` is clean in every package.
- Tests: `test/android-shell.test.js`. Lint, debug and release (`FABRIC_ALLOW_TEST_ADS=1`, existing release key) build; installed on the TECNO KM4 and launched without errors.

## HRVST usage (feat/fabric-android-8h-claude-build, 2026-12-02)

- The three vendored collectors (`public/hrvst-usage.js`, `app/vendor/hrvst-usage.js`, `android-native/app/src/main/assets/hrvst-usage.js`) were the older opt-in script. They are now byte-for-byte the official always-on collector from InfinitumCorp/hrvst (`src/collector/hrvst-usage.js`); a test checks the copies match.
- Web client (also what the WebView shell shows): `public/hrvst-boot.js` starts the collector with the Cumulus ID token and fires its `cumulus-id` event at sign-in. Only a fixed list is recorded: `app.open`, `tab.open {tab}`, `message.send {kind}`, `call.start {video}`. No message text, contacts, handles, numbers or chat IDs. Tests: `test/hrvst-boot.test.js` (drives the real collector).
- android-native: `HrvstUsage` creates the collection record once per token (`POST /v1/usage/consents`), then sends `app.open` and `tab.open` with a fixed screen name (never the handle a screen carries). Tests: `HrvstUsageTest` (MockWebServer).
- Still off everywhere until the relay's `FABRIC_HRVST_URL` names the HRVST server; no host is invented. MIL/defense editions stay refused.
- The privacy notice has to say that usage is collected into the person's Infinitum user file, and how to export or erase it (HRVST `GET /v1/me/export`, `POST /v1/me/erase`).
- Checked: relay `npm test` (336 pass, 0 fail; the in-process SFU scale test timed out once and passed on re-run), `app` core tests and typecheck, android-native lint, unit tests and debug build, shell lint/tests, debug and release (`FABRIC_ALLOW_TEST_ADS=1`, existing release key) builds. The release APK was installed over 0.21.0 on the TECNO KM4 and launched with no crash.

## HRVST and API 36 (feat/fabric-android-8h-claude-build, 2026-12-02, later round)

- The three collector copies are again byte-for-byte the official one (InfinitumCorp/hrvst `src/collector/hrvst-usage.js` at c59050e): every event carries a random `eid` so HRVST stores a retried batch once; typed helpers (`screen`, `feature`, `error`, `timing`, `assign`, …); page errors and web vitals are captured automatically (only a hash of an error message is sent).
- android-native and the Expo app send an `eid` with each event too (android-native retries batches, so duplicates were possible).
- **Crash and ANR reporting**, as HRVST's own Android app does it (`HrvstExitPlugin`): on Android 11+, crashes, native crashes and ANRs of earlier runs go to HRVST once each as `error.app {kind, fatal, app_version}`, never a stack or message. The first launch only notes where to start. android-native: `HrvstExits`; WebView shell: `Exits.java` behind `FabricShell.pastExits()`, read by `public/hrvst-boot.js`. Tests: `HrvstExitsTest`, `ExitsTest`, `test/hrvst-boot.test.js`.
- **Target API 36** for both Android apps (Google Play requires it for updates since 31 August 2026). The shell registers an `OnBackInvokedCallback` on Android 13+, because Android 16 no longer calls `onBackPressed`; Back still steps back in the page and otherwise leaves the app running in the background. android-native uses Compose `BackHandler`, already compatible.
- `app.open` on both Android apps also carries `build` (versionCode) and `install_source` (`store` for Google Play, RuStore, AppGallery, Galaxy Store, GetApps and Amazon; `sideload`; or `unknown`), as HRVST's own Android app now sends; the shell hands them to the page through `FabricShell.installInfo()`.
- Android shell 0.22.0 (versionCode 25). Lint, unit tests, debug and release (`FABRIC_ALLOW_TEST_ADS=1`, existing release key) builds; installed over 0.21.0 on the TECNO KM4, launched, Back checked, no crash. android-native: lint, unit tests and debug build.

## HRVST device queue in android-native (feat/fabric-android-8h-claude-build, 2026-12-02, latest round)

- android-native `HrvstUsage` now keeps unsent events on the device as the official collector does (`hrvst-usage.js`, `owner` + `storage`): at most 100, none older than 7 days, original `eid`s kept, saved before each send. They are stored with a 64-bit hash of the Cumulus ID `sub` (`HrvstUsage.ownerOf`, same value the web client's `hrvstOwner()` gives; the ID itself is never saved) and sent only when that same person signs in again, otherwise dropped. A token without a `sub` keeps nothing. Sign-out and `clear()` empty it. Storage is the app's private `hrvst_usage` preferences.
- Tests (`HrvstUsageTest`): owner hash never contains the ID and matches the web client's values; unsent events survive a restart for the same person only; another person's and over-age events are dropped; `clear()` empties the store; no-`sub` token keeps nothing.
- Still off until the relay's `FABRIC_HRVST_URL` names the HRVST server; no host is invented. Checked: android-native lint, unit tests, debug build.

## Verification round (feat/fabric-android-8h-claude-build, 2026-12-02, late)

- Official HRVST collector (InfinitumCorp/hrvst `src/collector/hrvst-usage.js`, latest commit d0bcc3d) re-compared: the three vendored copies are byte-identical. No new gaps in the collector wiring.
- Re-run green: android-native lint, unit tests, debug build; shell lint, unit tests, debug build; `test/hrvst-boot.test.js` and `test/android-shell.test.js` (16 pass).
- Release APK `android/out/fabric-release.apk` (existing release key, `FABRIC_ALLOW_TEST_ADS=1`) reinstalled over the previous build on the TECNO KM4 and launched; no crash in the crash buffer.
- GitHub was unreachable from this PC this round (DNS: could not resolve github.com), so `git fetch`/`push` failed and open `feat/*` branches could not be re-reviewed. The network was not changed. Commits stay local until the next round can push.

## Debug builds install beside release (feat/fabric-android-8h-claude-build, 2026-12-03)

- Both Android debug build types now use `applicationIdSuffix ".debug"` (`com.infinitum.fabric.debug`, `app.infinitumfabric.client.debug`) and `versionNameSuffix "-debug"`, so they install next to the release apps that carry a different signing key. Release application IDs and the shell versionCode (25, above the installed 24) are unchanged. No google-services.json exists in either module, so the suffix needs no Firebase change. The user's installed apps were not uninstalled.
- Checked: android-native `testDebugUnitTest assembleDebug lintDebug` and shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` all green. Both debug APKs installed on the TECNO KM4 (14840705AJ005129) and launched; both processes alive, no `FATAL EXCEPTION` in logcat, crash buffer empty.

## Round check (feat/fabric-android-8h-claude-build, 2026-12-03)

- GitHub reachable again; `origin/main` has nothing this branch lacks. Open feat/* branches unchanged since the last review.
- android-native `testDebugUnitTest assembleDebug lintDebug` and shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` green. Both `.debug` APKs reinstalled on the TECNO KM4 and launched; both processes alive, crash buffer empty.

## Round check 2 (feat/fabric-android-8h-claude-build, 2026-12-03)

- Previous round's local commit pushed; `origin/main` and the other feat/* branches have nothing new for Android.
- android-native `testDebugUnitTest assembleDebug lintDebug` and shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` green. Both `.debug` APKs reinstalled on the TECNO KM4 (14840705AJ005129) and launched; both processes alive, crash buffer empty.
- FABRIC_HRVST_URL still unset (no host invented); AdMob still on existing in-repo / Google TEST IDs.

## Round check 3 (feat/fabric-android-8h-claude-build, 2026-12-03)

- `origin/main` has nothing new; no other feat/* branch has Android work to bring in.
- android-native `testDebugUnitTest assembleDebug lintDebug` and shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` green. Both `.debug` APKs reinstalled on the TECNO KM4 and launched; both processes alive, crash buffer empty.
- FABRIC_HRVST_URL still unset (no host invented); AdMob on existing in-repo / Google TEST IDs.

## Round check 4 (feat/fabric-android-8h-claude-build, 2026-12-03)

- `origin/main` has nothing new; no other feat/* branch has Android work to bring in.
- android-native `testDebugUnitTest assembleDebug lintDebug` and shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` green. Both `.debug` APKs reinstalled on the TECNO KM4 (14840705AJ005129) and launched; both processes alive, crash buffer empty.
- FABRIC_HRVST_URL still unset (no host invented); AdMob on existing in-repo / Google TEST IDs.

## Round check 5 (feat/fabric-android-8h-claude-build, 2026-12-03)

- `origin/main` has nothing new; no other feat/* branch has Android work to bring in.
- android-native `testDebugUnitTest assembleDebug lintDebug` and shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` green. Both `.debug` APKs reinstalled on the TECNO KM4 (14840705AJ005129) and launched; both processes alive, no `FATAL EXCEPTION`, crash buffer empty.
- FABRIC_HRVST_URL still unset (no host invented); AdMob on existing in-repo / Google TEST IDs.

## Round check 6 (feat/fabric-android-8h-claude-build, 2026-12-03)

- `origin/main` has nothing new; no other feat/* branch has Android work to bring in.
- android-native `testDebugUnitTest assembleDebug lintDebug` and shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` green. Both `.debug` APKs reinstalled on the TECNO KM4 (14840705AJ005129) and launched; both processes alive, crash buffer empty.
- FABRIC_HRVST_URL still unset (no host invented); AdMob on existing in-repo / Google TEST IDs.

## Round check 7 (feat/fabric-android-8h-claude-build, 2026-12-03)

- `origin/main` has nothing new; no other feat/* branch has Android work to bring in.
- android-native `testDebugUnitTest assembleDebug lintDebug` and shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` green. Both `.debug` APKs reinstalled on the TECNO KM4 (14840705AJ005129) and launched; both processes alive, no `FATAL EXCEPTION`, crash buffer empty.
- FABRIC_HRVST_URL still unset (no host invented); AdMob on existing in-repo / Google TEST IDs.

## Round check 8 (feat/fabric-android-8h-claude-build, 2026-12-03)

- `origin/main` has nothing new; no other feat/* branch has Android work to bring in.
- android-native `testDebugUnitTest assembleDebug lintDebug` and shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` green. Both `.debug` APKs reinstalled on the TECNO KM4 (14840705AJ005129) and launched; both processes alive, no `FATAL EXCEPTION`, crash buffer empty.
- FABRIC_HRVST_URL still unset (no host invented); AdMob on existing in-repo / Google TEST IDs.

## Round check 9 (feat/fabric-android-8h-claude-build, 2026-12-03)

- `origin/main` has nothing new; no other feat/* branch has Android work to bring in.
- android-native `testDebugUnitTest assembleDebug lintDebug` and shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` green. Both `.debug` APKs reinstalled on the TECNO KM4 (14840705AJ005129) and launched; both processes alive, no `FATAL EXCEPTION`, crash buffer empty.
- FABRIC_HRVST_URL still unset (no host invented); AdMob on existing in-repo / Google TEST IDs.

## Round check 10 (feat/fabric-android-8h-claude-build, 2026-12-03)

- `origin/main` has nothing new; no other feat/* branch has Android work to bring in.
- android-native `testDebugUnitTest assembleDebug lintDebug` and shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` green. Both `.debug` APKs reinstalled on the TECNO KM4 (14840705AJ005129) and launched; both processes alive, no `FATAL EXCEPTION`.
- FABRIC_HRVST_URL still unset (no host invented); AdMob on existing in-repo / Google TEST IDs.

## Round check 11 (feat/fabric-android-8h-claude-build, 2026-12-03)

- `origin/main` has nothing new; no other feat/* branch has Android work to bring in.
- android-native `testDebugUnitTest assembleDebug lintDebug` and shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` green. Both `.debug` APKs reinstalled on the TECNO KM4 (14840705AJ005129) and launched; both processes alive, no `FATAL EXCEPTION`.
- FABRIC_HRVST_URL still unset (no host invented); AdMob on existing in-repo / Google TEST IDs.

## Store launch rules (feat/fabric-android-8h-claude-build, 2026-12-03)

- **Account deletion**: android-native Settings has Privacy policy and Delete account (two-step confirm; signs out, wipes local data, opens `https://infinitumfabric.app/account/delete`). The web client has the same (two taps, `vault.destroy()`). Public deletion page added at `landing/public/account/delete.html` for the Play deletion URL. Tests: `AccountDeletionTest`, `test/store-launch.test.js`.
- **Sign-in**: Cumulus ID only; the screen names Google and Apple as inside Cumulus ID. No direct Google/Apple buttons until the authorize `provider=` hint exists; no app-local Google/Apple SDK.
- **Play data safety**: `docs/play-data-safety.md`. targetSdk 36 (>= 35). UMP consent (`AdConsent.kt`) before ads; AdMob stays on TEST ids.
- **Consent gate needed for store review**: HRVST "always on, no opt-in" collection (android-native `HrvstUsage`, shell/web `hrvst-usage.js`) would need a disclosure and consent gate, and ATT on iOS, to pass Play User Data / App Store 5.1.1-5.1.2. HRVST code is unchanged; it stays idle while FABRIC_HRVST_URL is unset. Decision pending from William.
- **Still William's**: Play Console account and upload key, production AdMob IDs, privacy-policy URL confirmation (`https://infinitumcorporation.ai/privacy-policy` is the link used).
- Gate: android-native `testDebugUnitTest assembleDebug lintDebug`, shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug`, `npm test` (344 pass) all green.

## Open

- **Two branches carry HRVST.** `feat/consumer-parity` (another session, still active) made the same collector update with its own web events (`message.send {kind, group}`, `translate.run`) in `public/hrvst-boot.js` and `app.js`. It forked before main's #60 and was not merged here. Whichever merges second keeps one `hrvst-boot.js`; the android-native tracker exists only on this branch.
- **The live relay is behind the repo**: `relay.infinitumfabric.app` does not serve `/hrvst-usage.js`, so the web/shell HRVST and other web fixes reach phones only after a relay deploy (SSH is still blocked; see below).
- **"Infinitum Corporation" wording** is still on the FabriC++ sign-in eyebrow and About line (`public/index.html`), which conflicts with William's direction for FabriC++. Left unchanged this round because UI text changes were out of scope.

- **Android notifications while the app is closed.** Shell notifications come from the page, so they arrive only while Android keeps the app's process running. Android 14/15 freezes cached apps, so after a while in the background nothing arrives until the app is opened. Reliable delivery needs push (Firebase Cloud Messaging: a Firebase project and a relay sender key) or an opt-in foreground service with a persistent notification. Both need William's decision.
- **AdMob units for the Expo app and the WebView shell.** Both run on Google TEST units. FabriC++ units for them have to be created in AdMob; android-native already has its own.
- **android-native on the TECNO** is signed with a key not on this PC, so a new build cannot be installed over it without uninstalling (which would delete its data). Not done.

- **Desktop code signing.** Windows needs a code-signing certificate (Azure Trusted Signing is about $10 a month); macOS needs the Apple Developer Program ($99 a year). Not bought; builds stay unsigned until William decides.
- **SSH to the Yandex servers** times out from the office PC since its public IP changed; the security group needs the new IP. HTTPS to the relay works.
- **Release keystore**: backed up to the private Cloudflare R2 bucket `infinitum-key-backups`. A second copy on an Infinitum server is still wanted.
- Roadmap items (number linking phases 2 and 3, $FAB, SFU regions, and more) are listed in README.md under "Roadmap".

## Run the tests

```sh
npm ci && npm test                                                # relay, crypto, web client logic
cd app && node --test --experimental-strip-types src/core/*.test.ts   # React Native core
cd android-native && ./gradlew test assembleDebug                 # native Android
```

## Round check 12 (feat/fabric-android-8h-claude-build, 2026-12-03)

- Store-launch work committed and pushed. Both `.debug` APKs installed on the TECNO KM4 (14840705AJ005129) and launched; both processes alive, no `FATAL EXCEPTION`, crash buffer empty. Gate green (see Store launch rules).

## Round check 13 (feat/fabric-android-8h-claude-build, 2026-12-03)

- `origin/main` has nothing new; no other feat/* branch has Android work to bring in.
- android-native `testDebugUnitTest assembleDebug lintDebug` and shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` green. Both `.debug` APKs reinstalled on the TECNO KM4 (14840705AJ005129) and launched; both processes alive, no `FATAL EXCEPTION`.
- FABRIC_HRVST_URL still unset (no host invented); AdMob on existing in-repo / Google TEST IDs. Store-launch items unchanged (see Store launch rules).

## Round check 14 (feat/fabric-android-8h-claude-build, 2026-12-03)

- `origin/main` has nothing new; no other feat/* branch has Android work to bring in.
- android-native `testDebugUnitTest assembleDebug lintDebug` and shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` green. Both `.debug` APKs reinstalled on the TECNO KM4 (14840705AJ005129) and launched; both processes alive, no `FATAL EXCEPTION`.
- FABRIC_HRVST_URL still unset (no host invented); AdMob on existing in-repo / Google TEST IDs. Store-launch items unchanged.

## Round check 15 (feat/fabric-android-8h-claude-build, 2026-12-03)

- `origin/main` has nothing new; no other feat/* branch has Android work to bring in. No Cognito sign-in path in this repo (only a test that a Cognito issuer token is rejected).
- android-native `testDebugUnitTest assembleDebug lintDebug`, shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` and `npm test` (344 pass) green. Both `.debug` APKs reinstalled on the TECNO KM4 (14840705AJ005129) and launched; both processes alive, no `FATAL EXCEPTION`.
- FABRIC_HRVST_URL still unset (no host invented); AdMob on existing in-repo / Google TEST IDs. Store-launch items unchanged.

## Store launch, Expo app (feat/fabric-android-8h-claude-build, 2026-12-03)

- **Cognito**: no Cognito sign-in path, provider, setting or dependency remains in this repo. The only mention is a test that a Cognito-issued token is rejected (`app/src/core/cid.test.ts`).
- **Account deletion and privacy link** in the Expo app (signed-in screen): "Delete account" asks twice, signs out, and opens `https://infinitumfabric.app/account/delete`; "Privacy policy" opens `https://infinitumcorporation.ai/privacy-policy`. Same URLs as android-native (`app/src/core/store.ts`, tested).
- **iOS privacy manifest** in `app/app.json` (`ios.privacyManifests`): no tracking, UserDefaults reason CA92.1, collected data Cumulus ID user ID (app functionality) and device ID (third-party advertising, not linked). `ios.config.usesNonExemptEncryption: false`. The app has no iOS project yet (no `ios/` folder), so the manifest is applied at prebuild time.
- **ATT**: iOS ads are non-personalized until App Tracking Transparency is wired (`personalizedAllowed` in `app/src/core/ads.ts`, tested). Android keeps UMP consent. ATT itself is not implemented; needs a decision and `expo-tracking-transparency` before personalized iOS ads.
- **Sign-in copy** on the Expo sign-in screen names Google and Apple inside Cumulus ID. No direct Google/Apple buttons until the authorize `provider=` hint exists (Cumulus ID server work in infinitum-nexus, not in this repo).
- Gate: `app` typecheck and `test:core` (43 pass); android-native `testDebugUnitTest assembleDebug lintDebug` green; shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` green; root `npm test` green.
- Open for William: Apple Sign-in on the Cumulus ID server (APPLE_* secrets, deploy OK), HRVST consent gate decision, production AdMob IDs, iOS bundle ID and signing (Apple team WBD4HHG5RP) before an iOS build.

## Round 16, 3 Dec 2026 (Cognito removal guard, Android gate)

- **Cognito guard test**: `app/src/core/no-cognito.test.ts` fails if any non-test app source mentions Cognito, and checks that the sign-in screen offers Cumulus ID and "Create a Cumulus ID" only. The repo itself already had no Cognito sign-in path, provider, `COGNITO_*` setting or dependency.
- Gate: `app` `test:core` 45 pass, typecheck clean. android `:shell:assembleDebug :shell:testDebugUnitTest` green. android-native `assembleDebug testDebugUnitTest` green (lint not re-run this round).
- On-device smoke test, TECNO KM4 (14840705AJ005129): `com.infinitum.fabric.debug` and `app.infinitumfabric.client.debug` installed with `install -r`, launched, both processes alive, zero `FATAL EXCEPTION` in logcat. Release applicationIds unchanged.
- HRVST: `FABRIC_HRVST_URL` / `EXPO_PUBLIC_HRVST_URL` still unset (no host invented), so collection stays idle.
- Store-launch gaps still open: direct Google/Apple buttons (waiting on `provider=` in Cumulus ID authorize), in-app delete for the Android native client (verify), ATT for iOS, HRVST consent gate decision for store review (William).

## Round 17, 3 Dec 2026 (store-rule audit and Android gate)

- **Gate (all green, this round):** android-native `testDebugUnitTest assembleDebug lintDebug` and shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` pass (0 failures). Root `npm test` 346 tests, 344 pass, 0 fail. `app` `test:core` 45 pass. Build outputs stay untracked.
- **Cognito (store rule 0):** no Cognito sign-in path, provider, `COGNITO_*` setting or dependency in tracked source. Only the guard test and a rejected-token test (`app/src/core/cid.test.ts`) mention it.
- **HRVST collector:** `android-native/app/src/main/assets/hrvst-usage.js`, `app/vendor/hrvst-usage.js` and `public/hrvst-usage.js` are byte-identical to the official `_wt-hrvst-claude-8h/src/collector/hrvst-usage.js`. App id `fabric` on the Expo client. `FABRIC_HRVST_URL` and `EXPO_PUBLIC_HRVST_URL` are still unset, so collection stays idle and no host is invented.
- **Account deletion (rule 2):** Expo app ("Delete account", two steps), android-native (`FabricViewModel.deleteAccount`, `StoreLinks.DELETE_ACCOUNT`) and the WebView shell (`public/app.js`, Settings) all offer it. The public page `/account/delete` is the Play deletion URL.
- **Permissions (rule 4, "declare only what is used"):** the shell's camera, microphone, location and notification permissions each back a visible feature (calls, Send > Location, notifications). Nothing is declared without a use. The android-native manifest declares only INTERNET and ACCESS_NETWORK_STATE.
- **targetSdk:** 36 on both Android targets. The debug build type keeps `applicationIdSuffix ".debug"`; release IDs are unchanged.
- **ATT (iOS):** personalized ads stay off on iOS until ATT is granted (`personalizedAllowed` in `app/src/core/ads.ts`, tested). ATT itself is still not wired, and the Expo project has no iOS target yet.
- **Still open, each needs William's decision or another repo (none changed here):**
  - HRVST consent gate for store review (STORE-LAUNCH-RULES §5). Code left as is.
  - Direct Google and Apple buttons: need the `provider=google|apple` hint on the Cumulus ID authorize endpoint (infinitum-nexus, outside this repo) and a redeploy of id.cumuluscloud.app.
  - Production AdMob app and ad unit IDs for FabriC++ on the Expo and shell targets. Android-native keeps its in-repo units.
  - Cumulus ID account deletion endpoint (issuer side, infinitum-nexus). The public page and in-app flows only sign out and open the page.
  - Google Play Console account location and the data safety form submission.

## Round 18, 3 Dec 2026 (Android gate, store-rule and HRVST check)

- **Gate (all green, this round):** android-native `testDebugUnitTest assembleDebug lintDebug` and shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` both BUILD SUCCESSFUL (Gradle exit 0). Root `npm test`: 346 tests, 344 pass, 0 fail, 2 skipped. `app` `test:core`: 45 pass, 0 fail. `app` `typecheck` (`tsc --noEmit`) clean.
- **On-device smoke test, TECNO KM4 (14840705AJ005129):** `app-debug.apk` (`app.infinitumfabric.client.debug`) and `shell-debug.apk` (`com.infinitum.fabric.debug`) installed with `install -r`, launched, both processes alive after 12 s, `FATAL EXCEPTION` count 0 in logcat. Release applicationIds unchanged; no user app was uninstalled and no account was touched.
- **Cognito (store rule 0):** still no Cognito sign-in path, provider, `COGNITO_*` setting or dependency in tracked source (guard test `app/src/core/no-cognito.test.ts` and rejected-token test `app/src/core/cid.test.ts` only).
- **HRVST:** collection stays idle. `FABRIC_HRVST_URL` and `EXPO_PUBLIC_HRVST_URL` are unset; no host is invented. Consent gate is still not added (STORE-LAUNCH-RULES §5 decision pending from William). Notes for store review: the HRVST collector runs on every launch once a Cumulus ID token is present, with no opt-in. Builds that would need a consent gate before store submission: android-native (`HrvstShare.kt`), the WebView shell (`public/hrvst-boot.js`), and the Expo app (`app/src/core/hrvst.ts`).
- **AdMob:** unchanged this round. Expo uses Google TEST units (`app/src/core/ads.ts`, `app/app.json`). android-native uses its in-repo release units, and the WebView shell uses TEST units unless `FABRIC_ADMOB_*` is set.
- **Still open, outside this repo or needing William:** Cumulus ID `provider=google|apple` hint (infinitum-nexus `packages/cid`) before direct Google/Apple buttons; ID server redeploy and Apple credentials (William's OK); production AdMob IDs for the Expo and shell targets; ATT for iOS; `ITSAppUsesNonExemptEncryption` decision for the iOS/macOS app; Play Console data-safety submission.

## Round 19, 3 Dec 2026 (Android gate, on-device smoke test, store-rule status)

- **Gate (all green, this round):** android-native `testDebugUnitTest assembleDebug lintDebug` BUILD SUCCESSFUL (exit 0). Shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` BUILD SUCCESSFUL (exit 0). No code changed this round, so no new unit tests were added.
- **On-device smoke test, TECNO KM4 (14840705AJ005129):** `shell-debug.apk` (`com.infinitum.fabric.debug`, versionCode 25) and `app-debug.apk` (`app.infinitumfabric.client.debug`) installed with `install -r`, launched, both processes alive after 12 s, `FATAL EXCEPTION` count 0 in logcat. Release applicationIds unchanged; no user app uninstalled; no account touched.
- **Cognito (store rule 0):** still no Cognito sign-in path, provider, `COGNITO_*` setting or dependency in tracked source. Only `app/src/core/no-cognito.test.ts` and `app/src/core/cid.test.ts` mention it.
- **HRVST:** the official collector is vendored (android-native `assets/hrvst-usage.js`, `FabricViewModel` sends `appOpen` on launch through `HrvstShare.kt`). It stays idle because `FABRIC_HRVST_URL` and `EXPO_PUBLIC_HRVST_URL` are unset; no host is invented. Consent gate still not added (STORE-LAUNCH-RULES §5, pending William).
- **Still open, outside this repo or needing William:** Cumulus ID `provider=google|apple` hint and ID server redeploy (infinitum-nexus); Apple credentials on the ID server; production AdMob IDs; ATT for iOS and the iOS target (no `ios/` project yet, so `PrivacyInfo.xcprivacy` is applied at prebuild from `app/app.json`); HRVST consent decision; Play Console data-safety submission.

## Round 20, 3 Dec 2026 (iOS App Tracking Transparency wired)

- **ATT (store rule 3)**: `expo-tracking-transparency` 58.0.2 added to `app/`, with the `userTrackingPermission` string in `app/app.json`. `app/src/AdBanner.tsx` asks for ATT on iOS only, after UMP consent and before the SDK starts. Personalized iOS ads are served only when ATT is granted (`personalizedAllowed` in `app/src/core/ads.ts`); any other outcome stays non-personalized. Tests: `app/src/core/ads.test.ts` (plugin string present, iOS needs ATT).
- **Open for William**: `app/app.json` `ios.privacyManifests.NSPrivacyTracking` is still `false`. Now that the app asks for ATT, confirm whether the app itself counts as tracking; if yes, flip it and add tracking domains. Not changed here.
- **Gate (this round)**: android-native `testDebugUnitTest assembleDebug lintDebug` BUILD SUCCESSFUL; shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` BUILD SUCCESSFUL; `app` `typecheck` clean and `test:core` 46 pass; root `npm test` 346 tests, 344 pass, 0 fail, 2 skipped. One earlier root run failed `test/scale.test.js` ("audio always does", a 10 s timing test under load); a rerun passed, so it is timing-sensitive, not a regression from this round.
- **HRVST**: unchanged. `FABRIC_HRVST_URL` and `EXPO_PUBLIC_HRVST_URL` still unset; no consent gate added (STORE-LAUNCH-RULES §5, William's decision).
- **On-device smoke (round 20)**: TECNO KM4 (14840705AJ005129). `shell-debug.apk` (`com.infinitum.fabric.debug`) and `app-debug.apk` (`app.infinitumfabric.client.debug`) installed with `install -r` (Success), launched, both processes alive after 12 s (pids 25090, 25229), `FATAL EXCEPTION` count 0 in logcat and crash buffer. No user app uninstalled; no account touched.

## Round 21, 3 Dec 2026 (Android gate, on-device smoke test, store-rule status)

- **Gate (all green, this round):** android-native `testDebugUnitTest assembleDebug lintDebug` BUILD SUCCESSFUL. Shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` BUILD SUCCESSFUL. `app` `typecheck` clean and `test:core` 46 pass, 0 fail. Root `npm test`: 346 tests, 344 pass, 0 fail, 2 skipped on rerun.
- **Flaky test, not a regression:** on the first root run `test/scale.test.js` ("sfu cluster: separate node processes", a timing test that waits for media across nodes) timed out under load. Run alone it passed (2.7 s), and the full suite passed on rerun. Same flake as round 20.
- **On-device smoke test, TECNO KM4 (14840705AJ005129):** `shell-debug.apk` (`com.infinitum.fabric.debug`) and `app-debug.apk` (`app.infinitumfabric.client.debug`) installed with `install -r` (Success), launched, both processes alive after 12 s (pids 2796, 2970), `FATAL EXCEPTION` count 0 in logcat, crash buffer empty. Release applicationIds unchanged; no user app uninstalled; no account touched.
- **Cognito (store rule 0):** still no Cognito sign-in path, provider, `COGNITO_*` setting or dependency in tracked source. Only `app/src/core/no-cognito.test.ts` and `app/src/core/cid.test.ts` mention it.
- **origin/main:** nothing new. No other feat/* branch has Android work to bring in.
- **HRVST:** unchanged. `FABRIC_HRVST_URL` and `EXPO_PUBLIC_HRVST_URL` are still unset; no host is invented; collection stays idle. No consent gate added (STORE-LAUNCH-RULES §5, William's decision, already in `_WILLIAM-6H-QUEUE.md`).
- **Still open, each needs William or another repo (no code change possible here):** Cumulus ID `provider=google|apple` hint and ID server redeploy with the Apple credentials (infinitum-nexus); production AdMob IDs for the Expo and shell targets; `NSPrivacyTracking` in `app/app.json` (William's call after ATT); iOS target creation (no `ios/` project yet); Play Console account and data-safety submission.

## Round 22, 3 Dec 2026 (512-bit encryption for FabriC++)

- **Cognito (store rule 0):** still none in tracked source; the guard test (`app/src/core/no-cognito.test.ts`) stays.
- **fabric-enc-v2 at rest (`shared/enc512.js`)**: 512-bit master key (64 bytes) from the key store; HKDF-SHA-512 sub-keys per user/org/unit, object and purpose; two independent 256-bit keys in a cascade (AES-256-GCM inside, ChaCha20-Poly1305 outside), fresh 96-bit nonce per layer; both tags verified on read. Migration helpers `migrateToV2` and `openAny` re-seal legacy values on write. Tests `test/enc512.test.js` (11): round trip, flipped bit at every byte fails, wrong key and wrong label fail, AAD bound, distinct sub-keys, 20,000 nonces unique, base64url text form, migration, malformed input. It is called "512-bit key material (AES-256-GCM + ChaCha20-Poly1305 cascade, HKDF-SHA-512)", never "AES-512".
- **FabriC++ end-to-end (`shared/e2e512.js`, suite `fabric-e2e-512-v2`)**: hybrid ephemeral X448 + ML-KEM-1024; both secrets go through HKDF-SHA-512 into the message key; the same cascade seals the content; the packet is signed with Ed448 and the sender must match the directory key; safety numbers are symmetric (12 groups of 5 digits). Tests `test/e2e512.test.js` (9): round trip, tamper at header/body/signature, wrong recipient, sender and context binding, server sees ciphertext only, fresh ephemerals, key rotation, safety number, context validation.
- **Libraries**: `@noble/ciphers` and `@noble/hashes` (2.4.0) added as direct dependencies. All use vetted @noble code loaded through `shared/noble.js`. The relay's `/vendor/noble/` route now also serves `ciphers`.
- **Gate (this round):** root `npm test` 366 tests, 364 pass, 0 fail, 2 skipped. android-native `testDebugUnitTest assembleDebug` and shell `:shell:testDebugUnitTest :shell:assembleDebug` BUILD SUCCESSFUL. No Android code changed.

### Still open for 512-bit and E2E

- **Not wired into clients or storage yet.** `enc512` is not used by the message DB, attachments or `server/backup.js` (still AES-256-GCM); migrating those needs a decision on the on-disk format and a migration command.
- **E2E is not in the live message path.** Chats still use the existing ratchet (`shared/ratchet.js`, AES-GCM). `e2e512` is a module with tests; switching the protocol and the mail path needs a version gate for older clients.
- **Group sender keys are not built.** The re-keying on membership change is still to do.
- **X448 vs ML-KEM split on platforms:** Android and iOS hybrid paths are not implemented; web/Node only so far.
- **Ed448 on Android and iOS** needs a vetted library on those platforms (Tink/BouncyCastle or CryptoKit), not built.
- **Key storage**: private keys must live in the OS keystore or secure enclave; the module returns them to the caller and does not store them.

## Round 23, 3 Dec 2026 (backup fabric-enc-v2, gates, ship checklist)

- **Backups (`server/backup.js`)**: Supabase snapshots seal as `FBK2` (fabric-enc-v2 cascade, HKDF-SHA-512) under a 64-byte `FABRIC_BACKUP_KEY`. Legacy 32-byte keys still write and read `FBK1`; `FABRIC_BACKUP_LEGACY_KEY` migrates old snapshots. Commit `b069b8d`. Tests: `test/backup-v2.test.js` and `test/backup.test.js`, 9/9 pass.
- **Gate**: root `npm test` passes except a one-off timeout in `test/pq-ratchet.test.js` under full-suite load (passes alone, 4/4). `npm audit` is clean at root, `app/` and `core/`. android-native `:app:testDebugUnitTest :app:assembleDebug :app:lintDebug` BUILD SUCCESSFUL. WebView shell `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` BUILD SUCCESSFUL (exit 0).
- **Dependabot**: GitHub reports 14 alerts (13 high) on the default branch `main`. This branch audits clean; they clear on merge, which was not done.

### Ship checklist

Done and verified in this branch:
- Cognito: not offered anywhere in shipping source (guard test `app/src/core/no-cognito.test.ts`).
- Sign-in names Google and Apple inside Cumulus ID; no app-local password or PIN.
- In-app account deletion on the Expo app, android-native and the WebView shell; public `/account/delete` page.
- Privacy: iOS privacy manifest in `app/app.json`; ATT before personalized iOS ads; UMP on Android; `docs/play-data-safety.md`.
- Android: targetSdk 36; debug builds use `applicationIdSuffix ".debug"`; release application IDs unchanged.
- Backups and at-rest: relay Supabase snapshots use fabric-enc-v2 (`FBK2`).

Not done, and what it needs:
- William: HRVST consent decision (gate or no store collection). Production AdMob app and ad unit IDs (Expo and shell). `NSPrivacyTracking` decision. A 64-byte `FABRIC_BACKUP_KEY` set on the relay (the 32-byte key is legacy). Merge of this branch to `main`, which clears the Dependabot alerts. Play Console and App Store accounts and data-safety submission.
- Cumulus ID `provider=google|apple` authorize hint and redeploy (infinitum-nexus, outside this repo).
- Engineering: client message DB, attachments and local backups not yet on fabric-enc-v2; `e2e512` not wired into the live message path; group sender keys; X448 + ML-KEM-1024 on Android and iOS.

## Round 24, 3 Dec 2026 (store-rule audit, gates, on-device smoke)

- **Gate (all green, this round):** `app` `npm run typecheck` clean; `app` `test:core` 46 pass, 0 fail. Root `npm test`: 372 tests, 370 pass, 0 fail, 2 skipped. android-native `./gradlew testDebugUnitTest assembleDebug lintDebug` BUILD SUCCESSFUL (exit 0). WebView shell `./gradlew :shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` BUILD SUCCESSFUL (exit 0). No Android source changed this round; the gate was re-run to confirm the branch.
- **On-device smoke test, TECNO KM4 (14840705AJ005129):** `app-debug.apk` (`app.infinitumfabric.client.debug`) and `shell-debug.apk` (`com.infinitum.fabric.debug`, versionCode 25, targetSdk 36) installed with `install -r` (Success), launched, both processes alive after 15 s, `FATAL EXCEPTION` count 0 in logcat. Release applicationIds unchanged; no user app uninstalled; no account touched.
- **Cognito (store rule 0):** re-checked across the whole repo (excluding `node_modules` and build outputs). Shipping source has no Cognito sign-in path, provider, `COGNITO_*` setting or dependency. Remaining mentions: `app/src/core/no-cognito.test.ts` (guard) and the rejected-token case in `app/src/core/cid.test.ts`.
- **iOS required-reason APIs (store rule 3):** `app/app.json` declares UserDefaults (CA92.1) at app level. A scan of `App.tsx` and `app/src` found none of the other listed categories (file timestamp, system boot time, disk space). The SDKs in use ship their own `PrivacyInfo.xcprivacy` (react-native, expo-constants, expo-file-system), so the app-level list needs no change. Re-check when the iOS project is generated at prebuild and when dependencies change.
- **Amplitude (standing rule):** the landing page (`landing/public/amplitude-boot.js`, `amplitude.vendor.js`) already loads Amplitude. The Expo app, Android and the WebView shell have no Amplitude SDK. Whether FabriC++ counts as a "new" app under that rule is William's call (queued). Its Amplitude options were not reviewed this round.
- **Account deletion page:** `landing/public/account/delete.html` exists, matching the Play deletion URL used by the apps.
- **Still open, unchanged this round (see Ship checklist above):** HRVST consent gate decision (store rule 5); production AdMob IDs; `NSPrivacyTracking`; Cumulus ID `provider=google|apple` hint and redeploy; Play Console and App Store accounts; `FABRIC_BACKUP_KEY` 64-byte key; client message DB, attachments and `e2e512` wiring; group sender keys; X448 + ML-KEM-1024 on Android and iOS.

## Round 25, 3 Dec 2026 (gate check, no source changes)
- Root \
pm test\: 369 pass, 0 fail, 3 skipped.
- \pp\ \
pm run test:core\: 46 pass, 0 fail. \
pm run typecheck\: passes.
- \ndroid/\ (shell) \gradlew assembleDebug testDebugUnitTest\: BUILD SUCCESSFUL (tasks were up to date from the previous build of unchanged sources).
- Cognito: still absent from shipping source; guard tests stay.
- Debug builds use \pplicationIdSuffix ".debug"\ (already in \ndroid/shell/build.gradle.kts\).
- Not done this round: store rules 1-5 (Cumulus ID Google/Apple inside sign-in, in-app account deletion, PrivacyInfo.xcprivacy, Play data safety doc), 512-bit \abric-enc-v2\ at-rest encryption, FabriC++ E2E scheme, android-native gate run. Each needs its own scoped pass.

## Round 26, 3 Dec 2026 (gate re-run, on-device smoke, no source changes)
- **Gate (all green):** root `npm test`: 372 tests, 370 pass, 0 fail, 2 skipped. `app` `npm run typecheck` clean; `app` `npm run test:core` 46 pass, 0 fail. android-native `./gradlew :app:testDebugUnitTest :app:assembleDebug :app:lintDebug` BUILD SUCCESSFUL. WebView shell `./gradlew :shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` BUILD SUCCESSFUL.
- **On-device smoke, TECNO KM4 (14840705AJ005129):** `shell-debug.apk` (`com.infinitum.fabric.debug`) and `app-debug.apk` (`app.infinitumfabric.client.debug`) installed with `install -r` (Success), launched, both processes alive after 15 s, `FATAL EXCEPTION` count 0 in both the main and crash logs. Release application IDs unchanged; no user app uninstalled; no account touched.
- **Cognito (store rule 0):** still absent from shipping source; guard tests stay.
- **Stub scan:** no TODO or placeholder screens in shipped app code. `app/src/FirmSuite.tsx` shows "COMING SOON" only as the designed early-access state of the FIRM card (the link still opens), not a dead end.
- **Not done this round (unchanged, each needs its own scoped pass or a decision):** fabric-enc-v2 for the local message DB, attachments and local backups; `e2e512` in the live message path with a version gate; group sender keys; X448 + ML-KEM-1024 on Android and iOS; Cumulus ID `provider=google|apple` hint (infinitum-nexus, outside this repo); HRVST consent gate decision (store rule 5); Amplitude for FabriC++ (queued for William); production AdMob IDs; `NSPrivacyTracking`.

## Round 27, 3 Dec 2026 (group sender keys, fabric-sender-512-v1)

- **Group sender keys (`shared/sender-keys.js`)**: each member's chain starts from a random 64-byte key and advances by HKDF-SHA-512 (message key per index, next chain key). Each message is sealed with the fabric-enc-v2 cascade (`shared/enc512.js`) under that message key. A membership change starts a new epoch with fresh chain keys, so a removed member cannot read later messages. Out-of-order delivery is allowed up to 1000 skipped messages. Tests: `test/sender-keys.test.js` (7/7).
- **Not wired yet**: distribution of chain keys (sealed per recipient with `e2e512`) and the group UI/storage path are still to do. The live group path does not use this module.
- **Gate**: root `npm test` 379 tests, 376 pass, 1 fail, 2 skipped. The one failure is `sfu: every member receives every other member` (33 s, load-timeout flake, already noted in earlier rounds); it passes alone (`test/sfu.test.js`, 5/5). No Android source changed this round, so the Android gate was not re-run.

## Round 28, 3 Dec 2026 (group sender-key distribution, fabric-sender-dist-512-v1)

- **Distribution (`shared/sender-distribution.js`)**: a member seals its current 64-byte sender chain key to each other member with `shared/e2e512.js` (hybrid X448 + ML-KEM-1024, Ed448-signed). The payload carries the group id, sender id, epoch and chain index. The context string binds the packet to the group and epoch, so a packet cannot be replayed into another group or epoch. `openSenderKey` checks the sender's Ed448 key against the key directory and returns a receiver state for `shared/sender-keys.js`.
- **Tests (`test/sender-distribution.test.js`, 8 cases)**: round trip into group messages; the relay sees only ciphertext (the chain key bytes never appear in a packet); a wrong recipient cannot open it; a tampered packet fails; replay into another group or epoch fails; a packet from another sender key is refused; key rotation (old epoch's chain cannot read the new epoch); input validation.
- **Gate (all green this round)**: root `npm test` 379 tests, 377 pass, 0 fail, 2 skipped (the earlier SFU load-timeout flake passed in this run). `app` `npm run typecheck` clean; `app` `npm run test:core` 46 pass, 0 fail. No Android source changed, so the Android gate was not re-run.
- **Still not wired**: the live group chat path, group storage and UI do not use sender keys yet. Re-keying on membership change needs the group membership flow, which is not in this module.
- **Still open (unchanged)**: fabric-enc-v2 for the local message DB, attachments and local backups; `e2e512` in the live message path with a version gate; X448 + ML-KEM-1024 on Android and iOS; Cumulus ID `provider=google|apple` hint (infinitum-nexus, outside this repo); HRVST consent gate decision (store rule 5); production AdMob IDs; `NSPrivacyTracking`.

## Round 29, 3 Dec 2026 (Android gate and on-device smoke, no source changes)

- **Gate (all green):** android-native `./gradlew :app:testDebugUnitTest :app:assembleDebug :app:lintDebug` BUILD SUCCESSFUL. WebView shell `./gradlew :shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` BUILD SUCCESSFUL. Root `npm test` exit 0. `app` `npm run typecheck` clean; `app` `npm run test:core` 46 pass, 0 fail.
- **On-device smoke, TECNO KM4 (14840705AJ005129):** `app-debug.apk` (`app.infinitumfabric.client.debug`) and `shell-debug.apk` (`com.infinitum.fabric.debug`) installed with `install -r` (Success), launched, both processes alive after 15 s, `FATAL EXCEPTION` count 0 in the main and crash logs. Release application IDs unchanged; no user app uninstalled; no account touched.
- **HRVST:** the official collector is vendored unchanged in `android-native/app/src/main/assets/hrvst-usage.js` (identical to the HRVST repo copy). The endpoint stays unset (no FABRIC_HRVST_URL), so collection is idle until a real origin is configured.
- **Cognito (store rule 0):** still absent from shipping source; guard tests stay.
- **Still open (unchanged, each needs its own pass or a William decision):** wiring `e2e512` and sender keys into the live group path; fabric-enc-v2 for the local message DB, attachments and local backups; X448 + ML-KEM-1024 on Android and iOS; Cumulus ID `provider=google|apple` hint (infinitum-nexus); HRVST consent gate decision (store rule 5); production AdMob IDs; `NSPrivacyTracking`; Amplitude for FabriC++.

## Round 30: 512-bit audit, privacy manifest, gate (feat/fabric-android-8h-claude-build, 2026-12-03)

- **Cognito (store rule 0)**: re-verified across the whole worktree (excluding `node_modules` and build outputs). The only mentions are the guard `app/src/core/no-cognito.test.ts` and the rejected-token case in `app/src/core/cid.test.ts`. No sign-in path, provider, `COGNITO_*` setting or dependency remains.
- **Privacy manifest (store rule 3)**: `app/app.json` `privacyManifests` now declares HRVST usage as `NSPrivacyCollectedDataTypeProductInteraction` (linked, not tracking, purposes Analytics and AppFunctionality), because the Expo app runs always-on HRVST collection. New test `app/src/core/privacy-manifest.test.ts` pins this, the no-tracking flag, the UserDefaults reason CA92.1, export compliance, and the absence of Cognito. Tests: 15 pass; `tsc --noEmit` clean.
- **512-bit audit (what exists and is tested)**: `shared/enc512.js` (`fabric-enc-v2`: HKDF-SHA-512 sub-keys, AES-256-GCM then ChaCha20-Poly1305 cascade, both tags verified, migration helper) with `test/enc512.test.js`; `shared/e2e512.js` (`fabric-e2e-512-v2`: hybrid X448 + ML-KEM-1024, Ed448 signature) with `test/e2e512.test.js`; `shared/sender-keys.js` and `shared/sender-distribution.js` with tests; `server/backup.js` FBK2 backups on the cascade with `test/backup-v2.test.js`. 43 targeted tests pass.
- **Gaps still open (not done this round)**:
  - The web vault (`shared/vault.js`) seals its state with AES-256-GCM only. It is not on the cascade and does not use `fabric-enc-v2`.
  - The double ratchet (`shared/ratchet.js`) uses HKDF-SHA-256 and AES-256-GCM, not HKDF-SHA-512 and the cascade. Changing it breaks existing sessions, so it needs a version gate and a decision from William (queued).
  - Attachments and the local message store are not wrapped in `fabric-enc-v2` at rest.
  - Calls stay on SRTP/DTLS as the brief requires.
- **Gate**: relay `npm test` 385 pass, 0 fail, 2 skipped. android-native `testDebugUnitTest assembleDebug lintDebug` BUILD SUCCESSFUL. No Android source changed this round.
- **HRVST**: `FABRIC_HRVST_URL` and `EXPO_PUBLIC_HRVST_URL` are still unset. No host was invented, so collection stays idle until a real origin is configured.

## Round 31, 3 Dec 2026 (Android gate and on-device smoke, no source changes)

- **Gate (all green):** android-native `./gradlew --no-daemon :app:testDebugUnitTest :app:assembleDebug :app:lintDebug` BUILD SUCCESSFUL. WebView shell `./gradlew --no-daemon :shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` BUILD SUCCESSFUL. Root `npm test`: 387 tests, 385 pass, 0 fail, 2 skipped.
- **On-device smoke, TECNO KM4 (14840705AJ005129):** `app-debug.apk` (`app.infinitumfabric.client.debug`) and `shell-debug.apk` (`com.infinitum.fabric.debug`) installed with `install -r` (Success), launched, both processes alive after 15 s, `FATAL EXCEPTION` count 0 in the main and crash logs. Release application IDs unchanged; no user app uninstalled; no account touched.
- **Cognito (store rule 0):** still absent from shipping source. The only mentions are guard tests and the rejected-token case in `app/src/core/cid.test.ts`.
- **HRVST:** `android-native/app/src/main/assets/hrvst-usage.js` is byte-identical to the HRVST repo's `src/collector/hrvst-usage.js`. `FABRIC_HRVST_URL` is still unset, so collection stays idle.
- **Still open, needs William or a larger pass:** HRVST consent gate decision (store rule 5); production AdMob IDs; Cumulus ID `provider=google|apple` hint (infinitum-nexus); fabric-enc-v2 for the local message DB and attachments; `e2e512` and sender keys in the live group path; double ratchet still on SHA-256 (version gate needed); X448 + ML-KEM-1024 on Android and iOS; `NSPrivacyTracking`.

## Verification round, 3 Dec 2026 (12-hour build window, late morning MSK)

- **Gate re-run on the current head (04eaa0f), all green:** WebView shell `./gradlew assembleDebug testDebugUnitTest lintDebug` BUILD SUCCESSFUL (Gradle reported the tasks up to date, so the outputs match the current inputs). android-native `assembleDebug testDebugUnitTest lintDebug` BUILD SUCCESSFUL. Root `npm test`: 387 tests, 385 pass, 0 fail, 2 skipped. Expo `app`: `tsc --noEmit` clean, `npm run test:core` 49 of 49 pass.
- **On-device smoke, TECNO KM4 (14840705AJ005129):** both debug APKs installed with `install -r` (Success) and launched; both processes running after 8 s; no `FATAL EXCEPTION` in logcat.
- **Store rules checked against the code:** Cognito has no sign-in path, provider, `COGNITO_*` setting or dependency (guard tests `app/src/core/no-cognito.test.ts`, `cid.test.ts`). Sign-in copy names Google and Apple inside Cumulus ID and offers "Create a Cumulus ID"; no direct Google or Apple buttons are added, so the `GET /api/auth/providers` filter is not needed until the Cumulus ID `provider=` hint exists. Android permissions: location and camera/microphone are used by the WebView's geolocation and media prompts, so they stay declared.
- **Still open, unchanged (each needs William or another repo):** HRVST consent gate decision (store rule 5; queued in `_WILLIAM-6H-QUEUE.md`); production AdMob IDs; Cumulus ID `provider=google|apple` hint and ID server redeploy (infinitum-nexus); `NSPrivacyTracking` (William's call after ATT); fabric-enc-v2 for the client message DB and attachments; `e2e512` and sender keys in the live group path; double ratchet still on SHA-256 (needs a version gate); X448 + ML-KEM-1024 on Android and iOS.

## Round 32, 3 Dec 2026, 19:20 MSK (12-hour session gate and on-device smoke, no source changes)

- **Gate (android-native):** `./gradlew --no-daemon :app:testDebugUnitTest :app:assembleDebug :app:lintDebug` BUILD SUCCESSFUL (exit 0).
- **Gate (WebView shell, `android/`):** `./gradlew --no-daemon :shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` BUILD SUCCESSFUL (exit 0).
- **Gate (Expo `app/`):** `npm run typecheck` exit 0; `npm run test:core` 49 pass, 0 fail.
- **Gate (root `npm test`):** 387 tests, 380 pass, 2 fail, 2 skipped. Both failing groups time out at the 30 s per-test limit only under full-suite load and pass when run alone: `test/pq-ratchet.test.js` (v2/v3 ratchet cases, 30 s timeouts) and `test/sfu.test.js` / `test/sfu-regions.test.js` cluster and member-to-member cases (46 s and 42 s). Re-run in isolation: `pq-ratchet`, `ratchet`, `sfu`, `sfu-regions` files, 21 of 21 pass. The timeouts are a load flake, not a logic failure. Raising the suite timeout or serializing these files is a test-infrastructure change, left for a follow-up round.
- **On-device smoke, TECNO KM4 (14840705AJ005129):** `app-debug.apk` (`app.infinitumfabric.client.debug`) and `shell-debug.apk` (`com.infinitum.fabric.debug`, versionCode 25) installed with `install -r` (Success). Both processes started and stayed alive after 15 to 20 s (`ps` shows `app.infinitumfabric.client.debug` and `com.infinitum.fabric.debug`). `FATAL EXCEPTION` count 0 in the crash buffer and the main log. Release application IDs unchanged; no user app uninstalled; no account touched.
- **Cognito (store rule 0):** still absent from shipping source; the guard tests (`app/src/core/no-cognito.test.ts`, `app/src/core/cid.test.ts`) are the only mentions.
- **AdMob:** android-native uses the in-repo units (release IDs in `android-native/app/build.gradle.kts`; debug builds use Google TEST IDs). The WebView shell uses Google TEST IDs unless `FABRIC_ADMOB_*` / `-PfabricAdmob*` is set. No new IDs were invented.
- **HRVST:** `FABRIC_HRVST_URL` and `EXPO_PUBLIC_HRVST_URL` are still unset; no host is invented; collection stays idle. The collector is vendored in `android-native/app/src/main/assets/hrvst-usage.js`, `app/vendor/hrvst-usage.js` and `public/hrvst-usage.js`.
- **No code changed this round.** Open items are unchanged and listed under Round 23 and Round 31 above, including the store-rule 5 HRVST consent decision and the Cumulus ID `provider=google|apple` hint (infinitum-nexus, outside this repo).

## Round 33, 3 Dec 2026 (12-hour window gate, no source changes)

- **Gate (all green on this head):** root `npm test`: 387 tests, 385 pass, 0 fail, 2 skipped. Expo `app`: `npm run typecheck` exit 0; `npm run test:core` 49 pass, 0 fail. android-native `./gradlew --no-daemon :app:testDebugUnitTest :app:assembleDebug :app:lintDebug` BUILD SUCCESSFUL.
- **HRVST:** the Android client hooks `track()` in `FabricViewModel.kt` (app open, tab open, errors). `FABRIC_HRVST_URL` stays unset, so collection is idle; no host is invented.
- **Cognito (store rule 0):** still absent from shipping source; guard tests stay.
- **Still open (needs William or a larger pass):** HRVST consent gate decision (store rule 5); production AdMob IDs; Cumulus ID `provider=google|apple` hint (infinitum-nexus); the web vault (`shared/vault.js`) stays AES-GCM because WebCrypto cannot use ChaCha20 on a non-extractable key, so moving it to the cascade needs a design decision; double ratchet still on SHA-256 (version gate needed); `e2e512` and sender keys in the live group path; X448 + ML-KEM-1024 on Android and iOS; `NSPrivacyTracking`.

## Round 34, 3 Dec 2026 (gate re-run and on-device smoke, no source changes)

- **Gate (all green on this head):** android-native `./gradlew --no-daemon :app:testDebugUnitTest :app:assembleDebug :app:lintDebug` BUILD SUCCESSFUL. WebView shell `./gradlew --no-daemon :shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug` BUILD SUCCESSFUL. Root `npm test`: 387 tests, 385 pass, 0 fail, 2 skipped. Expo `app`: `npm run typecheck` exit 0; `npm run test:core` exit 0.
- **On-device smoke, TECNO KM4 (14840705AJ005129):** `app-debug.apk` (`app.infinitumfabric.client.debug`) and `shell-debug.apk` (`com.infinitum.fabric.debug`) installed with `install -r` (Success), both processes running after 15 s, `FATAL EXCEPTION` count 0. No user app uninstalled, no account touched.
- **Cognito (store rule 0):** still absent from shipping source; guard tests stay.
- **HRVST:** `FABRIC_HRVST_URL` and `EXPO_PUBLIC_HRVST_URL` still unset; no host invented; collection idle. Store rule 5 consent decision still open with William.
- **Still open (unchanged, needs a larger pass or William):** fabric-enc-v2 for the client message DB and attachments; `e2e512` and sender keys in the live group path; double ratchet on SHA-256 (needs a version gate); web vault on AES-GCM only (design decision, see Round 33); X448 + ML-KEM-1024 on Android and iOS; Cumulus ID `provider=google|apple` hint (infinitum-nexus); production AdMob IDs; `NSPrivacyTracking`.

## Round 35, 3 Dec 2026 (gate re-run, on-device smoke, Android cascade constraint; no source changes)

- **Gate (green on this head, run from a clean checkout of this branch):** android-native `./gradlew --no-daemon :app:assembleDebug :app:testDebugUnitTest :app:lintDebug` BUILD SUCCESSFUL. WebView shell `./gradlew --no-daemon :shell:assembleDebug :shell:testDebugUnitTest :shell:lintDebug` BUILD SUCCESSFUL. Root `npm test`: 387 tests, 385 pass, 0 fail, 2 skipped. Expo `app`: `npm run typecheck` exit 0, `npm run test:core` 49 pass, 0 fail. `core`: `npm ci`, typecheck exit 0, 13 tests pass.
- **On-device smoke, TECNO KM4 (14840705AJ005129):** both debug APKs installed with `install -r` (Success): `app.infinitumfabric.client.debug` and `com.infinitum.fabric.debug`. Both processes alive (pids present in `pidof`), `FATAL EXCEPTION` and `ANR in` count 0 for the two packages. Release application IDs unchanged; no user app uninstalled; no account touched.
- **Cognito (store rule 0):** still absent from shipping source. The only mentions are the guard tests (`app/src/core/no-cognito.test.ts`, `app/src/core/privacy-manifest.test.ts`, the rejected-token case in `app/src/core/cid.test.ts`) and this progress log.
- **Constraint found for the Android side of fabric-enc-v2 (not yet implemented):** `minSdk` is 26 in both Android apps. The Java/Android ChaCha20-Poly1305 cipher is documented for API 28 and up, so a native cascade on API 26 and 27 needs a vetted library (Tink or BouncyCastle) or a version gate. Check this before wiring the cascade into android-native.
- **Still open (not changed this round; each needs a larger pass or a decision from William):** fabric-enc-v2 for the client message DB and attachments; `e2e512` (`shared/e2e512.js`, hybrid X448 + ML-KEM-1024 + Ed448, tested) is not yet on the live message path; sender keys are wired only in the group path; double ratchet still on SHA-256 (needs a version gate); web vault on AES-GCM only (design decision, see Round 33); X448 + ML-KEM-1024 on Android and iOS; Cumulus ID `provider=google|apple` hint and ID server redeploy (infinitum-nexus); store rule 5 HRVST consent decision; production AdMob IDs; `NSPrivacyTracking`.

## Round 36, 4 Dec 2026 (android-native gate, no source changes)

- **Gate (green on this head):** android-native `./gradlew --no-daemon --offline :app:testDebugUnitTest :app:assembleDebug :app:lintDebug` BUILD SUCCESSFUL (exit 0, 4m 14s). Offline mode, so it does not depend on the PC's Maven TLS path.
- **Cognito (store rule 0):** tracked-file search still finds it only in `app/src/core/no-cognito.test.ts`, `app/src/core/cid.test.ts` (rejected-token case) and `app/src/core/privacy-manifest.test.ts` (guard).
- **HRVST:** `FABRIC_HRVST_URL` and `EXPO_PUBLIC_HRVST_URL` still unset; collection stays idle. Android client already hooks `track()` and `enable()` paths in `FabricViewModel.kt`.
- **Still open (needs William or another repo):** HRVST consent gate decision (store rule 5); production AdMob IDs; Cumulus ID `provider=google|apple` hint and ID server redeploy (infinitum-nexus); `NSPrivacyTracking`; fabric-enc-v2 for the client message DB and attachments; `e2e512` and sender keys in the live group path; double ratchet on SHA-256; X448 + ML-KEM-1024 on Android and iOS.

## Round 37, 4 Dec 2026 (both Android gates and on-device smoke, no source changes)

- **Gate (WebView shell, `android/`):** `./gradlew --no-daemon --offline :shell:assembleDebug :shell:testDebugUnitTest :shell:lintDebug` BUILD SUCCESSFUL (exit 0).
- **Gate (android-native):** `./gradlew --no-daemon --offline :app:testDebugUnitTest :app:assembleDebug :app:lintDebug` BUILD SUCCESSFUL (exit 0).
- **On-device smoke, TECNO KM4 (14840705AJ005129):** `app-debug.apk` (`app.infinitumfabric.client.debug`) and `shell-debug.apk` (`com.infinitum.fabric.debug`) installed with `install -r` (Success), both launched, both processes alive after 15 s. `FATAL EXCEPTION` count 0 in the crash and main buffers. No user app uninstalled, no account touched.
- **Store-rule check (read from code, unchanged):** Cognito absent from shipping source (guard tests only); account deletion present in the Android client, Expo app and landing page; UMP consent on Android (native and shell); ATT then non-personalized fallback on iOS in `app/src/AdBanner.tsx`.
- **Still open (each needs a larger pass or William):** fabric-enc-v2 for the client message DB and attachments; `e2e512` and sender keys in the live group path; double ratchet on SHA-256; X448 + ML-KEM-1024 on Android and iOS; Cumulus ID `provider=google|apple` hint and ID server redeploy (infinitum-nexus); HRVST consent gate decision (store rule 5); production AdMob IDs; `NSPrivacyTracking`.
