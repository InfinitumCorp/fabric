# Release notes: FabriC++ (feat/fabric-android-8h-claude-build)

Status as of 3 Dec 2026, Europe/Moscow. Branch only; nothing merged to `main`, nothing deployed.

## Changed in this round

- **Group sender-key distribution** (`shared/sender-distribution.js`): each member's chain key is sealed per recipient with the hybrid X448 + ML-KEM-1024 packet (`e2e512`), bound to group and epoch. Tests: `test/sender-distribution.test.js` (8/8). Not yet used by the live group path.

- **Backups are sealed with fabric-enc-v2 (`FBK2`).** A 64-byte `FABRIC_BACKUP_KEY` seals the Supabase snapshot
  with the AES-256-GCM + ChaCha20-Poly1305 cascade and HKDF-SHA-512 sub-keys (`shared/enc512.js`). It is 512-bit
  key material; there is no AES-512. Legacy `FBK1` snapshots still restore; `FABRIC_BACKUP_LEGACY_KEY` migrates them.
  Tests: `test/backup-v2.test.js`, `test/backup.test.js`.
- Earlier rounds (already on this branch): Cognito removed from all sign-in paths (guard test in
  `app/src/core/no-cognito.test.ts`); Cumulus ID sign-in with Google and Apple named inside it; in-app account
  deletion on the Expo app, android-native and the WebView shell; ATT on iOS before personalized ads; UMP consent on
  Android; fabric-enc-v2 at-rest module and FabriC++ hybrid E2E module (`shared/enc512.js`, `shared/e2e512.js`).

## Verified (this round)

- Root `npm test`: full run had 1 failure, a 30 s timeout in `test/pq-ratchet.test.js` under full-suite load. That file
  passes alone (4/4). Re-run the full suite before merge to confirm it is a timing flake, not a regression.
- `test/backup.test.js` + `test/backup-v2.test.js`: 9/9 pass.
- `npm audit` at root, `app/` and `core/`: 0 vulnerabilities.
- android-native `:app:testDebugUnitTest :app:assembleDebug :app:lintDebug`: BUILD SUCCESSFUL.
- WebView shell (`android/`) `:shell:testDebugUnitTest :shell:assembleDebug :shell:lintDebug`: BUILD SUCCESSFUL.

## Not in this release (see PROGRESS.md "Ship checklist")

- Client message database, attachments and local backups are not yet re-sealed with fabric-enc-v2; the relay
  Supabase backup is the only at-rest path migrated.
- The live FabriC++ message path still uses the existing ratchet. `e2e512` is tested as a module, not wired in.
- Group sender keys and X448 + ML-KEM-1024 on Android and iOS are not built.
- HRVST always-on collection has no consent gate; store builds need William's decision.

## Known issues

- GitHub reports 14 Dependabot alerts on the default branch (`main`). This branch audits clean; they clear on merge.
- Production AdMob IDs are not supplied; builds use Google TEST IDs (Expo, shell) or in-repo units (android-native).
