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

`reels/web-trial-vault-demo-cn.mp4` (1280×900) — 30fps, Chinese subtitles burned in.

**Real end-to-end (single trial, no splicing):** `reels/ios-trial-vault-real-cn.mp4` ·
`reels/android-trial-vault-real-cn.mp4` — one continuous run each: open PayPal → approve saving the account →
`TRIAL_ACTIVE` → simulate day 30 → `CHARGED` (real sandbox order + capture).

The older `ios-trial-vault-demo-cn.mp4` / `android-trial-vault-demo-cn.mp4` were stitched from two seeded
trials (charge clip + cancel clip) and skip the PayPal approval step — kept for reference only.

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

## Risk signals — FraudNet (web) / Magnes (mobile)

Vault and day-30 charge calls carry PayPal's `PayPal-Client-Metadata-Id` so Risk Services can see the device:

| Platform | SDK | Where |
|---|---|---|
| Web | FraudNet `fb.js` (32-char CMID per session) | `public/js/fraudnet.js`, attached in `public/js/trial.js` |
| iOS | `FraudProtection` product from `paypal-ios` (PPRiskMagnes) | `ios/Sources/ContentView.swift` — parse `correlation_id` from the JSON result |
| Android | `com.paypal.android:fraud-protection:2.3.0` | `android/.../MainActivity.kt` — `PayPalDataCollector.collectDeviceData()` |

Server side (`server.js`) accepts the header on `/api/trial/*`, stores it on the trial, and forwards it to
`/v3/vault/setup-tokens`, `/v3/vault/payment-tokens`, order create/capture and token delete.
The Vault endpoints don't expose the header in `@paypal/paypal-server-sdk`, so they go through a small
`paypalRest()` helper; orders keep using the SDK.

Verify with the server log:

```
[cmid] POST /api/trial/setup-token bf5188fd…
paypalRest POST /v3/vault/setup-tokens cmid=bf5188fd…
```

Full write-up (Chinese): `docs/30-day-trial-integration-guide.zh-CN.md` §6.
