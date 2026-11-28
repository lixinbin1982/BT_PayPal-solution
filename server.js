/**
 * LumenX Tactical - PayPal + Braintree sandbox demo store
 *
 * Server integrations:
 *  - PayPal Server SDK (@paypal/paypal-server-sdk) -> Orders v2 create / get / capture
 *  - Braintree Server SDK (braintree)              -> clientToken.generate / transaction.sale
 *
 * Frontend integrations (see /public):
 *  - PayPal JS SDK v6 (web components) with ECS "Continue" flow + App Switch
 *  - Braintree Drop-in (card / Venmo / Apple Pay / Google Pay) + Fastlane
 */
require("dotenv").config();

const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const https = require("https");
const express = require("express");
const braintree = require("braintree");
const {
  Client,
  Environment,
  LogLevel,
  OrdersController,
  VaultController,
  CheckoutPaymentIntent,
  VaultInstructionAction,
  VaultTokenRequestType,
  ApiError
} = require("@paypal/paypal-server-sdk");
const { products, getProduct } = require("./data/products");

const PORT = process.env.PORT || 3000;

/* Demo state-based sales tax rates; anything not listed uses the default. */
const STATE_TAX_RATES = {
  CA: 0.0875, NY: 0.08875, TX: 0.0825, FL: 0.06, WA: 0.095,
  IL: 0.0825, PA: 0.06, NV: 0.0685, AZ: 0.056,
  OR: 0, MT: 0, NH: 0, DE: 0, AK: 0
};
const DEFAULT_TAX_RATE = 0.07;

/* Shipping methods offered in every flow (standard checkout, PayPal ECS
 * review, Google Pay & Apple Pay sheets). Standard is free over $150. */
const SHIPPING_METHODS = {
  standard:  { id: "standard",  label: "Standard",  detail: "5–7 business days",      base: 5.99,  freeOver: 150 },
  express:   { id: "express",   label: "Express",   detail: "2–3 business days",      base: 14.99 },
  overnight: { id: "overnight", label: "Overnight", detail: "Next business day",      base: 29.99 }
};
const DEFAULT_SHIPPING_METHOD = "standard";

function shippingCost(itemTotal, state, methodId) {
  const st = String(state || "CA").trim().toUpperCase();
  const m = SHIPPING_METHODS[methodId] || SHIPPING_METHODS[DEFAULT_SHIPPING_METHOD];
  let shipping = m.freeOver && itemTotal >= m.freeOver ? 0 : m.base;
  if (st === "AK" || st === "HI") shipping += 10; // remote surcharge
  return { shipping, method: m };
}

/** Shipping + tax for a destination state + shipping method (demo rules). */
function shippingAndTax(itemTotal, state, methodId) {
  const st = String(state || "CA").trim().toUpperCase();
  const rate = STATE_TAX_RATES[st] !== undefined ? STATE_TAX_RATES[st] : DEFAULT_TAX_RATE;
  const { shipping, method } = shippingCost(itemTotal, st, methodId);
  const tax = Math.round(itemTotal * rate * 100) / 100;
  return { shipping, tax, rate, method };
}

/** All shipping options priced for a given cart + state (for UIs/wallets). */
function shippingOptionsFor(itemTotal, state) {
  return Object.keys(SHIPPING_METHODS).map((id) => {
    const { shipping, method } = shippingCost(itemTotal, state, id);
    return { id, label: method.label, detail: method.detail, amount: shipping.toFixed(2) };
  });
}
const PAYPAL_CLIENT_ID = process.env.PAYPAL_CLIENT_ID;
const PAYPAL_CLIENT_SECRET = process.env.PAYPAL_CLIENT_SECRET;
const PAYPAL_API_BASE = "https://api-m.sandbox.paypal.com";

/* ------------------------------------------------------------------ */
/*  PayPal Server SDK client                                           */
/* ------------------------------------------------------------------ */
const paypalClient = new Client({
  clientCredentialsAuthCredentials: {
    oAuthClientId: PAYPAL_CLIENT_ID,
    oAuthClientSecret: PAYPAL_CLIENT_SECRET
  },
  environment: Environment.Sandbox,
  timeout: 0,
  logging: {
    logLevel: LogLevel.Info,
    logRequest: { logBody: false },
    logResponse: { logHeaders: false }
  }
});
const ordersController = new OrdersController(paypalClient);
const vaultController = new VaultController(paypalClient);

/* ------------------------------------------------------------------ */
/*  FraudNet (web) / Magnes (mobile) — PayPal-Client-Metadata-Id       */
/* ------------------------------------------------------------------ */
// PayPal's server SDK does not expose the PayPal-Client-Metadata-Id header on
// the Vault endpoints, so the vault calls below go through these tiny REST
// helpers instead. Orders keep using the SDK (it accepts the CMID directly).
let paypalTokenCache = { token: null, expiresAt: 0 };

async function paypalAccessToken() {
  if (paypalTokenCache.token && Date.now() < paypalTokenCache.expiresAt) {
    return paypalTokenCache.token;
  }
  const auth = Buffer.from(`${PAYPAL_CLIENT_ID}:${PAYPAL_CLIENT_SECRET}`).toString("base64");
  const res = await fetch(`${PAYPAL_API_BASE}/v1/oauth2/token`, {
    method: "POST",
    headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials" })
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    const err = new Error("PayPal oauth token failed");
    err.statusCode = 502;
    err.body = JSON.stringify(data);
    err.isPayPalRest = true;
    throw err;
  }
  paypalTokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + Math.max(60, (data.expires_in || 3600) - 300) * 1000
  };
  return data.access_token;
}

/**
 * The CMID comes from FraudNet (web) or Magnes (mobile) on the client and must
 * ride along on every PayPal API call that belongs to the same buyer session.
 */
function requestClientMetadataId(req) {
  const raw =
    (req.get && req.get("PayPal-Client-Metadata-Id")) ||
    (req.body && req.body.clientMetadataId) ||
    "";
  return /^[A-Za-z0-9._-]{8,64}$/.test(raw) ? raw : "";
}

