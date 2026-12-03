# Google Play data safety (FabriC++ Android)

Matches the code on `feat/fabric-android-8h-claude-build`. Update it in the same commit as any change to what the apps collect or share. Covers both Play listings: the WebView shell (`com.infinitum.fabric`, `android/`) and the native client (`app.infinitumfabric.client`, `android-native/`).

Privacy policy URL: https://infinitumcorporation.ai/privacy-policy
Account deletion URL (Play Console "Delete account URL"): https://infinitumfabric.app/account/delete
In-app deletion: Settings, then **Delete account** (native: Settings screen; shell: Settings, Privacy and security, "Account and privacy").

## Security practices

| Question | Answer | Why |
|---|---|---|
| Data encrypted in transit | Yes | HTTPS to the relay, Cumulus ID, revenue API, Amplitude, HRVST, AdMob. Native app has `usesCleartextTraffic=false`. |
| Way to request data deletion | Yes | In-app Delete account and the public page above. |
| Message content | Not collected | End-to-end encrypted on the device; the relay stores ciphertext only. |

## Data collected

| Data type | Collected | Shared | Purpose | Optional | Notes |
|---|---|---|---|---|---|
| Name / user ID / email address | Yes | No | Account management, app functionality | No | From Cumulus ID sign-in (username, handle, email, Cumulus ID). Held on the device and at Cumulus ID. |
| App interactions (page views, sessions) | Yes | No | Analytics | No | Amplitude, US region. Autocapture, session replay, remote config, IP tracking, city/DMA/location and advertising ID are off. Native app only; the shell's web page does the same through the vendored browser SDK. |
| App interactions (fixed event names such as `app.open`, `tab.open`, `message.send {kind}`) | Yes | No | Analytics, app functionality | No | HRVST usage collection into the person's Infinitum user file, authorized with their Cumulus ID token. Idle until `FABRIC_HRVST_URL` is set. **Needs a consent decision, see below.** |
| Crash logs / diagnostics | Yes | No | Analytics | No | HRVST `error.app` events for earlier crashes and ANRs (reason code, no stack text or identifiers). |
| Device or other IDs | Yes, ads only | Yes (Google AdMob) | Advertising | Yes | The advertising ID is used by AdMob only after the UMP consent form allows it. Without consent, non-personalized ads only. |
| Approximate location | Shell: only if the person allows a location prompt from a page | No | App functionality | Yes | The shell declares coarse and fine location for shared locations in chat; nothing is collected in the background. Native app: none. |
| Photos, audio, video | Shell: only while taking a photo or on a call | No | App functionality | Yes | Camera and microphone are used for photos, QR scans and calls. Media goes end-to-end encrypted or peer to peer. |
| Purchase history | Yes (when a paid plan is bought) | Yes (Stripe) | App functionality | Yes | Stripe Checkout in a Custom Tab; the app never sees card data. |
| Messages, contacts, files | Not collected | - | - | - | Stay on the device or are end-to-end encrypted. |

## Data shared

- **Google AdMob** (ads shown on Status and public channels only): ad ID and device/diagnostic data, purpose Advertising, after UMP consent. The unit IDs are Google TEST units until production IDs are supplied.
- **Stripe** (paid plans): handled on Stripe's page, not by the app.
- Nothing else is sold or shared. HRVST packets are not listed, licensed or sold from this app.

## Permissions (declared, with use)

| Permission | Shell | Native | Use |
|---|---|---|---|
| INTERNET, ACCESS_NETWORK_STATE | yes | yes | Reach the relay and sign-in |
| CAMERA | yes | no | Photos, QR scan, video calls |
| RECORD_AUDIO, MODIFY_AUDIO_SETTINGS | yes | no | Voice and video calls, voice messages |
| POST_NOTIFICATIONS | yes | no | New-message notifications (asked when switched on in Settings) |
| ACCESS_COARSE_LOCATION, ACCESS_FINE_LOCATION | yes | no | Sharing a location in chat |
| AD_ID (merged from Google Mobile Ads) | yes | yes | AdMob; declare "uses advertising ID: yes, advertising" in Play Console |

## Platform

- `targetSdk` 36 (Play needs 35 or higher), `compileSdk` 36. Both apps back up nothing (`allowBackup=false`, data extraction rules).
- Release builds are Android App Bundles: `./gradlew bundleRelease` (native) and `./gradlew :shell:bundleRelease` (shell). Signing keys stay out of git.

## Open: consent for HRVST collection

HRVST collection is built in and always on by William's direction (no opt-in). Google Play's User Data policy and Apple 5.1.1/5.1.2 require disclosure and consent for this kind of collection. Until William decides, HRVST code is unchanged and nothing new was added. A store review would need a consent gate for:

- `android-native` (`HrvstUsage`, starts at sign-in) and the shell's web client (`public/hrvst-boot.js`, starts at Cumulus ID sign-in).
- Both stay idle while `FABRIC_HRVST_URL` is unset, which is the case in every build today.
