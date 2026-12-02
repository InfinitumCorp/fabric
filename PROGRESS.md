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
- **Contact matching** (number linking Phase 3, the last open piece): Find people by number → **From my contacts**. Chrome's Contact Picker, or in the Android WebView shell a new `FabricShell.pickContacts()` bridge that asks for `READ_CONTACTS` at that tap only (shell 0.20.3, versionCode 24). Numbers are normalized on the device (`+`, `00`, `011`, trunk `0` or Russian `8`; under +1 only 10-digit national numbers, so foreign numbers saved without a code aren't guessed), deduplicated and capped at the relay's 200 a day, then looked up through the OPRF in batches of 50. Contact names stay on the device. Tests: `test/contact-match.test.js`; checked in Chrome against a dev relay (a picked contact found by name; no name or raw number in any WebSocket frame); shell lint and debug build pass.
- **Interface languages**: the web client ships in Russian, Ukrainian, Spanish, French, German, Portuguese, Chinese and Arabic as well as English (1301 strings each, from `@infinitum/i18n`'s extractor). `tools/i18n-catalogs.mjs` builds `public/i18n/catalogs.js` and `--check` reports missing strings, placeholder mismatches and changed product names; `test/i18n-catalogs.test.js` runs that check on every language and keeps the catalogs in step with the locale files. What people write (messages, names, posts, statuses, bot buttons, polls, files, link cards, call tiles) is marked `translate="no"` (`public/user-text.js`), so a message reading "Cancel" is never shown as "Отмена". Plurals are whole sentences for each count, so they translate. The chat list, message status and device labels translate around what people wrote (it stays as written). Short status words the extractor skips are listed under `extra` in `i18n.config.json`. The desktop shell's tray menu, spelling menu and unread count follow the same language: the page sends them over the bridge and `desktop/labels.js` checks them. Checked in Chrome in Russian and Arabic; desktop smoke test passes.
- **Burner pool restock**: with `FABRIC_BURNER_RESTOCK=n` (off by default; it spends money on the Twilio account) the relay buys up to `n` local numbers (`FABRIC_BURNER_RESTOCK_COUNTRY`, default US) with voice and SMS when the pool drops under `FABRIC_BURNER_POOL_LOW`, points them at `/api/phone/incoming` and `/api/phone/sms`, and adds them to the pool. `FABRIC_BURNER_RESTOCK_PER_DAY` is a hard cap per UTC day kept in the database, so restarts can't reset it; one restock runs at a time and stops at Twilio's first refusal. `GET /api/phone/pool` shows the cap and what was bought today. Tests: `test/burner-restock.test.js` (fake Twilio).
- Checked green: relay `npm test`, `app` core tests and typecheck, `core` tests and typecheck, desktop smoke test, `android-native` lint, unit tests and debug build.

## Open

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