async function paypalRest(path, { method = "GET", body, cmid, requestId } = {}) {
  const token = await paypalAccessToken();
  const headers = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (cmid) headers["PayPal-Client-Metadata-Id"] = cmid;
  if (requestId) headers["PayPal-Request-Id"] = requestId;
  console.log(`paypalRest ${method} ${path}${cmid ? ` cmid=${cmid.slice(0, 8)}…` : " (no cmid)"}`);
  const res = await fetch(`${PAYPAL_API_BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`PayPal ${res.status} ${path}`);
    err.statusCode = res.status;
    err.body = text;
    err.isPayPalRest = true;
    throw err;
  }
  return text ? JSON.parse(text) : {};
}

/* ------------------------------------------------------------------ */
/*  Braintree gateway (server SDK)                                     */
/* ------------------------------------------------------------------ */
const gateway = new braintree.BraintreeGateway({
  environment: braintree.Environment.Sandbox,
  merchantId: process.env.BT_MERCHANT_ID,
  publicKey: process.env.BT_PUBLIC_KEY,
  privateKey: process.env.BT_PRIVATE_KEY
});

// 3D Secure enforcement. false (default): attempt 3DS, record the outcome,
// but still complete the sale even if liability didn't shift — keeps the
// sandbox demo smooth. Set REQUIRE_3DS=true to have the gateway DECLINE any
// card/Google Pay sale whose nonce isn't 3DS-authenticated.
const REQUIRE_3DS = process.env.REQUIRE_3DS === "true";

/* ------------------------------------------------------------------ */
/*  App setup                                                          */
/* ------------------------------------------------------------------ */
const app = express();
app.use(express.json());
// Visibility for FraudNet (web) / Magnes (mobile) integration during the demo.
app.use((req, _res, next) => {
  const cmid = req.get("PayPal-Client-Metadata-Id") || (req.body && req.body.clientMetadataId);
  if (cmid) console.log(`[cmid] ${req.method} ${req.path} ${String(cmid).slice(0, 8)}…`);
  next();
});
app.use(express.static(path.join(__dirname, "public")));
// Apple Pay domain verification: Apple fetches
// /.well-known/apple-developer-merchantid-domain-association when you
// register the domain in the Braintree control panel. express.static
// ignores dot-directories by default, so serve .well-known explicitly
// (drop the file from the Braintree control panel into public/.well-known/).
app.use(
  "/.well-known",
  express.static(path.join(__dirname, "public", ".well-known"), { dotfiles: "allow" })
);

/* ------------------------------------------------------------------ */
/*  API history console: in-memory log of every /api/* call            */
/* ------------------------------------------------------------------ */
const API_LOGS = [];
const MAX_LOGS = 300;
let LOG_SEQ = 0;

function viaFor(path) {
  if (path.startsWith("/api/paypal")) return "PayPal Orders v2 (Server SDK)";
  if (path.startsWith("/api/braintree")) return "Braintree Server SDK";
  return "Store API";
}

/* Source -> destination for each call, so the console shows WHO talks to WHOM. */
function routeFor(path) {
  if (path.startsWith("/api/paypal")) {
    return {
      from: "Browser",
      to: "Merchant Server → api-m.sandbox.paypal.com (PayPal Orders v2)"
    };
  }
  if (path.startsWith("/api/braintree")) {
    return {
      from: "Browser",
      to: "Merchant Server → api.sandbox.braintreegateway.com (Braintree Gateway)"
    };
  }
  return { from: "Browser", to: "Merchant Server (local pricing/config — no external call)" };
}

app.use("/api", (req, res, next) => {
  if (req.path.startsWith("/logs")) return next(); // don't log the console itself
  const entry = {
    id: ++LOG_SEQ,
    time: new Date().toISOString(),
    method: req.method,
    path: "/api" + req.path,
    via: viaFor("/api" + req.path),
    ...routeFor("/api" + req.path),
    query: Object.keys(req.query || {}).length ? req.query : undefined,
    requestBody: req.body && Object.keys(req.body).length ? req.body : undefined,
    status: null,
    durationMs: null,
    responseBody: null
  };
  const started = Date.now();
  const record = (body) => {
    if (entry.status !== null) return; // record once (json() calls send())
    entry.status = res.statusCode;
    entry.durationMs = Date.now() - started;
    entry.responseBody = body;
    API_LOGS.push(entry);
    if (API_LOGS.length > MAX_LOGS) API_LOGS.shift();
  };
  const origJson = res.json.bind(res);
  res.json = (body) => { record(body); return origJson(body); };
  const origSend = res.send.bind(res);
  res.send = (body) => {
    let parsed = body;
    if (typeof body === "string") { try { parsed = JSON.parse(body); } catch (_) { /* raw */ } }
    record(parsed);
    return origSend(body);
  };
  next();
});

app.get("/api/logs", (req, res) => {
  const since = parseInt(req.query.since, 10) || 0;
  res.json({ seq: LOG_SEQ, logs: API_LOGS.filter((l) => l.id > since) });
});
app.delete("/api/logs", (req, res) => {
  API_LOGS.length = 0;
  res.json({ cleared: true });
});
/* Client-side SDK events (Braintree JS / Google Pay JS) reported by the
   browser so the console shows the FULL payment sequence, not just our
   server calls. */
app.post("/api/logs/client", (req, res) => {
  const b = req.body || {};
  API_LOGS.push({
    id: ++LOG_SEQ,
    time: new Date().toISOString(),
    method: b.method || "SDK",
    path: b.path || "(client event)",
    via: b.via || "Browser SDK",
    from: b.from || "Browser",
    to: b.to || "(client-side)",
    requestBody: b.request,
    status: b.status || 200,
    durationMs: b.durationMs ?? 0,
    responseBody: b.response
  });
  if (API_LOGS.length > MAX_LOGS) API_LOGS.shift();
  res.json({ ok: true, seq: LOG_SEQ });
});

function baseUrl(req) {
  if (process.env.BASE_URL) return process.env.BASE_URL.replace(/\/$/, "");
  const proto = req.headers["x-forwarded-proto"] || req.protocol;
  return `${proto}://${req.get("host")}`;
}

/** Compute totals server-side from [{id, qty}] - never trust client amounts. */
function priceCart(items, state, shippingMethod) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("Cart is empty");
  }
  let itemTotal = 0;
  const lineItems = items.map(({ id, qty }) => {
    const product = getProduct(id);
    const quantity = Math.max(1, Math.min(99, parseInt(qty, 10) || 1));
    if (!product) throw new Error(`Unknown product: ${id}`);
    itemTotal += product.price * quantity;
    return {
      name: product.name,
      sku: product.id,
      unitAmount: { currencyCode: "USD", value: product.price.toFixed(2) },
      quantity: String(quantity),
      category: "PHYSICAL_GOODS"
    };
  });
  const { shipping, tax, method } = shippingAndTax(itemTotal, state, shippingMethod);
  const total = itemTotal + shipping + tax;
  return {
    lineItems,
    itemTotal: itemTotal.toFixed(2),
    shipping: shipping.toFixed(2),
    shippingMethod: method.id,
    tax: tax.toFixed(2),
    total: total.toFixed(2),
    // All options priced for this state so UIs/wallet sheets can render them
    shippingOptions: shippingOptionsFor(itemTotal, state)
  };
}

/* ------------------------------------------------------------------ */
/*  Generic config / catalog APIs                                      */
/* ------------------------------------------------------------------ */
/**
 * Same-origin proxy for the Google Pay base library. Ad/privacy blockers
 * often block <script src="https://pay.google.com/gp/p/js/pay.js"> by URL;
 * serving it from our own origin lets the Google Pay button render anyway.
 */
app.get("/js/gpay.js", (req, res) => {
  https
    .get("https://pay.google.com/gp/p/js/pay.js", (r) => {
      res.set("Content-Type", "application/javascript");
      res.set("Cache-Control", "public, max-age=3600");
      r.pipe(res);
    })
    .on("error", () => res.status(502).send("// pay.js proxy failed"));
});

app.get("/api/config", (req, res) => {
  res.json({ paypalClientId: PAYPAL_CLIENT_ID, currency: "USD" });
});

app.get("/api/products", (req, res) => res.json(products));

