# Google Play data safety: FabriC++

Written 2026-12-03 from the code in this repository. Fill the Play Console "Data safety" form from this file, and change this file in the same commit as any change to what the apps collect. Two Android apps ship from this repo:

| App | Application ID | What it is |
|---|---|---|
| WebView shell (`android/`) | `com.infinitum.fabric` | Loads the relay web client; adds camera, microphone, location and contact pickers, AdMob |
| Native (`android-native/`) | `app.infinitumfabric.client` | Cumulus ID sign-in, plans, AdMob, Amplitude |

Both: `targetSdk 35`, all traffic over HTTPS/WSS (plain http only to `localhost`/`127.0.0.1` in the shell for development, `network_security.xml`), `allowBackup="false"` and `dataExtractionRules` that exclude everything from cloud backup and device transfer.

## Answers for the form

**Data encrypted in transit:** yes, both apps.
**Users can request data deletion:** yes. In the app: Settings, then Delete account. Web URL for the Play listing: `https://infinitumfabric.app/account/delete` (page in `landing/public/account/delete.html`).
**Independent security review:** no.
**Committed to the Play Families policy:** no (not a children's app).

### Data collected

"Collected" means the developer's servers receive it. End-to-end encrypted content the relay cannot read (message text, files, photos, voice, locations a person sends, call media) is not collected under Play's definition and is not listed.

| Play category and type | Shell | Native | Shared with a third party | Purpose | Optional |
|---|---|---|---|---|---|
| Personal info: Email address | yes, if the person links a Cumulus ID | yes (Cumulus ID sign-in) | no | Account management | Shell: yes. Native: required to sign in |
| Personal info: Name | yes, Cumulus ID display name if linked | yes | no | Account management | as above |
| Personal info: User IDs | yes: the relay address (`@name.veil`) and the Cumulus ID subject | yes: Cumulus ID subject | no | App functionality, account management | no |
| Personal info: Phone number | only if the person links a number (SMS code through Twilio, the SMS processor) | no | Twilio, as a service provider acting for us | App functionality | yes |
| Contacts | "From my contacts" reads contacts only when tapped (`READ_CONTACTS`, asked at that moment). Numbers are normalized on the device and looked up through an oblivious lookup; the relay sees a 16-bit prefix per lookup, never a name or a number | no | no | App functionality (find people) | yes |
| App activity: App interactions | yes: HRVST usage events (`app.open`, `tab.open`, `message.send {kind, group}`, `translate.run {auto}`: names and a few small fields, never content) and Amplitude page views and sessions (web client) | yes: HRVST `app.open`; Amplitude sessions and screen views | no | Analytics | no |
| Financial info: Purchase history | plan status and checkout references (Stripe holds card data; the app never sees it) | plan status | Stripe, as payment processor | App functionality | yes |
| Device or other IDs: Advertising ID | yes (AdMob) | yes (AdMob) | yes: Google (AdMob) | Advertising | no, but ads are non-personalized unless Google's consent form (UMP) says otherwise |
| App info and performance: Crash logs, Diagnostics | yes (AdMob SDK) | yes (AdMob SDK) | yes: Google (AdMob) | Analytics, fraud prevention and security | no |

Not collected: precise or approximate location (a location a person sends is end-to-end encrypted content), photos and videos, audio files, files and docs, calendar, health, web browsing, SMS or call logs, installed apps.

Amplitude is set up with city, DMA, latitude/longitude, IP address and advertising ID tracking off on Android, and no autocapture of clicks or forms, no session replay, no remote config, no diagnostics (`FabricApplication.kt`).

### Permissions (shell)

`INTERNET`, `ACCESS_NETWORK_STATE`; `CAMERA` and `RECORD_AUDIO` for calls, voice messages and photos (asked when used); `MODIFY_AUDIO_SETTINGS`; `ACCESS_FINE_LOCATION` and `ACCESS_COARSE_LOCATION` only when sending a location; `READ_CONTACTS` only for "From my contacts". The ads SDK adds `AD_ID`. The native app asks for `INTERNET` and `ACCESS_NETWORK_STATE` only.

### What deleting an account removes

See `server/erase.js`: address and device list, prekeys, waiting envelopes, consent and counters, balance, linked phone number and burner lines (numbers rest 90 days), call history and voicemail, cloud backup, Cumulus ID link, presence, plan and checkout records, reports filed, groups and channels the account owns, and its posts, reactions and views elsewhere. A running paid plan must be cancelled first. The settlement ledger (consent receipts and payouts, hash-chained, no message content) is kept as written. The Cumulus ID itself belongs to Cumulus://ID and is managed there.

## Store review notes for William

- **HRVST consent.** HRVST usage collection is always on, with no opt-in, in every build that has it (web client in the shell, Expo app, native Android). Google Play's User Data policy and Apple's 5.1.1/5.1.2 require disclosure and, where the data is not needed for the app to work, consent. Builds that would need a consent gate before store review: `android/` (web client), `android-native/`, `app/` (iOS and Android). The code is unchanged; the gate is a decision for William.
- **Payments.** Plans are bought through Stripe Checkout in a browser. The iOS app hides plans and billing entirely (no outside payment page). Google Play's payments policy also expects Play Billing for digital goods sold in an app distributed through Play; the Android apps still link out to Stripe. That needs a decision before a Play release.
- **Production AdMob ids.** Both apps use Google's TEST ids in debug; release uses the ids already in the repo. Replace once production units exist for each application id.
