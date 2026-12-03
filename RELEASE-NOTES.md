# FabriC++ release notes

Current package version: 0.15.0 (`package.json`). This file lists what is in the branch `feat/consumer-parity` that is ready to ship, what has been verified, and what still needs William. Details of each round are in [PROGRESS.md](PROGRESS.md).

## Highlights in this release candidate

- **Sign-in is Cumulus ID only.** Amazon Cognito is removed from every shipped source. A test (`app/src/core/store.test.ts`) fails if Cognito is offered again. Users who already had a Cognito identity linked to a Cumulus ID keep their record and are not signed in through Cognito.
- **In-app account deletion.** The relay has a `delete_account` action; the web client, the Expo app and the native Android app link to the public page `landing/public/account/delete.html`.
- **Encrypted at rest.** Backups are written in the `fabric-enc-v2` format (FBK2): AES-256-GCM and ChaCha20-Poly1305 cascade with independent 256-bit keys, HKDF-SHA-512 sub-keys, and a 64-byte master key. The local vault state uses the same format. This is documented as "512-bit key material", not as "AES-512", because no such cipher exists.
- **Post-quantum key agreement modules.** Hybrid X448 + ML-KEM-1024 and Ed448 signatures are implemented and tested as modules. They are not yet used in the live message path (see "Still open").
- **Private number lookup.** The web client finds contacts by number through an RFC 9497 OPRF lookup, so the relay does not receive phone numbers in clear.
- **On-device translation** for a set of language pairs using pinned ONNX models (`tools/pin-models.mjs`).
- **Analytics.** Amplitude page views and sessions only, as the store rules require.
- **Usage collection (HRVST).** The official collector is vendored unchanged. It stays idle until a real HRVST origin is configured (`FABRIC_HRVST_URL` / `EXPO_PUBLIC_HRVST_URL`). See "Still open" for the consent decision.
- **Android.** Shell `versionCode` is 25 (above the 24 already on the test phone). Debug builds use `applicationIdSuffix ".debug"` so they install beside the release app. Release application IDs are unchanged.
- **Desktop.** Electron fuses hardened for packaged builds (no `ELECTRON_RUN_AS_NODE`, no `NODE_OPTIONS`, no `--inspect`, asar integrity checked).

## Verified in this round (2026-12-03)

- Relay: `npm test` 436 tests, 434 pass, 0 fail, 2 skipped.
- Expo app: `npm run typecheck` clean; `npm run test:core` 48 pass, 0 fail.
- Android shell and native: `assembleDebug`, `testDebugUnitTest` and `lintDebug` BUILD SUCCESSFUL.
- Both debug APKs (`com.infinitum.fabric.debug`, versionCode 25, and `app.infinitumfabric.client.debug`) installed on the test phone, launched, processes alive after 10 s, 0 `FATAL EXCEPTION` in logcat.
- npm audit: 0 vulnerabilities for the root, `core` and `desktop` packages. The `app` audit could not reach the registry from this PC (network error), so it is not verified this round.

## Not in this release

- AdMob production app and ad unit IDs. The repo uses Google test IDs until real IDs are supplied.
- Android release signing key and Apple signing and provisioning. No keystore is in git.
- Cumulus ID `provider=google|apple` hint, account-deletion endpoint, and Apple enablement on the live ID server. These live in `infinitum-nexus`, not this repo.
- HRVST consent gate (store rules section 5). Required by App Store 5.1.1/5.1.2 and Play User Data policy before launch unless William decides otherwise.
- Hybrid KEM in the message path, with a protocol version gate, and group sender keys.

## Needs William (not done by the build)

Each item is also one line in `C:\Users\1\Documents\GitHub\_WILLIAM-6H-QUEUE.md`.

- Decide the HRVST consent gate.
- Approve the protocol version gate for the hybrid KEM in the message path.
- Provide production AdMob IDs (app and ad units), Android upload key, and Apple signing details.
- Approve the Cumulus ID changes and the live ID server redeploy.
- Merge the pull request and run deploys. No merge or deploy was made in this session.