app.post("/api/cart/price", (req, res) => {
  try {
    res.json(priceCart(req.body.items, req.body.state, req.body.shippingMethod));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/* ------------------------------------------------------------------ */
/*  PayPal - Orders v2 via PayPal Server SDK                           */
/* ------------------------------------------------------------------ */

/**
 * PayPal Vault (save PayPal wallet with purchase).
 * Demo store has no login, so buyers are identified by a browser-generated
 * buyerId (localStorage). In-memory only — restart clears saved accounts.
 * Map: buyerId -> { vaultId, customerId, email, name, savedAt }
 */
const PAYPAL_VAULTS = new Map();

/**
 * Create order. Called by the JS SDK v6 button on product & cart pages
 * (ECS shortcut flow). userAction=CONTINUE -> buyer sees "Continue" in the
 * PayPal sheet and returns to our checkout page to review before capture.
 * return/cancel URLs are required for App Switch & redirect flows.
 */
app.post("/api/paypal/orders", async (req, res) => {
  try {
    // Two flavors:
    //  - ECS (default): ITEM TOTAL only, userAction CONTINUE. Shipping & tax
    //    are calculated AFTER approval from the address on the buyer's PayPal
    //    account, and the order amount is patched before capture.
    //  - Pay Now (flow:"paynow", checkout page "Other payment methods"):
    //    FINAL total (items + shipping + tax from the checkout form) and the
    //    form's shipping address; userAction PAY_NOW, captured in onApprove.
    const payNow = req.body.flow === "paynow";
    const cart = priceCart(
      req.body.items,
      payNow ? req.body.state : undefined,
      payNow ? req.body.shippingMethod : undefined
    );
    //
    // App Switch: the PayPal app reopens returnUrl WITHOUT a ?token= param,
    // so the return must go back to the page that STARTED the session — the
    // JS SDK detects it via hasReturned(), resume() fires onApprove(orderId)
    // there, and only then do we navigate to the checkout review page.
    const rp = req.body.returnPath;
    const returnPath =
      typeof rp === "string" && rp.startsWith("/") && !rp.startsWith("//")
        ? rp
        : "/checkout.html";
    const sep = returnPath.includes("?") ? "&" : "?";

    const purchaseUnit = {
      referenceId: "default",
      description: "LumenX Tactical order",
      items: cart.lineItems,
      amount: payNow
        ? {
            currencyCode: "USD",
            value: cart.total, // final: items + shipping + tax
            breakdown: {
              itemTotal: { currencyCode: "USD", value: cart.itemTotal },
              shipping: { currencyCode: "USD", value: cart.shipping },
              taxTotal: { currencyCode: "USD", value: cart.tax }
            }
          }
        : {
            currencyCode: "USD",
            value: cart.itemTotal,
            breakdown: {
              itemTotal: { currencyCode: "USD", value: cart.itemTotal }
            }
          }
    };
    // Pay Now: ship to the address typed into the checkout form
    const s = req.body.shipping || {};
    if (payNow && s.streetAddress) {
      purchaseUnit.shipping = {
        name: { fullName: `${s.firstName || ""} ${s.lastName || ""}`.trim() || "Demo Buyer" },
        address: {
          addressLine1: s.streetAddress,
          adminArea2: s.locality,
          adminArea1: s.region,
          postalCode: s.postalCode,
          countryCode: s.countryCode || "US"
        }
      };
    }

    // Vault: buyer ticked "Remember my PayPal account" on the checkout page.
    // ON_SUCCESS = vault the wallet only if the payment succeeds; the capture
    // response then carries payment_source.paypal.attributes.vault.id, which
    // we save against the buyerId for one-click purchases later.
    const vaultAttributes = req.body.vault
      ? {
          vault: {
            storeInVault: "ON_SUCCESS",
            usageType: "MERCHANT",
            customerType: "CONSUMER"
          }
        }
      : undefined;

    const { result, ...httpResponse } = await ordersController.createOrder({
      body: {
        intent: CheckoutPaymentIntent.Capture,
        purchaseUnits: [purchaseUnit],
        paymentSource: {
          paypal: {
            attributes: vaultAttributes,
            experienceContext: {
              brandName: "LumenX Tactical",
              // ECS: "Continue" -> review on merchant site before pay.
              // Pay Now: final total in the sheet, capture right after approve.
              userAction: payNow ? "PAY_NOW" : "CONTINUE",
              shippingPreference: payNow
                ? (purchaseUnit.shipping ? "SET_PROVIDED_ADDRESS" : "NO_SHIPPING")
                : "GET_FROM_FILE",
              returnUrl: `${baseUrl(req)}${returnPath}${sep}paypalReturn=true`,
              cancelUrl: `${baseUrl(req)}/cart.html?paypalCancel=true`
            }
          }
        }
      },
      prefer: "return=representation"
    });
    res.status(httpResponse.statusCode || 201).json({ id: result.id, status: result.status });
  } catch (err) {
    handlePayPalError(err, res);
  }
});

/** Order details for the checkout review page (payer + shipping + totals). */
app.get("/api/paypal/orders/:orderId", async (req, res) => {
  try {
    const { body } = await ordersController.getOrder({ id: req.params.orderId });
    res.type("json").send(body);
  } catch (err) {
    handlePayPalError(err, res);
  }
});

/**
 * ECS step 2: after PayPal approval, read the shipping address the buyer
 * selected from their PayPal account, calculate shipping + tax for that
 * address, and PATCH the order amount. Returns the updated order.
 */
app.post("/api/paypal/orders/:orderId/update-shipping", async (req, res) => {
  try {
    // 1) Get the approved order -> buyer-selected shipping address
    const { body } = await ordersController.getOrder({ id: req.params.orderId });
    const order = JSON.parse(body);
    const pu = (order.purchase_units && order.purchase_units[0]) || {};
    const addr = (pu.shipping && pu.shipping.address) || {};
    const breakdown = (pu.amount && pu.amount.breakdown) || {};
    const itemTotal = parseFloat(
      (breakdown.item_total && breakdown.item_total.value) || pu.amount.value
    );

    // 2) Calculate shipping fee + tax for the PayPal account address.
    // The review page can re-call this endpoint with { shippingMethod } when
    // the buyer picks Standard / Express / Overnight.
    const methodId = (req.body && req.body.shippingMethod) || DEFAULT_SHIPPING_METHOD;
    const { shipping, tax, rate } = shippingAndTax(itemTotal, addr.admin_area_1, methodId);
    const total = (itemTotal + shipping + tax).toFixed(2);

    // 3) PATCH the order amount with the full breakdown
    await ordersController.patchOrder({
      id: req.params.orderId,
      body: [
        {
          op: "replace",
          path: `/purchase_units/@reference_id=='${pu.reference_id || "default"}'/amount`,
          // NOTE: the SDK sends the patch `value` verbatim (typed `unknown`),
          // so it must already be snake_case JSON as the PayPal API expects.
          value: {
            currency_code: "USD",
            value: total,
            breakdown: {
              item_total: { currency_code: "USD", value: itemTotal.toFixed(2) },
              shipping: { currency_code: "USD", value: shipping.toFixed(2) },
              tax_total: { currency_code: "USD", value: tax.toFixed(2) }
            }
          }
        }
      ]
    });

    // 4) Return the updated order + priced shipping options for the review page
    const updated = await ordersController.getOrder({ id: req.params.orderId });
    const updatedOrder = JSON.parse(updated.body);
    updatedOrder.shipping_options = shippingOptionsFor(itemTotal, addr.admin_area_1);
    updatedOrder.selected_shipping_method = methodId;
    res.json(updatedOrder);
  } catch (err) {
    handlePayPalError(err, res);
  }
});

/** Capture after buyer confirms on our checkout review page. */
app.post("/api/paypal/orders/:orderId/capture", async (req, res) => {
  try {
    const { body } = await ordersController.captureOrder({
      id: req.params.orderId,
      prefer: "return=representation"
    });
    // Vault: if the buyer opted in at order creation (storeInVault ON_SUCCESS),
    // the capture response carries the vault id — save it for this buyer.
    const saved = saveVaultFromCapture(req.body && req.body.buyerId, body);
    if (saved) {
      const order = JSON.parse(body);
      order.vault_saved = saved; // surface in the API console / client
      return res.json(order);
    }
    res.type("json").send(body);
  } catch (err) {
    handlePayPalError(err, res);
  }
});

/** Extract payment_source.paypal.attributes.vault from a capture response. */
function saveVaultFromCapture(buyerId, captureBody) {
  if (!buyerId) return null;
  try {
    const order = typeof captureBody === "string" ? JSON.parse(captureBody) : captureBody;
    const pp = order.payment_source && order.payment_source.paypal;
    const vault = pp && pp.attributes && pp.attributes.vault;
    if (!vault || !vault.id) return null;
    const record = {
      vaultId: vault.id,
      vaultStatus: vault.status, // VAULTED, or APPROVED (pending webhook)
      customerId: vault.customer && vault.customer.id,
      email: pp.email_address,
      name: pp.name ? `${pp.name.given_name || ""} ${pp.name.surname || ""}`.trim() : "",
      savedAt: new Date().toISOString()
    };
    PAYPAL_VAULTS.set(buyerId, record);
    return record;
  } catch (e) {
    console.warn("vault extract failed:", e.message);
    return null;
  }
}

/** Saved PayPal account for this buyer (checkout page asks on load). */
app.get("/api/paypal/vault", (req, res) => {
  const record = PAYPAL_VAULTS.get(req.query.buyerId);
  res.json(record ? { saved: true, ...record } : { saved: false });
});

/** Forget the saved PayPal account. */
app.delete("/api/paypal/vault", (req, res) => {
  res.json({ removed: PAYPAL_VAULTS.delete(req.query.buyerId) });
});

/**
 * One-click purchase with the saved PayPal wallet: create an order whose
 * payment_source is the stored vault_id — PayPal approves it WITHOUT any
 * buyer interaction (no sheet/popup) — then capture immediately.
 */
app.post("/api/paypal/vault/pay", async (req, res) => {
  try {
    const record = PAYPAL_VAULTS.get(req.body.buyerId);
    if (!record) return res.status(404).json({ error: "No saved PayPal account for this buyer" });

    const cart = priceCart(req.body.items, req.body.state, req.body.shippingMethod);
    const s = req.body.shipping || {};
    const purchaseUnit = {
      referenceId: "default",
      description: "LumenX Tactical order (saved PayPal account)",
      items: cart.lineItems,
      amount: {
        currencyCode: "USD",
        value: cart.total,
        breakdown: {
          itemTotal: { currencyCode: "USD", value: cart.itemTotal },
          shipping: { currencyCode: "USD", value: cart.shipping },
          taxTotal: { currencyCode: "USD", value: cart.tax }
        }
      }
    };
    if (s.streetAddress) {
      purchaseUnit.shipping = {
        name: { fullName: `${s.firstName || ""} ${s.lastName || ""}`.trim() || "Demo Buyer" },
        address: {
          addressLine1: s.streetAddress,
          adminArea2: s.locality,
          adminArea1: s.region,
          postalCode: s.postalCode,
          countryCode: s.countryCode || "US"
        }
      };
    }

    const { result } = await ordersController.createOrder({
      body: {
        intent: CheckoutPaymentIntent.Capture,
        purchaseUnits: [purchaseUnit],
        paymentSource: { paypal: { vaultId: record.vaultId } }
      },
      prefer: "return=representation",
      // Orders created WITH a payment_source (vault_id) must send an
      // idempotency key, or PayPal rejects: PAYPAL_REQUEST_ID_REQUIRED.
      paypalRequestId: require("crypto").randomUUID()
    });

    // Vaulted orders come back APPROVED (or already COMPLETED) — no buyer step.
    let order = result;
    if (order.status !== "COMPLETED") {
      const cap = await ordersController.captureOrder({
        id: order.id,
        prefer: "return=representation"
      });
      order = JSON.parse(cap.body);
    }
    res.json({
      id: order.id,
      status: order.status,
      paidWith: { email: record.email, vaultId: record.vaultId }
    });
  } catch (err) {
    handlePayPalError(err, res);
  }
});

function handlePayPalError(err, res) {
  if (err instanceof ApiError) {
    console.error("PayPal ApiError:", err.statusCode, err.body);
    let details = err.body;
    try { details = JSON.parse(err.body); } catch (_) { /* keep raw */ }
    return res.status(err.statusCode || 500).json({ error: "PayPal API error", details });
  }
  if (err.isPayPalRest) {
    console.error("PayPal REST error:", err.statusCode, err.body);
    let details = err.body;
    try { details = JSON.parse(err.body); } catch (_) { /* keep raw */ }
    return res.status(err.statusCode || 500).json({ error: "PayPal API error", details });
  }
  console.error("PayPal error:", err);
  res.status(500).json({ error: err.message });
}

/** Short human-readable message for a PayPal ApiError (or any Error). */
function paypalErrText(err) {
  if (err instanceof ApiError) {
    try {
      const body = JSON.parse(err.body);
      const first = body.details && body.details[0];
      return (
        [first && first.issue, first && first.description].filter(Boolean).join(" — ") ||
        body.message ||
        `PayPal ${err.statusCode}`
      );
    } catch (e) {
      return `PayPal ${err.statusCode}`;
    }
  }
  return (err && err.message) || String(err);
}

/* ------------------------------------------------------------------ */
/*  PRE-ORDER SCENARIO                                                */
/*  Vault PayPal WITHOUT purchase + optional deposit                  */
/*                                                                    */
/*  1. Buyer clicks "Reserve" on the pre-sale product page.           */
/*  2. Server creates a PayPal vault setup token                      */
/*     (POST /v3/vault/setup-tokens) — no order, no charge.    */
/*  3. JS SDK v6 createPayPalSavePaymentSession() opens the PayPal    */
/*     sheet so the buyer approves *saving their wallet only*.        */
/*  4. onApprove returns the approved setup token id; the server      */
/*     exchanges it for a permanent payment token                     */
/*     (POST /v3/vault/payment-tokens) and stores it for this buyer.  */
/*  5. If the merchant configured a deposit (% of the pre-order),     */
/*     the stored vault id is charged for just that deposit           */
/*     (order with payment_source.paypal.vault_id -> capture).        */
/*     With a 0% deposit nothing is charged at reservation time.      */
/* ------------------------------------------------------------------ */

const PRESALE_STORE_FILE = path.join(__dirname, "data", "presale-store.json");
const DEFAULT_PRESALE_SETTINGS = {
  depositMode: "none", // "none" | "percent"
  depositPercent: 0,   // used when depositMode === "percent" (0–100)
  // Second milestone: charged LATER (production start) with one button, so a
  // buyer can reserve at 0% today and still leave a deposit when production
  // begins. Percentage of the order subtotal.
  productionDepositPercent: 30,
  currency: "USD",
  updatedAt: null
};

/**
 * Demo persistence: JSON file on disk so merchant settings and reservations
 * survive a server restart (in-memory only for the regular store demo).
 * Shape: { settings, vaults: {buyerId: {...}}, reservations: [...] }
 */
const presaleStore = {
  settings: { ...DEFAULT_PRESALE_SETTINGS },
  vaults: {},
  reservations: []
};

(function loadPresaleStore() {
  try {
    if (!fs.existsSync(PRESALE_STORE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(PRESALE_STORE_FILE, "utf8"));
    if (raw.settings) presaleStore.settings = { ...DEFAULT_PRESALE_SETTINGS, ...raw.settings };
    if (raw.vaults && typeof raw.vaults === "object") presaleStore.vaults = raw.vaults;
    if (Array.isArray(raw.reservations)) presaleStore.reservations = raw.reservations;
    console.log(
      `Pre-order store loaded: ${presaleStore.reservations.length} reservation(s), ` +
      `deposit mode ${presaleStore.settings.depositMode}`
    );
  } catch (err) {
    console.warn("Pre-order store load failed (starting empty):", err.message);
  }
})();

function persistPresaleStore() {
  try {
    fs.mkdirSync(path.dirname(PRESALE_STORE_FILE), { recursive: true });
    fs.writeFileSync(PRESALE_STORE_FILE, JSON.stringify(presaleStore, null, 2));
  } catch (err) {
    console.warn("Pre-order store save failed:", err.message);
  }
}

function depositRate(settings) {
  if (!settings || settings.depositMode !== "percent") return 0;
  const pct = Number(settings.depositPercent);
  if (!Number.isFinite(pct)) return 0;
  return Math.min(100, Math.max(0, pct)) / 100;
}

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

/** Deposit + balance for a given pre-order subtotal and the CURRENT settings. */
function quotePreorder(unitPrice, qty, settings) {
  const subtotal = round2(unitPrice * qty);
  const rate = depositRate(settings);
  const deposit = round2(subtotal * rate);
  const prodPct = Math.min(
    100,
    Math.max(0, Number(settings.productionDepositPercent) || 0)
  );
  const production = round2(subtotal * (prodPct / 100));
  return {
    subtotal: subtotal.toFixed(2),
    depositMode: settings.depositMode,
    depositPercent: rate * 100,
    depositAmount: deposit.toFixed(2),
    productionDepositPercent: prodPct,
    productionDepositAmount: production.toFixed(2),
    balanceDue: round2(subtotal - deposit).toFixed(2)
  };
}

/** Public view of the pre-order settings + product quote for the storefront. */
function presaleState(buyerId, productId) {
  const settings = presaleStore.settings;
  const product = productId ? getProduct(productId) : null;
  const quote = product ? quotePreorder(product.price, 1, settings) : null;
  const reservation = buyerId
    ? presaleStore.reservations
        .filter((r) => r.buyerId === buyerId && r.status !== "CANCELLED")
        .sort((a, b) => b.createdAt - a.createdAt)[0] || null
    : null;
  const vault = buyerId ? presaleStore.vaults[buyerId] || null : null;
  return {
    settings,
    product: product
      ? {
          id: product.id,
          name: product.name,
          price: product.price,
          presaleShipDate: product.presaleShipDate
        }
      : null,
    quote,
    vault: vault ? { saved: true, ...vault } : { saved: false },
    reservation
  };
}

/**
 * Client token — the v6 SDK requires `clientToken` (NOT clientId) when the
 * integration vaults a payment method. Generated with response_type=client_token;
 * PayPal returns it in the `access_token` field. `domains[]` is omitted for
 * sandbox/local (localhost is rejected as an invalid domain).
 */
let clientTokenCache = { token: null, expiresAt: 0 };
app.get("/api/paypal/client-token", async (req, res) => {
  try {
    if (clientTokenCache.token && Date.now() < clientTokenCache.expiresAt) {
      return res.json({ clientToken: clientTokenCache.token, cached: true });
    }
    const auth = Buffer.from(`${PAYPAL_CLIENT_ID}:${PAYPAL_CLIENT_SECRET}`).toString("base64");
    const params = new URLSearchParams({
      grant_type: "client_credentials",
      response_type: "client_token"
    });
    const response = await fetch(`${PAYPAL_API_BASE}/v1/oauth2/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: params
    });
    const data = await response.json();
    if (!response.ok || !data.access_token) {
      return res.status(502).json({ error: "PayPal client token failed", details: data });
    }
    // access_token is the client token when response_type=client_token
    clientTokenCache = {
      token: data.access_token,
      // refresh a little early; PayPal client tokens last a few hours
      expiresAt: Date.now() + Math.max(60, (data.expires_in || 3600) - 300) * 1000
    };
    res.json({ clientToken: data.access_token });
  } catch (err) {
    console.error("client token error:", err);
    res.status(500).json({ error: err.message });
  }
});

/** Merchant deposit settings (used by the ⚙️ settings panel on the page). */
app.get("/api/presale/settings", (req, res) => {
  res.json(presaleStore.settings);
});

app.post("/api/presale/settings", (req, res) => {
  const body = req.body || {};
  const mode = body.depositMode === "percent" ? "percent" : "none";
  let percent = Number(body.depositPercent);
  if (!Number.isFinite(percent)) percent = 0;
  percent = Math.min(100, Math.max(0, round2(percent)));

  // Production-stage deposit %, charged later with one button. Capped so the
  // reservation deposit + production deposit can never exceed the order total.
  let prodPercent = Number(body.productionDepositPercent);
  if (!Number.isFinite(prodPercent)) prodPercent = 0;
  const depositShare = mode === "percent" ? percent : 0;
  prodPercent = Math.min(100 - depositShare, Math.max(0, round2(prodPercent)));

  presaleStore.settings = {
    ...presaleStore.settings,
    depositMode: mode,
    depositPercent: mode === "percent" ? percent : 0,
    productionDepositPercent: prodPercent,
    updatedAt: new Date().toISOString()
  };
  persistPresaleStore();

  const product = body.productId ? getProduct(body.productId) : null;
  res.json({
    settings: presaleStore.settings,
    quote: product ? quotePreorder(product.price, 1, presaleStore.settings) : null
  });
});

/** Storefront state for the pre-sale page (settings + quote + saved wallet). */
app.get("/api/presale/state", (req, res) => {
  res.json(presaleState(req.query.buyerId, req.query.productId));
});

/**
 * Step 2: create a vault setup token — PayPal's "vault without purchase"
 * entry point. No order, no amount, nothing is charged; the buyer is only
 * asked to approve saving their PayPal account with the merchant.
 */
app.post("/api/presale/vault/setup-token", async (req, res) => {
  try {
    const body = req.body || {};
    const product = getProduct(body.productId);
    const buyerId = typeof body.buyerId === "string" ? body.buyerId.slice(0, 64) : undefined;

    // App Switch / redirect flows come back to the page that started them.
    const rp = body.returnPath;
    const returnPath =
      typeof rp === "string" && rp.startsWith("/") && !rp.startsWith("//")
        ? rp
        : `/product.html?id=${encodeURIComponent(product ? product.id : "")}`;
    const sep = returnPath.includes("?") ? "&" : "?";

    const { body: rawBody } = await vaultController.createSetupToken({
      body: {
        customer: buyerId ? { id: buyerId.slice(0, 20) } : undefined,
        paymentSource: {
          paypal: {
            description: product
              ? `LumenX pre-order — save your PayPal account for ${product.name}`
              : "LumenX pre-order — save your PayPal account",
            usageType: "MERCHANT",
            customerType: "CONSUMER",
            // No login on the demo store: allow several buyers to vault the
            // same sandbox payer without token collisions.
            permitMultiplePaymentTokens: true,
            experienceContext: {
              brandName: "LumenX Tactical",
              locale: "en-US",
              returnUrl: `${baseUrl(req)}${returnPath}${sep}presaleReturn=true`,
              cancelUrl: `${baseUrl(req)}${returnPath}${sep}presaleCancel=true`,
              vaultInstruction: VaultInstructionAction.OnPayerApproval
            }
          }
        }
      },
      paypalRequestId: crypto.randomUUID()
    });
    const setup = JSON.parse(rawBody);
    res.status(201).json({
      id: setup.id,
      status: setup.status,
      // Only used for display/debugging in the API console.
      approveLink: (setup.links || []).find((l) => l.rel === "approve") || null
    });
  } catch (err) {
    handlePayPalError(err, res);
  }
});

/**
 * Step 4 (+5): exchange the approved setup token for a permanent payment
 * token, store it against the buyer, then optionally charge the deposit.
 */
app.post("/api/presale/reservations", async (req, res) => {
  try {
    const body = req.body || {};
    const buyerId = typeof body.buyerId === "string" ? body.buyerId.slice(0, 64) : "";
    const setupTokenId = typeof body.setupTokenId === "string" ? body.setupTokenId : "";
    const product = getProduct(body.productId);
    const qty = Math.max(1, Math.min(10, parseInt(body.qty, 10) || 1));

    if (!buyerId) return res.status(400).json({ error: "buyerId is required" });
    if (!setupTokenId) return res.status(400).json({ error: "setupTokenId is required" });
    if (!product || !product.presale) {
      return res.status(400).json({ error: "Unknown pre-order product" });
    }

    // Idempotency guard: a refresh / duplicate onApprove / replay must NOT
    // create a second payment token or charge the deposit twice. One active
    // reservation per buyer+product; cancel it to start a new demo run.
    const existing = presaleStore.reservations.find(
      (r) =>
        r.buyerId === buyerId &&
        r.productId === product.id &&
        !["CANCELLED", "SHIPPED"].includes(r.status)
    );
    if (existing) {
      return res.status(200).json({
        reservation: existing,
        vault: presaleStore.vaults[buyerId] || existing.vault,
        settings: presaleStore.settings,
        duplicate: true,
        note: "This buyer already has an active reservation — reused it. No new PayPal order or charge was created."
      });
    }

    // Exchange setup token -> payment token (vault id). This is the moment
    // the wallet becomes reusable by the merchant for future charges.
    const { body: tokenBody } = await vaultController.createPaymentToken({
      body: {
        paymentSource: {
          token: { id: setupTokenId, type: VaultTokenRequestType.SetupToken }
        }
      },
      paypalRequestId: crypto.randomUUID()
    });
    const token = JSON.parse(tokenBody);
    const pp = (token.payment_source && token.payment_source.paypal) || {};
    const vaultRecord = {
      vaultId: token.id,
      email: pp.email_address,
      payerId: pp.payer_id,
      name: pp.name
        ? `${pp.name.given_name || ""} ${pp.name.surname || ""}`.trim()
        : "",
      status: token.status,
      createdAt: new Date().toISOString(),
      productId: product.id,
      source: "vault-without-purchase"
    };
    presaleStore.vaults[buyerId] = vaultRecord;

    const settings = presaleStore.settings;
    const quote = quotePreorder(product.price, qty, settings);
    const depositAmount = Number(quote.depositAmount);

    const reservation = {
      id: `PRE-${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString("hex").toUpperCase()}`,
      buyerId,
      productId: product.id,
      productName: product.name,
      qty,
      unitPrice: product.price,
      subtotal: quote.subtotal,
      currency: "USD",
      presaleShipDate: product.presaleShipDate,
      depositMode: settings.depositMode,
      depositPercent: quote.depositPercent,
      depositAmount: quote.depositAmount,
      // Snapshot only — the production deposit is charged later, on demand.
      productionDepositPercent: quote.productionDepositPercent,
      productionDepositAmount: "0.00",
      productionOrder: null,
      balanceDue: quote.balanceDue,
      status: depositAmount > 0 ? "DEPOSIT_PENDING" : "RESERVED",
      vault: {
        vaultId: vaultRecord.vaultId,
        email: vaultRecord.email,
        name: vaultRecord.name,
        payerId: vaultRecord.payerId
      },
      depositOrder: null,
      createdAt: new Date().toISOString()
    };

    // Step 5: charge ONLY the deposit, using the freshly vaulted wallet.
    if (depositAmount > 0) {
      const depositOrder = await chargeVault({
        vaultId: vaultRecord.vaultId,
        amount: quote.depositAmount,
        description:
          `Pre-order deposit (${quote.depositPercent}%) — ${product.name} × ${qty}`
      });
      reservation.depositOrder = depositOrder;
      reservation.status =
        depositOrder.status === "COMPLETED" ? "DEPOSIT_PAID" : "DEPOSIT_PENDING";
    }

    // One active reservation per buyer/product: replace a previous demo one.
    // SHIPPED orders are kept as history (a buyer may pre-order another unit).
    presaleStore.reservations = presaleStore.reservations.filter(
      (r) =>
        !(
          r.buyerId === buyerId &&
          r.productId === product.id &&
          !["CANCELLED", "SHIPPED"].includes(r.status)
        )
    );
    presaleStore.reservations.unshift(reservation);
    persistPresaleStore();

    res.status(201).json({
      reservation,
      vault: vaultRecord,
      settings: presaleStore.settings,
      note:
        depositAmount > 0
          ? `Deposit charged: $${quote.depositAmount}. Balance $${quote.balanceDue} due before shipping.`
          : "No charge today — the PayPal account is saved for the future balance payment."
    });
  } catch (err) {
    handlePayPalError(err, res);
  }
});

app.get("/api/presale/reservations", (req, res) => {
  const buyerId = req.query.buyerId;
  const list = presaleStore.reservations
    .filter((r) => !buyerId || r.buyerId === buyerId)
    .slice(0, 50);
  res.json({ reservations: list });
});

/**
 * Demo reset — "clear purchase history".
 * Removes reservations and vaulted payment tokens so the next customer sees
 * a clean flow. Scope "buyer" (default) clears one browser/buyer, "all"
 * clears every reservation (kiosk demo). Deposit settings are kept.
 */
app.post("/api/presale/reset", async (req, res) => {
  try {
    const body = req.body || {};
    const scope = body.scope === "all" ? "all" : "buyer";
    const buyerId = typeof body.buyerId === "string" ? body.buyerId : "";
    if (scope === "buyer" && !buyerId) {
      return res.status(400).json({ error: "buyerId is required for scope=buyer" });
    }

    const affected = presaleStore.reservations.filter(
      (r) => scope === "all" || r.buyerId === buyerId
    );

    // Collect every payment token we are about to forget, then delete them at
    // PayPal so a cleared demo cannot be charged again by accident.
    const vaultIds = new Set();
    affected.forEach((r) => {
      if (r.vault && r.vault.vaultId) vaultIds.add(r.vault.vaultId);
    });
    if (scope === "all") {
      Object.values(presaleStore.vaults).forEach((v) => v.vaultId && vaultIds.add(v.vaultId));
    } else if (presaleStore.vaults[buyerId] && presaleStore.vaults[buyerId].vaultId) {
      vaultIds.add(presaleStore.vaults[buyerId].vaultId);
    }

    let tokensDeleted = 0;
    for (const id of vaultIds) {
      try {
        await vaultController.deletePaymentToken(id);
        tokensDeleted++;
      } catch (err) {
        // Token may already be gone, or belong to a cleaned-up sandbox account.
        console.warn(`reset: deletePaymentToken(${id}) failed:`, err.message);
      }
    }

    if (scope === "all") {
      presaleStore.reservations = [];
      presaleStore.vaults = {};
    } else {
      presaleStore.reservations = presaleStore.reservations.filter(
        (r) => r.buyerId !== buyerId
      );
      delete presaleStore.vaults[buyerId];
    }
    persistPresaleStore();

    res.json({
      cleared: true,
      scope,
      reservationsRemoved: affected.length,
      tokensAttempted: vaultIds.size,
      tokensDeleted
    });
  } catch (err) {
    handlePayPalError(err, res);
  }
});

/**
 * Deposit paid so far (reservation deposit + production deposit).
 */
function paidSoFar(r) {
  const deposit =
    r.depositOrder && r.depositOrder.status === "COMPLETED"
      ? Number(r.depositOrder.amount)
      : 0;
  const production =
    r.productionOrder && r.productionOrder.status === "COMPLETED"
      ? Number(r.productionOrder.amount)
      : 0;
  return round2(deposit + production);
}

/**
 * Production-stage deposit: charged later, on demand, from the settings
 * panel. Lets a buyer reserve at 0% today and still leave a deposit when
 * production starts — one button charges the configured % to every
 * eligible saved PayPal account.
 */
async function chargeProductionDeposit(reservation) {
  if (!reservation) throw new Error("Reservation not found");
  if (["SHIPPED", "CANCELLED"].includes(reservation.status)) {
    throw new Error(`Cannot charge a production deposit on a ${reservation.status.toLowerCase()} reservation`);
  }
  if (reservation.productionOrder && reservation.productionOrder.status === "COMPLETED") {
    throw new Error("Production deposit already charged");
  }

  const pct = Math.min(
    100,
    Math.max(0, Number(presaleStore.settings.productionDepositPercent) || 0)
  );
  if (pct <= 0) throw new Error("Production deposit is set to 0% in settings");

  const vaultId = reservation.vault && reservation.vault.vaultId;
  if (!vaultId) throw new Error("No saved PayPal account for this reservation");

  const subtotal = Number(reservation.subtotal) || 0;
  const remaining = round2(subtotal - paidSoFar(reservation));
  const amount = Math.min(round2(subtotal * (pct / 100)), remaining);
  if (amount <= 0) throw new Error("Nothing left to charge on this reservation");

  const order = await chargeVault({
    vaultId,
    amount: amount.toFixed(2),
    description:
      `Pre-order production deposit (${pct}%) — ${reservation.productName} × ${reservation.qty}`
  });

  reservation.productionDepositPercent = pct;
  reservation.productionDepositAmount = amount.toFixed(2);
  reservation.productionOrder = order;
  reservation.balanceDue = round2(subtotal - paidSoFar(reservation)).toFixed(2);
  reservation.status =
    order.status === "COMPLETED" ? "IN_PRODUCTION" : "PRODUCTION_PENDING";
  return reservation;
}

/** Charge the production deposit on one reservation. */
app.post("/api/presale/reservations/:id/production-deposit", async (req, res) => {
  try {
    const reservation = presaleStore.reservations.find((r) => r.id === req.params.id);
    if (!reservation) return res.status(404).json({ error: "Reservation not found" });

    await chargeProductionDeposit(reservation);
    persistPresaleStore();
    res.json({
      charged: true,
      reservation,
      note: `Production deposit $${reservation.productionDepositAmount} captured; balance now $${reservation.balanceDue}.`
    });
  } catch (err) {
    if (err instanceof ApiError) return handlePayPalError(err, res);
    res.status(400).json({ error: err.message });
  }
});

/** Charge the production deposit on every eligible pre-order (batch). */
app.post("/api/presale/production/charge", async (req, res) => {
  const productId = req.body && req.body.productId;
  const eligible = presaleStore.reservations.filter(
    (r) =>
      (!productId || r.productId === productId) &&
      !["SHIPPED", "CANCELLED"].includes(r.status) &&
      !(r.productionOrder && r.productionOrder.status === "COMPLETED")
  );

  const results = [];
  for (const r of eligible) {
    try {
      await chargeProductionDeposit(r);
      results.push({
        id: r.id,
        ok: true,
        amount: r.productionDepositAmount,
        status: r.status,
        orderId: r.productionOrder && r.productionOrder.id
      });
    } catch (err) {
      results.push({
        id: r.id,
        ok: false,
        error: paypalErrText(err)
      });
    }
  }
  persistPresaleStore();
  res.json({
    charged: results.filter((x) => x.ok).length,
    attempted: eligible.length,
    results,
    settings: presaleStore.settings
  });
});

/**
 * Fulfilment step (merchant): the pre-order stock is ready, so charge the
 * remaining balance to the SAVED PayPal account (vault id) and mark the
 * reservation shipped. No buyer interaction — the payment token was stored
 * at reservation time by the vault-without-purchase flow.
 *
 * With a 100% deposit (balance 0) this only marks the order shipped.
 */
app.post("/api/presale/reservations/:id/ship", async (req, res) => {
  try {
    const reservation = presaleStore.reservations.find((r) => r.id === req.params.id);
    if (!reservation) return res.status(404).json({ error: "Reservation not found" });
    if (reservation.status === "CANCELLED") {
      return res.status(409).json({ error: "Reservation was cancelled" });
    }
    if (reservation.status === "SHIPPED") {
      return res.status(409).json({ error: "Already shipped", reservation });
    }

    const balance = round2(Number(reservation.balanceDue) || 0);
    const vaultId = reservation.vault && reservation.vault.vaultId;
    if (balance > 0 && !vaultId) {
      return res.status(400).json({ error: "No saved PayPal account for this reservation" });
    }

    // Charge the balance (vault id -> order -> capture, no buyer present).
    if (balance > 0) {
      reservation.balanceOrder = await chargeVault({
        vaultId,
        amount: balance.toFixed(2),
        description:
          `Pre-order balance — ${reservation.productName} × ${reservation.qty}`
      });
      if (reservation.balanceOrder.status !== "COMPLETED") {
        reservation.status = "BALANCE_PENDING";
        persistPresaleStore();
        return res.status(502).json({
          error: "Balance charge did not complete",
          reservation
        });
      }
      reservation.paidInFull = true;
    } else {
      reservation.paidInFull = true;
    }

    reservation.status = "SHIPPED";
    reservation.shippedAt = new Date().toISOString();
    reservation.fulfillment = {
      carrier: "DHL Express",
      trackingNumber:
        "LXPR" + Date.now().toString().slice(-8) + crypto.randomBytes(2).toString("hex").toUpperCase(),
      shippedAt: reservation.shippedAt
    };
    persistPresaleStore();

    res.json({
      shipped: true,
      reservation,
      note:
        balance > 0
          ? `Balance $${balance.toFixed(2)} charged to the saved PayPal account; order marked shipped.`
          : "Balance was already $0 (paid in full at reservation); order marked shipped."
    });
  } catch (err) {
    handlePayPalError(err, res);
  }
});

/** Cancel a reservation (demo: also forget the vaulted wallet). */
app.delete("/api/presale/reservations/:id", async (req, res) => {
  const buyerId = req.query.buyerId;
  const reservation = presaleStore.reservations.find(
    (r) => r.id === req.params.id && (!buyerId || r.buyerId === buyerId)
  );
  if (!reservation) return res.status(404).json({ error: "Reservation not found" });
  if (reservation.status === "SHIPPED") {
    return res.status(409).json({ error: "Cannot cancel a shipped pre-order" });
  }

  reservation.status = "CANCELLED";
  reservation.cancelledAt = new Date().toISOString();

  // Release the PayPal payment token as well (vault without purchase leaves
  // a reusable credential behind — cancel should clean it up).
  let tokenDeleted = false;
  const vaultId = reservation.vault && reservation.vault.vaultId;
  if (vaultId) {
    try {
      await vaultController.deletePaymentToken(vaultId);
      tokenDeleted = true;
    } catch (err) {
      console.warn("deletePaymentToken failed:", err.message);
    }
  }
  if (buyerId && presaleStore.vaults[buyerId]) {
    delete presaleStore.vaults[buyerId];
  }
  persistPresaleStore();
  res.json({ cancelled: true, tokenDeleted, reservation });
});

/**
 * Charge an amount from a stored vault id (deposit at reservation time,
 * balance at fulfilment). PayPal approves a vaulted order without buyer
 * interaction, so a single create + capture completes it.
 */
async function chargeVault({ vaultId, amount, description, cmid }) {
  const { result } = await ordersController.createOrder({
    body: {
      intent: CheckoutPaymentIntent.Capture,
      purchaseUnits: [
        {
          referenceId: "preorder",
          description: description || "LumenX pre-order charge",
          amount: { currencyCode: "USD", value: amount }
        }
      ],
      paymentSource: { paypal: { vaultId } }
    },
    prefer: "return=representation",
    // Orders created with a payment_source require an idempotency key.
    paypalRequestId: crypto.randomUUID(),
    // FraudNet / Magnes device data for PayPal Risk Services.
    paypalClientMetadataId: cmid || undefined
  });

  const order = { id: result.id, status: result.status };
  let captureId =
    result.purchaseUnits &&
    result.purchaseUnits[0] &&
    result.purchaseUnits[0].payments &&
    result.purchaseUnits[0].payments.captures &&
    result.purchaseUnits[0].payments.captures[0] &&
    result.purchaseUnits[0].payments.captures[0].id;

  if (order.status !== "COMPLETED") {
    const cap = await ordersController.captureOrder({
      id: order.id,
      prefer: "return=representation",
      paypalClientMetadataId: cmid || undefined
    });
    const parsed = JSON.parse(cap.body);
    order.status = parsed.status;
    const capture =
      parsed.purchase_units &&
      parsed.purchase_units[0] &&
      parsed.purchase_units[0].payments &&
      parsed.purchase_units[0].payments.captures &&
      parsed.purchase_units[0].payments.captures[0];
    captureId = capture && capture.id;
  } else if (!captureId) {
    // Vaulted orders can come back COMPLETED straight from create; read the
    // capture id so the storefront can display it.
    const got = await ordersController.getOrder({ id: order.id });
    const parsed = JSON.parse(got.body);
    const capture =
      parsed.purchase_units &&
      parsed.purchase_units[0] &&
      parsed.purchase_units[0].payments &&
      parsed.purchase_units[0].payments.captures &&
      parsed.purchase_units[0].payments.captures[0];
    captureId = capture && capture.id;
  }

  return {
    id: order.id,
    status: order.status,
    captureId,
    amount: amount,
    currency: "USD",
    paidWith: "vault_id",
    vaultId
  };
}

/* ------------------------------------------------------------------ */
/*  TRIAL SCENARIO                                                    */
/*  "Try 30 days, pay only if you keep it"                            */
/*                                                                    */
/*  Vault without purchase saves the buyer's PayPal account during    */
/*  the trial sign-up — no order and no charge. Order details (product */
/*  description, shipping address, qty) are captured at that moment.  */
/*  The merchant charges the full price only when the trial ends      */
/*  (or with the "simulate day 30" button in the demo). Within the    */
/*  trial window the buyer can cancel: the payment token is deleted   */
/*  and a prepaid return label is issued.                             */
/* ------------------------------------------------------------------ */

const TRIAL_STORE_FILE = path.join(__dirname, "data", "trial-store.json");
const trialStore = { trials: [], vaults: {} };

(function loadTrialStore() {
  try {
    if (!fs.existsSync(TRIAL_STORE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(TRIAL_STORE_FILE, "utf8"));
    if (Array.isArray(raw.trials)) trialStore.trials = raw.trials;
    if (raw.vaults && typeof raw.vaults === "object") trialStore.vaults = raw.vaults;
    console.log(`Trial store loaded: ${trialStore.trials.length} trial(s)`);
  } catch (err) {
    console.warn("Trial store load failed (starting empty):", err.message);
  }
})();

function persistTrialStore() {
  try {
    fs.mkdirSync(path.dirname(TRIAL_STORE_FILE), { recursive: true });
    fs.writeFileSync(TRIAL_STORE_FILE, JSON.stringify(trialStore, null, 2));
  } catch (err) {
    console.warn("Trial store save failed:", err.message);
  }
}

function trialDaysLeft(trial) {
  if (!trial || !trial.trialEndsAt) return null;
  const ms = new Date(trial.trialEndsAt).getTime() - Date.now();
  return Math.max(0, Math.ceil(ms / 86400000));
}

function trialPublic(trial) {
  if (!trial) return null;
  return { ...trial, daysLeft: trialDaysLeft(trial) };
}

function findTrial(id) {
  return trialStore.trials.find((t) => t.id === id);
}

/** Storefront state: product, the buyer's trial (if any) and pricing. */
app.get("/api/trial/state", (req, res) => {
  const buyerId = req.query.buyerId;
  const productId = req.query.productId;
  const product = productId ? getProduct(productId) : null;

  const trial = buyerId
    ? trialStore.trials
        .filter((t) => t.buyerId === buyerId && (!productId || t.productId === productId))
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0] || null
    : null;

  res.json({
    product:
      product && product.trial
        ? {
            id: product.id,
            name: product.name,
            price: product.price,
            description: product.description,
            trialDays: product.trialDays || 30
          }
        : null,
    trial: trialPublic(trial),
    quote: product
      ? {
          unitPrice: product.price.toFixed(2),
          total: product.price.toFixed(2),
          currency: "USD",
          chargeOn: `Day ${product.trialDays || 30}`
        }
      : null
  });
});

/**
 * Step 1 — capture the order details and create the vault setup token.
 * Nothing is charged; the buyer is only approving "save my PayPal account".
 */
app.post("/api/trial/setup-token", async (req, res) => {
  const body = req.body || {};
  const buyerId = typeof body.buyerId === "string" ? body.buyerId.slice(0, 64) : "";
  const product = getProduct(body.productId);
  const qty = Math.max(1, Math.min(3, parseInt(body.qty, 10) || 1));
  const s = body.shipping || {};
  const cmid = requestClientMetadataId(req);

  if (!buyerId) return res.status(400).json({ error: "buyerId is required" });
  if (!product || !product.trial) {
    return res.status(400).json({ error: "Unknown trial product" });
  }
  const mobileScheme =
    typeof body.mobileScheme === "string" && /^[A-Za-z][A-Za-z0-9+.-]*$/.test(body.mobileScheme)
      ? body.mobileScheme
      : "";
  const required = ["firstName", "lastName", "streetAddress", "locality", "region", "postalCode"];
  const missing = required.filter((k) => !String(s[k] || "").trim());
  if (missing.length) {
    return res.status(400).json({ error: `Missing shipping fields: ${missing.join(", ")}` });
  }

  const trialId = `TRL-${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
  const trial = {
    id: trialId,
    buyerId,
    productId: product.id,
    productName: product.name,
    productDescription: product.description,
    qty,
    unitPrice: product.price,
    total: round2(product.price * qty).toFixed(2),
    currency: "USD",
    trialDays: product.trialDays || 30,
    status: "PENDING_APPROVAL",
    shipping: {
      firstName: String(s.firstName).trim(),
      lastName: String(s.lastName).trim(),
      streetAddress: String(s.streetAddress).trim(),
      apartment: String(s.apartment || "").trim(),
      locality: String(s.locality).trim(),
      region: String(s.region).trim().toUpperCase(),
      postalCode: String(s.postalCode).trim(),
      countryCode: String(s.countryCode || "US").toUpperCase(),
      phone: String(s.phone || "").trim()
    },
    note: String(body.note || "").slice(0, 200),
    clientMetadataId: cmid || null,
    vault: null,
    chargeOrder: null,
    createdAt: new Date().toISOString(),
    startedAt: null,
    trialEndsAt: null,
    chargedAt: null,
    cancelledAt: null,
    returnLabel: null
  };
  trialStore.trials.unshift(trial);
  persistTrialStore();

  try {
    const rp = body.returnPath;
    const returnPath =
      typeof rp === "string" && rp.startsWith("/") && !rp.startsWith("//")
        ? rp
        : `/product.html?id=${encodeURIComponent(product.id)}`;
    const sep = returnPath.includes("?") ? "&" : "?";

    const setup = await paypalRest("/v3/vault/setup-tokens", {
      method: "POST",
      cmid,
      requestId: crypto.randomUUID(),
      body: {
        customer: { id: buyerId.slice(0, 20) },
        payment_source: {
          paypal: {
            description: `30-day trial — ${product.name}`,
            usage_type: "MERCHANT",
            customer_type: "CONSUMER",
            permit_multiple_payment_tokens: true,
            // The shipping address captured at trial sign-up is attached to
            // the vault setup as well, so PayPal shows the same address.
            shipping: {
              name: { full_name: `${trial.shipping.firstName} ${trial.shipping.lastName}` },
              type: "SHIPPING",
              address: {
                address_line_1: trial.shipping.streetAddress,
                address_line_2: trial.shipping.apartment || undefined,
                admin_area_2: trial.shipping.locality,
                admin_area_1: trial.shipping.region,
                postal_code: trial.shipping.postalCode,
                country_code: trial.shipping.countryCode
              }
            },
            // Mobile SDKs (paypal-ios / paypal-android) need their own custom
            // scheme in the setup token, otherwise PayPal redirects to the web
            // page and the in-app authentication session never completes.
            experience_context: {
              brand_name: "LumenX Tactical",
              locale: "en-US",
              return_url: mobileScheme
                ? `${mobileScheme}://vault/success`
                : `${baseUrl(req)}${returnPath}${sep}trialReturn=true`,
              cancel_url: mobileScheme
                ? `${mobileScheme}://vault/cancel`
                : `${baseUrl(req)}${returnPath}${sep}trialCancel=true`,
              vault_instruction: "ON_PAYER_APPROVAL"
            }
          }
        }
      }
    });
    res.status(201).json({
      trial: trialPublic(trial),
      setupToken: { id: setup.id, status: setup.status }
    });
  } catch (err) {
    // Do not leave a half-created trial behind if PayPal rejected the setup.
    trialStore.trials = trialStore.trials.filter((t) => t.id !== trial.id);
    persistTrialStore();
    handlePayPalError(err, res);
  }
});

/** Step 2 — buyer approved: exchange the setup token, start the 30 days. */
app.post("/api/trial/confirm", async (req, res) => {
  try {
    const body = req.body || {};
    const trial = findTrial(body.trialId);
    if (!trial) return res.status(404).json({ error: "Trial not found" });
    if (trial.status === "TRIAL_ACTIVE") {
      return res.json({ trial: trialPublic(trial), duplicate: true });
    }
    if (trial.status !== "PENDING_APPROVAL") {
      return res.status(409).json({ error: `Trial is ${trial.status}` });
    }
    if (!body.setupTokenId) return res.status(400).json({ error: "setupTokenId is required" });

    const cmid = requestClientMetadataId(req) || trial.clientMetadataId || "";
    const token = await paypalRest("/v3/vault/payment-tokens", {
      method: "POST",
      cmid,
      requestId: crypto.randomUUID(),
      body: {
        payment_source: {
          token: { id: body.setupTokenId, type: VaultTokenRequestType.SetupToken }
        }
      }
    });
    const pp = (token.payment_source && token.payment_source.paypal) || {};
    const vaultRecord = {
      vaultId: token.id,
      email: pp.email_address,
      payerId: pp.payer_id,
      name: pp.name ? `${pp.name.given_name || ""} ${pp.name.surname || ""}`.trim() : "",
      createdAt: new Date().toISOString(),
      productId: trial.productId,
      source: "vault-without-purchase"
    };
    trialStore.vaults[trial.buyerId] = vaultRecord;

    const started = new Date();
    trial.vault = {
      vaultId: vaultRecord.vaultId,
      email: vaultRecord.email,
      name: vaultRecord.name,
      payerId: vaultRecord.payerId,
      clientMetadataId: cmid || null
    };
    trial.status = "TRIAL_ACTIVE";
    trial.startedAt = started.toISOString();
    trial.trialEndsAt = new Date(
      started.getTime() + trial.trialDays * 86400000
    ).toISOString();
    persistTrialStore();

    res.json({
      trial: trialPublic(trial),
      note: `Trial started. Nothing charged today — we will charge $${trial.total} on day ${trial.trialDays} unless the buyer cancels.`
    });
  } catch (err) {
    handlePayPalError(err, res);
  }
});

/** Day-30 charge (or the "simulate day 30" button in the demo). */
app.post("/api/trial/:id/charge", async (req, res) => {
  try {
    const trial = findTrial(req.params.id);
    if (!trial) return res.status(404).json({ error: "Trial not found" });
    if (trial.status === "CHARGED") {
      return res.status(409).json({ error: "Trial already charged", trial: trialPublic(trial) });
    }
    if (trial.status !== "TRIAL_ACTIVE") {
      return res.status(409).json({ error: `Cannot charge a trial that is ${trial.status}` });
    }
    if (!trial.vault || !trial.vault.vaultId) {
      return res.status(400).json({ error: "No saved PayPal account for this trial" });
    }

    const order = await chargeVault({
      vaultId: trial.vault.vaultId,
      amount: trial.total,
      description: `30-day trial purchase — ${trial.productName} × ${trial.qty}`,
      cmid: requestClientMetadataId(req) || trial.clientMetadataId || ""
    });
    trial.chargeOrder = order;
    if (order.status === "COMPLETED") {
      trial.status = "CHARGED";
      trial.chargedAt = new Date().toISOString();
    } else {
      trial.status = "CHARGE_PENDING";
    }
    persistTrialStore();

    res.json({
      charged: order.status === "COMPLETED",
      trial: trialPublic(trial),
      order,
      note:
        order.status === "COMPLETED"
          ? `Trial ended — $${order.amount} charged to the saved PayPal account.`
          : `Charge status: ${order.status}`
    });
  } catch (err) {
    handlePayPalError(err, res);
  }
});

/**
 * Buyer cancels inside the 30-day window: delete the vaulted payment token
 * and issue a prepaid return label. Nothing is charged.
 */
app.post("/api/trial/:id/cancel", async (req, res) => {
  try {
    const trial = findTrial(req.params.id);
    if (!trial) return res.status(404).json({ error: "Trial not found" });
    if (trial.status === "CHARGED") {
      return res.status(409).json({
        error: "Trial was already charged — use the return/refund process instead"
      });
    }
    if (trial.status === "CANCELLED") {
      return res.json({ cancelled: true, trial: trialPublic(trial) });
    }

    let tokenDeleted = false;
    if (trial.vault && trial.vault.vaultId) {
      try {
        await paypalRest(`/v3/vault/payment-tokens/${trial.vault.vaultId}`, {
          method: "DELETE",
          cmid: requestClientMetadataId(req) || trial.clientMetadataId || ""
        });
        tokenDeleted = true;
      } catch (err) {
        console.warn("trial cancel: deletePaymentToken failed:", err.message);
      }
    }

    trial.status = "CANCELLED";
    trial.cancelledAt = new Date().toISOString();
    trial.returnLabel = `LX-RET-${Date.now().toString(36).toUpperCase()}`;
    trial.returnInstructions =
      "Print the prepaid label, pack the light in its original box and drop it at any carrier point within 14 days.";
    if (trialStore.vaults[trial.buyerId]) delete trialStore.vaults[trial.buyerId];

    persistTrialStore();
    res.json({
      cancelled: true,
      tokenDeleted,
      trial: trialPublic(trial),
      note: "Trial cancelled — PayPal account unlinked and a prepaid return label was issued."
    });
  } catch (err) {
    handlePayPalError(err, res);
  }
});

/** Merchant list of trials (demo/back-office view). */
app.get("/api/trial/list", (req, res) => {
  const buyerId = req.query.buyerId;
  const list = trialStore.trials
    .filter((t) => !buyerId || t.buyerId === buyerId)
    .slice(0, 50)
    .map(trialPublic);
  res.json({ trials: list });
});

/* ------------------------------------------------------------------ */
/*  Braintree - via Braintree Server SDK                               */
/* ------------------------------------------------------------------ */

/** Client token for Drop-in / braintree-web / Fastlane. */
app.get("/api/braintree/client-token", async (req, res) => {
  try {
    const response = await gateway.clientToken.generate({});
    res.json({ clientToken: response.clientToken });
  } catch (err) {
    console.error("Braintree clientToken error:", err);
    res.status(500).json({ error: err.message });
  }
});

/** Create transaction from a payment method nonce (card / Venmo / wallets / Fastlane). */
app.post("/api/braintree/checkout", async (req, res) => {
  try {
    const { paymentMethodNonce, deviceData, items, shipping } = req.body;
    if (!paymentMethodNonce) {
      return res.status(400).json({ error: "Missing paymentMethodNonce" });
    }
    const cart = priceCart(items, shipping && shipping.region, req.body.shippingMethod);

    const saleRequest = {
      amount: cart.total,
      taxAmount: cart.tax,
      shippingAmount: cart.shipping,
      paymentMethodNonce,
      deviceData,
      orderId: `LMX-${Date.now()}`,
      options: {
        submitForSettlement: true,
        // 3D Secure: the nonce was already 3DS-verified in the browser
        // (Drop-in card challenge / threeDSecure.verifyCard on Google Pay).
        // required:true makes the gateway REJECT the sale unless liability
        // shifted — off by default so the sandbox demo always completes; set
        // REQUIRE_3DS=true to enforce. (Apple Pay nonces are already network-
        // authenticated, so the gateway skips 3DS for them automatically.)
        threeDSecure: { required: REQUIRE_3DS }
      }
    };
    if (shipping && shipping.firstName) {
      saleRequest.shipping = {
        firstName: shipping.firstName,
        lastName: shipping.lastName || "",
        streetAddress: shipping.streetAddress || "",
        locality: shipping.locality || "",
        region: shipping.region || "",
        postalCode: shipping.postalCode || "",
        countryCodeAlpha2: shipping.countryCode || "US"
      };
    }

    const result = await gateway.transaction.sale(saleRequest);
    if (result.success) {
      const t = result.transaction;
      const tds = t.threeDSecureInfo;
      res.json({
        success: true,
        transaction: {
          id: t.id,
          status: t.status,
          amount: t.amount,
          currencyIsoCode: t.currencyIsoCode,
          paymentInstrumentType: t.paymentInstrumentType,
          cardType: t.creditCard ? t.creditCard.cardType : undefined,
          last4: t.creditCard ? t.creditCard.last4 : undefined,
          // 3DS outcome for the status page / API console. liabilityShifted
          // true => the issuer authenticated the buyer and chargeback liability
          // moved to the card network/issuer.
          threeDSecure: tds
            ? {
                status: tds.status,
                liabilityShifted: tds.liabilityShifted,
                liabilityShiftPossible: tds.liabilityShiftPossible,
                version: tds.threeDSecureVersion,
                enrolled: tds.enrolled
              }
            : { status: "not_applicable" }
        }
      });
    } else {
      console.error("Braintree sale failed:", result.message);
      res.status(422).json({ success: false, error: result.message });
    }
  } catch (err) {
    console.error("Braintree checkout error:", err);
    res.status(500).json({ error: err.message });
  }
});

/** Transaction details for the purchase status page. */
app.get("/api/braintree/transactions/:id", async (req, res) => {
  try {
    const t = await gateway.transaction.find(req.params.id);
    res.json({
      id: t.id,
      status: t.status,
      type: t.type,
      amount: t.amount,
      currencyIsoCode: t.currencyIsoCode,
      paymentInstrumentType: t.paymentInstrumentType,
      createdAt: t.createdAt,
      cardType: t.creditCard ? t.creditCard.cardType : undefined,
      last4: t.creditCard ? t.creditCard.last4 : undefined,
      customer: t.customer
    });
  } catch (err) {
    res.status(404).json({ error: "Transaction not found" });
  }
});

/* ------------------------------------------------------------------ */
app.listen(PORT, () => {
  console.log(`LumenX demo store running on http://localhost:${PORT}`);
  console.log(`PayPal env: SANDBOX | Braintree merchant: ${process.env.BT_MERCHANT_ID}`);
});
