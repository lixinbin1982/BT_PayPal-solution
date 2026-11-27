# LumenX Tactical — PayPal + Braintree Sandbox Demo

A deployable demo flashlight store (Olight-style) for demonstrating PayPal and Braintree sandbox payments to e-commerce merchants. No real charges are made.

## What's integrated

**PayPal — JS SDK v6 (frontend) + PayPal Server SDK (backend)**

- ECS (Express Checkout Shortcut): PayPal button on the **product page** and **cart page**
- **Continue method** (`commit: false` + `userAction: CONTINUE`): buyer approves in PayPal, returns to a review page on the merchant site, and payment is captured only after clicking "Complete Purchase"
- **App Switch**: on mobile the button attempts `presentationMode: "direct-app-switch"` (opens the PayPal app) with automatic fallback to `auto`; the page resumes the session via `session.hasReturned()` / `session.resume()` on return
- Server: order create / get / capture via `@paypal/paypal-server-sdk` (OrdersController)

**Braintree — braintree-web JS (frontend) + Braintree Node Server SDK (backend)**

- **Drop-in UI** on the checkout page: Card, **Venmo** (desktop QR enabled), **Google Pay** (TEST env), **Apple Pay**
- **Fastlane** accelerated checkout: email lookup → OTP for recognized members with saved card; guest enrollment otherwise (degrades gracefully if Fastlane isn't enabled on the sandbox account)
- **Google Pay & Apple Pay express buttons on the ECS flow** (product + cart pages) next to the PayPal button — wallet sheet → Braintree tokenize → server-side `transaction.sale`
- Server: client token generation, `transaction.sale` (submit for settlement), transaction lookup

**PayPal — Vault WITHOUT purchase (pre-order scenario)**

- New pre-sale product **Nova X1 Ultra** (`/product.html?id=nova-x1-presale`) with a **Reserve Now** button
- The buyer only approves **saving their PayPal account** — no order and no amount exist, so nothing can be charged
  (`POST /v3/vault/setup-tokens` → JS SDK v6 `createPayPalSavePaymentSession()` → `POST /v3/vault/payment-tokens`)
- Merchant **⚙️ Deposit settings**: `No deposit (0%)` or a percentage of the price. With a percentage, only that
  deposit is charged from the freshly vaulted account (`payment_source.paypal.vault_id` → capture); the rest is
  due before shipping
- The reservation card shows the vaulted account, payment token, deposit order/capture id, and can be cancelled
  (cancel also deletes the PayPal payment token)
- **Fulfilment (balance charge)**: when stock is ready to ship, the merchant opens ⚙️ Deposit settings →
  **Fulfilment** and clicks **Charge balance & ship** — the remaining amount is charged to the *same saved
  PayPal account* (no buyer interaction), the pre-order is marked shipped with a tracking number, and the
  reservation lists **both transactions** (deposit + balance, each with PayPal order id and capture id)
- **Production-stage deposit**: reserve at **0% today**, then when production starts press
  **🏭 Charge production deposit** (per reservation or for all) — the configured percentage of the order is
  charged to the saved PayPal account and the remaining balance is reduced automatically
- **Clear demo history** (`🧹` on the page): wipes this browser's reservation and every stored payment token so
  the next customer starts from a clean "Reserve Now" flow. The merchant modal also has
  **Clear ALL demo reservations** for kiosk-style demos. Deposit settings are kept.

**PayPal — Vault WITHOUT purchase (30-day trial scenario)**

- New trial product **Aurora S1 Pro** (`/product.html?id=aurora-s1-trial`): *try it free for 30 days, pay only if
  you keep it*
- Sign-up captures the **order details** (product description, qty, note) and the **shipping address**, then opens
  the PayPal vault-without-purchase sheet — no order, no charge on day 0
- **Day-30 charge**: the full price is charged to the saved PayPal account (demo button
  *“Merchant demo: simulate day 30 → charge”*); the reservation shows the PayPal order + capture id
- **Cancel inside 30 days**: the payment token is deleted and a prepaid **return label** is issued; nothing is charged

## Pages

`/` home · `/product.html?id=…` product · `/cart.html` cart · `/checkout.html` checkout (PayPal review mode or Braintree payment mode) · `/status.html` purchase status

Pre-order scenario page: `/product.html?id=nova-x1-presale`
Trial scenario page: `/product.html?id=aurora-s1-trial`

## Run locally

```bash
npm install
cp .env.example .env   # or use the included .env with sandbox credentials
npm start              # http://localhost:3000
```

Sandbox test card: `4111 1111 1111 1111`, any future expiry, any CVV.

## Deploy (Render)

1. Push this folder to a Git repo; Render auto-detects `render.yaml` (or create a Node web service: build `npm install`, start `npm start`).
2. Set the env vars from `.env.example` in the Render dashboard.
3. After the first deploy, set `BASE_URL` to the public URL (e.g. `https://your-app.onrender.com`) and redeploy — **required for PayPal App Switch** return/cancel URLs.

Works the same on Railway or any Node 18+ host.

## Feature requirements / caveats

- **App Switch** needs a public HTTPS URL (`BASE_URL`) and the PayPal app installed on the buyer's phone; otherwise the v6 SDK falls back to the web flow automatically.
- **Apple Pay** shows only in Safari on Apple devices over HTTPS, and the deployed domain must be registered in the Braintree control panel (Settings → Processing → Apple Pay) plus the domain-association file served. The button stays hidden when unsupported.
- **Google Pay** runs in the `TEST` environment — Chrome with a Google account signed in.
- **Venmo** sandbox: desktop shows a QR code; approve with a linked sandbox Venmo account.
- **Fastlane** must be enabled on the Braintree sandbox merchant account; the checkout shows a notice and continues without it if not.
- All pricing is computed server-side from the catalog (`data/products.js`); the client only sends `{id, qty}` pairs.

## Pre-order API (vault without purchase)

| Method | Path | Purpose |
|--------|------|---------|
| `GET`  | `/api/paypal/client-token` | Client token for the v6 SDK (required for vaulting) |
| `GET`  | `/api/presale/state?buyerId=&productId=` | Settings, deposit quote, saved account, reservation |
| `GET` / `POST` | `/api/presale/settings` | Read / update the merchant deposit policy (`none` or `percent`) |
| `POST` | `/api/presale/vault/setup-token` | Create a PayPal vault setup token (no purchase) |
| `POST` | `/api/presale/reservations` | Exchange setup token → payment token, save it, optionally charge the deposit |
| `GET`  | `/api/presale/reservations?buyerId=` | List reservations |
| `POST` | `/api/presale/reservations/:id/ship` | Charge the balance to the saved wallet and mark shipped |
| `POST` | `/api/presale/reservations/:id/production-deposit` | Charge the production-stage deposit on one pre-order |
| `POST` | `/api/presale/production/charge` | Charge the production-stage deposit on all eligible pre-orders |
| `POST` | `/api/presale/reset` | Clear purchase history (`{scope:"buyer"\|"all", buyerId}`) + delete payment tokens |
| `DELETE` | `/api/presale/reservations/:id?buyerId=` | Cancel reservation + delete the PayPal payment token |

State is persisted to `data/presale-store.json` (git-ignored) so settings and reservations survive restarts.

## 30-day trial API (vault without purchase)

| Method | Path | Purpose |
|--------|------|---------|
| `GET`  | `/api/trial/state?buyerId=&productId=` | Product, the buyer's trial and day-30 pricing |
| `POST` | `/api/trial/setup-token` | Save order details (description + shipping address) and create a vault setup token |
| `POST` | `/api/trial/confirm` | Exchange the approved setup token → payment token, start the 30-day clock |
| `POST` | `/api/trial/:id/charge` | Day-30 charge (or the demo "simulate day 30" button) |
| `POST` | `/api/trial/:id/cancel` | Cancel inside 30 days: delete payment token + issue prepaid return label |
| `GET`  | `/api/trial/list?buyerId=` | List trials (demo back-office view) |

Trial state is persisted to `data/trial-store.json` (git-ignored).

## Project structure

```
server.js                     Express server, PayPal + Braintree server SDK endpoints
data/products.js              Product catalog (server-side pricing source)
public/
  index.html                  Home / product grid
  product.html                Product detail + PayPal ECS + GPay/Apple Pay express
  cart.html                   Cart + PayPal ECS + GPay/Apple Pay express
  checkout.html               PayPal review/capture OR Braintree (Fastlane + Drop-in)
  status.html                 Purchase status (PayPal order / BT transaction lookup)
  js/store.js                 Catalog + localStorage cart
  js/paypal-ecs.js            PayPal JS SDK v6 session (continue + app switch)
  js/presale.js               Pre-order vault-without-purchase session + deposit settings
  js/trial.js                 30-day trial: order details, vault, day-30 charge / cancel + return
  js/express-wallets.js       Google Pay / Apple Pay express buttons (Braintree)
  js/braintree-checkout.js    Fastlane + Drop-in checkout
  css/style.css               Dark Olight-style theme
```
