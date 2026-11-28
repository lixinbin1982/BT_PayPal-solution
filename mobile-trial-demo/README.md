# LumenX 30-Day Trial — Mobile SDK Demos

Native demos of the PayPal **Vault without purchase** flow (setup token → save payer → charge on day 30).

| Folder | Platform | SDK |
|---|---|---|
| `ios/` | iOS 17+ (SwiftUI, XcodeGen) | `paypal-ios` 2.0.1 — `PayPalWebCheckoutClient.vault(PayPalVaultRequest(setupTokenID:))` |
| `android/` | Android (Kotlin) | `paypal-web-payments` 2.3.0 — `PayPalWebCheckoutClient.vault(activity, PayPalWebVaultRequest(id))` |

Both apps talk to the demo server in the repo root (`server.js`) at `POST /api/trial/setup-token`.

Mobile clients must pass `platform: "mobile"` and `mobileScheme` (e.g. `sdk.ios.paypal` / `com.benli.trialvault`)
so the setup token gets an `experience_context` whose `returnUrl` / `cancelUrl` use the app's custom scheme —
without it PayPal redirects to the web page and the in-app authentication session never completes.

## Run

iOS:
```bash
cd ios && xcodegen generate && open TrialVaultDemo.xcodeproj
```

Android:
```bash
cd android && ./gradlew assembleDebug   # needs local.properties with sdk.dir
```

## Verified e2e (sandbox)

- iOS: vault `6xd20628rx2408403` → charge `$219` order `4TB262785R399260R` capture `2BK44512N3276424Y` COMPLETED
- Android: vault `2fa25552eb3201142` → charge `$219` order `4MJ10760NE379633G` capture `43V34858K7246464F` COMPLETED

## Screen-recording reels (2026-11-28)

`reels/ios-trial-vault-demo-cn.mp4` · `reels/android-trial-vault-demo-cn.mp4` — 1080p+/30fps, Chinese subtitles burned in.

Both demos run against the local server (`PORT=3100 node server.js` in the repo root) using the seeded trials in
`data/trial-store.json`, so the app points at `http://localhost:3100` (iOS) / `http://10.0.2.2:3100` (Android):

- iOS: `TRIAL_BASE_URL` / `TRIAL_BUYER_ID` env vars (simctl `SIMCTL_CHILD_*`)
- Android: `--es base_url ... --es buyer_id ...` intent extras

Pipeline:

```bash
scripts/demo-reset.py                      # reset seeded trials to TRIAL_ACTIVE
scripts/server-restart.sh                  # restart local server on :3100
scripts/android-record.sh charge /tmp/android-charge.mp4
# iOS: xcrun simctl io booted recordVideo + xcodebuild test -only-testing:.../DemoRecordingTests/testCharge
scripts/make-reel2.swift spec.json         # burn subtitles / cards, concat charge + cancel clips
```
