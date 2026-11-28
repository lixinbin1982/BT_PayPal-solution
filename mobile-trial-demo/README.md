# LumenX 30-Day Trial — Mobile SDK Demos

Native demos of the PayPal **Vault without purchase** flow (setup token → save payer → charge on day 30).

| Folder | Platform | SDK |
|---|---|---|
| `ios/` | iOS 17+ (SwiftUI, XcodeGen) | `paypal-ios` 2.0.1 — `PayPalWebCheckoutClient.vault(PayPalVaultRequest(setupTokenID:))` |
| `android/` | Android (Kotlin) | `paypal-web-payments` 2.3.0 — `PayPalWebCheckoutClient.vault(activity, PayPalWebVaultRequest(id))` |

Both apps talk to the demo server in the repo root (`server.js`) at `POST /api/trial/setup-token`.

Mobile clients must pass `mobileScheme` (e.g. `sdk.ios.paypal` / `com.benli.trialvault`) when creating the
setup token, so its `experience_context.return_url` / `cancel_url` use the app's custom scheme — without it
PayPal redirects to the web page and the in-app authentication session never completes.

## Run

iOS:
```bash
cd ios && xcodegen generate && open TrialVaultDemo.xcodeproj
```

Android:
```bash
cd android && JAVA_HOME=$(/usr/libexec/java_home -v 17) gradle assembleDebug   # needs local.properties with sdk.dir
```

## Verified e2e (sandbox)

- iOS: buyer `190113266-test@qq.com` → approval → charge `$219` order `9W081217JL3431118` capture `0AE52604KR831180E` COMPLETED
- Android: buyer `190113266-test@qq.com` → approval → charge `$219` order `0HE37851X94481731` capture `5YW85984YR9957912` COMPLETED

## Screen-recording reels

Three videos, Chinese subtitles burned in, 30 fps:

| File | What it shows |
|---|---|
| `reels/web-trial-vault-demo-cn.mp4` | Web: product page → PayPal login → approve → trial active → day-30 charge → cancel |
| `reels/ios-trial-vault-real-cn.mp4` | iOS: PayPal approval → TRIAL_ACTIVE → charge → CHARGED (real sandbox order/capture) |
| `reels/android-trial-vault-real-cn.mp4` | Android: PayPal approval → TRIAL_ACTIVE → charge → CHARGED (real sandbox order/capture) |

Both mobile reels are single continuous runs (no splicing) against the local demo server with real PayPal sandbox calls.

## Risk signals — FraudNet (web) / Magnes (mobile)

Vault and day-30 charge calls carry PayPal's `PayPal-Client-Metadata-Id` so Risk Services can see the device:

| Platform | SDK | Where |
|---|---|---|
| Web | FraudNet `fb.js` (32-char CMID per session) | `public/js/fraudnet.js`, attached in `public/js/trial.js` |
| iOS | `FraudProtection` product from `paypal-ios` (PPRiskMagnes) | `ios/Sources/ContentView.swift` — parse `correlation_id` from the JSON result |
| Android | `com.paypal.android:fraud-protection:2.3.0` | `android/app/src/main/java/com/benli/trialvault/MainActivity.kt` — `PayPalDataCollector.collectDeviceData()` |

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
