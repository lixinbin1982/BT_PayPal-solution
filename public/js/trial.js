/**
 * TRIAL SCENARIO — "Try it free for 30 days, pay only if you keep it".
 *
 * Sign-up captures the order details (product description, qty, shipping
 * address) and then starts a PayPal Vault WITHOUT purchase session:
 *   setup token -> createPayPalSavePaymentSession().start() -> payment token.
 * Nothing is charged on day 0. The merchant charges the full price on day 30
 * (the demo has a "simulate day 30" button). Inside the 30 days the buyer can
 * cancel — the payment token is deleted and a prepaid return label is issued.
 *
 * Vaulting requires `clientToken` (not clientId) when creating the SDK instance.
 */
const Trial = (() => {
  const BUYER_KEY = "lumenxBuyerId";
  let productId = null;
  let state = null;
  let sdk = null;
  let saveSession = null;
  let busy = false;
  let savedSetup = null; // { trialId, setupTokenId } while a session is open

  const $ = (sel) => document.querySelector(sel);
  const money = (n) => `$${Number(n || 0).toFixed(2)}`;
  const esc = (s) =>
    String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));

  function buyerId() {
    let id = localStorage.getItem(BUYER_KEY);
    if (!id) {
      id = "buyer-" + Math.random().toString(36).slice(2, 10);
      localStorage.setItem(BUYER_KEY, id);
    }
    return id;
  }

  /** FraudNet CMID (device data) — sent on every PayPal-backed call. */
  const riskHeaders = () =>
    (window.PayPalRisk && window.PayPalRisk.headers) ? window.PayPalRisk.headers() : {};

  function say(msg, cls) {
    const el = $("#tr-status");
    if (!el) return;
    el.textContent = msg || "";
    el.className = msg ? `alert ${cls || "info"}` : "hidden";
  }

  function errText(data) {
    if (!data) return "Unknown error";
    const d = data.details;
    if (d && Array.isArray(d.details) && d.details[0]) {
      const first = d.details[0];
      return [first.issue, first.description].filter(Boolean).join(" — ") || d.message;
    }
    if (d && d.message) return d.message;
    return data.error || "Request failed";
  }

  const badgeClass = (status) =>
    ["TRIAL_ACTIVE", "CHARGED"].includes(status) ? "ok" : "warn";

  /* ------------------------------------------------------------------ */
  /*  Views                                                              */
  /* ------------------------------------------------------------------ */
  function addressLines(s) {
    if (!s) return "";
    return `${esc(s.firstName)} ${esc(s.lastName)}<br/>
      ${esc(s.streetAddress)}${s.apartment ? ", " + esc(s.apartment) : ""}<br/>
      ${esc(s.locality)}, ${esc(s.region)} ${esc(s.postalCode)}<br/>
      ${esc(s.countryCode)}${s.phone ? "<br/>" + esc(s.phone) : ""}`;
  }

  function signupForm() {
    const p = state.product;
    return `
      <form id="tr-form" class="trial-card">
        <div class="trial-head">
          <span class="preorder-pill trial-pill">30-DAY TRIAL</span>
          <span class="muted">Nothing charged today</span>
        </div>

        <div class="trial-lines">
          <div class="line"><span>Product</span><span>${esc(p.name)} (${esc(p.description.slice(0, 60))}…)</span></div>
          <div class="line"><span>Price if you keep it</span><strong>${money(p.price)} on day ${p.trialDays}</strong></div>
        </div>

        <div class="trial-section-title">Shipping address</div>
        <div class="field-row">
          <div class="field"><label for="tr-first">First name</label><input id="tr-first" autocomplete="given-name" value="Ben" /></div>
          <div class="field"><label for="tr-last">Last name</label><input id="tr-last" autocomplete="family-name" value="LI" /></div>
        </div>
        <div class="field"><label for="tr-street">Street address</label><input id="tr-street" autocomplete="address-line1" value="1 Cheeseman Ave" /></div>
        <div class="field"><label for="tr-apt">Apartment, suite (optional)</label><input id="tr-apt" autocomplete="address-line2" /></div>
        <div class="field-row">
          <div class="field"><label for="tr-city">City</label><input id="tr-city" autocomplete="address-level2" value="Brighton East" /></div>
          <div class="field"><label for="tr-state">State</label><input id="tr-state" autocomplete="address-level1" value="VIC" /></div>
        </div>
        <div class="field-row">
          <div class="field"><label for="tr-zip">Postal code</label><input id="tr-zip" autocomplete="postal-code" value="3001" /></div>
          <div class="field"><label for="tr-qty">Quantity</label><input id="tr-qty" type="number" min="1" max="3" value="1" /></div>
        </div>
        <div class="field"><label for="tr-phone">Phone (optional)</label><input id="tr-phone" autocomplete="tel" /></div>
        <div class="field"><label for="tr-note">Note to seller (optional)</label><input id="tr-note" placeholder="e.g. gift wrap" /></div>

        <button type="submit" id="tr-start" class="btn block">Start 30-Day Trial — Link PayPal</button>
        <p class="muted tr-fine">
          We save your PayPal account today and charge <b>${money(state.product.price)}</b> only
          on <b>day ${state.product.trialDays}</b> if you keep it. Cancel within 30 days and send it
          back free — nothing is charged.
        </p>
        <div id="tr-status" class="hidden"></div>
      </form>`;
  }

  function activeCard(t) {
    const pct = t.status === "CHARGED"
      ? 100
      : Math.max(0, Math.min(100, Math.round(((t.trialDays - (t.daysLeft ?? t.trialDays)) / t.trialDays) * 100)));
    const shipped = t.status === "CHARGED";
    const pending = t.status === "PENDING_APPROVAL";
    return `
      <div class="trial-card">
        <div class="trial-head">
          <span class="preorder-pill trial-pill">30-DAY TRIAL</span>
          <span class="status-badge ${badgeClass(t.status)}">${esc(t.status.replace(/_/g, " "))}</span>
          <span class="trial-days">${
            pending
              ? "Setup not completed"
              : t.status === "CHARGED"
              ? "Trial completed"
              : t.status === "CANCELLED"
              ? "Trial cancelled"
              : t.daysLeft != null
              ? `Day ${t.trialDays - t.daysLeft} of ${t.trialDays}`
              : ""
          }</span>
        </div>

        ${pending ? "" : `<div class="trial-progress"><span style="width:${pct}%"></span></div>`}

        <div class="trial-lines">
          <div class="line"><span>Product</span><span>${esc(t.productName)} × ${t.qty}</span></div>
          <div class="line"><span>Order total</span><span>${money(t.total)}</span></div>
          <div class="line"><span>${shipped ? "Charged" : "Charge on day " + t.trialDays}</span>
            <strong>${shipped ? money(t.total) : money(t.total) + " · " + esc(new Date(t.trialEndsAt).toLocaleDateString())}</strong></div>
        </div>

        <div class="trial-two-col">
          <div>
            <div class="trial-section-title">Ship to</div>
            <div class="trial-address">${addressLines(t.shipping)}</div>
          </div>
          <div>
            <div class="trial-section-title">PayPal account (saved)</div>
            <div class="trial-address">
              ${t.status === "CANCELLED"
                ? `Unlinked — removed from the vault<br/><span class="muted">No future charges possible</span>`
                : t.vault
                ? `${esc(t.vault.name || "PayPal buyer")}<br/>${esc(t.vault.email || "")}<br/><code>${esc(t.vault.vaultId)}</code>`
                : "—"}
            </div>
          </div>
        </div>

        <div class="trial-section-title">Order details</div>
        <p class="trial-desc">${esc(t.productDescription || "")}</p>
        ${t.note ? `<p class="muted">Note: ${esc(t.note)}</p>` : ""}

        ${t.chargeOrder ? `
          <div class="ps-tx-list">
            <div class="ps-tx-title">Payment transaction</div>
            <div class="ps-tx">
              <div class="ps-tx-head">
                <span class="ps-tx-tag">Trial purchase</span>
                <strong>${money(t.chargeOrder.amount)}</strong>
                <span class="status-badge ${t.chargeOrder.status === "COMPLETED" ? "ok" : "warn"}">${esc(t.chargeOrder.status)}</span>
              </div>
              <div class="ps-tx-meta">
                Order <code>${esc(t.chargeOrder.id)}</code>
                ${t.chargeOrder.captureId ? ` · Capture <code>${esc(t.chargeOrder.captureId)}</code>` : ""}
                · saved PayPal account
              </div>
            </div>
          </div>` : ""}

        ${t.status === "CANCELLED" ? `
          <div class="trial-return">
            <strong>Return label issued</strong>
            <div>Label <code>${esc(t.returnLabel)}</code></div>
            <div class="muted">${esc(t.returnInstructions || "")}</div>
          </div>` : ""}

        <div class="trial-actions">
          ${t.status === "TRIAL_ACTIVE" ? `
            <button class="link-btn" id="tr-cancel">Cancel trial & return</button>
            <button class="btn secondary" id="tr-charge">Merchant demo: simulate day ${t.trialDays} → charge ${money(t.total)}</button>
          ` : ""}
          ${pending ? `
            <button class="link-btn" id="tr-cancel">Cancel trial setup</button>
            <button class="btn secondary" id="tr-restart">Start again</button>
          ` : ""}
          ${t.status === "CANCELLED" || t.status === "CHARGED"
            ? `<button class="btn secondary" id="tr-restart">Start a new trial</button>`
            : ""}
        </div>

        <div id="tr-status" class="hidden"></div>

        <p class="ps-refresh-note">
          ${pending
            ? "This trial was started but the PayPal approval never finished. Cancel the setup and start again — nothing was saved or charged."
            : t.status === "TRIAL_ACTIVE"
            ? "Nothing has been charged. Cancel any time in the first 30 days — the PayPal payment token is deleted and a prepaid return label is issued."
            : t.status === "CHARGED"
            ? "Trial complete — the order was charged to the saved PayPal account."
            : "Trial cancelled — the PayPal account was unlinked."}
        </p>
      </div>`;
  }

  function render() {
    const root = $("#trial-panel");
    if (!root) return;
    const t = state.trial;
    if (!t) {
      root.innerHTML = signupForm();
      bindForm();
    } else {
      root.innerHTML = activeCard(t);
      if ($("#tr-cancel")) $("#tr-cancel").onclick = cancelTrial;
      if ($("#tr-charge")) $("#tr-charge").onclick = chargeTrial;
      if ($("#tr-restart")) $("#tr-restart").onclick = async () => {
        // Drop any half-finished setup on the server before showing the form.
        if (state.trial && state.trial.status === "PENDING_APPROVAL") {
          try {
            await fetch(`/api/trial/${encodeURIComponent(state.trial.id)}/cancel`, { method: "POST" });
          } catch (e) { /* ignore */ }
        }
        state.trial = null;
        render();
      };
    }
  }

  /* ------------------------------------------------------------------ */
  /*  PayPal vault-without-purchase                                      */
  /* ------------------------------------------------------------------ */
  async function initSdk() {
    if (sdk) return;
    const res = await fetch("/api/paypal/client-token");
    const data = await res.json();
    if (!res.ok || !data.clientToken) throw new Error(errText(data));
    if (!window.paypal || !window.paypal.createInstance) {
      throw new Error("PayPal JS SDK v6 failed to load");
    }
    sdk = await window.paypal.createInstance({
      clientToken: data.clientToken,
      components: ["paypal-payments"],
      pageType: "checkout"
    });
    saveSession = sdk.createPayPalSavePaymentSession({
      onApprove: handleApprove,
      onCancel: () => {
        busy = false;
        say("PayPal was closed before linking. Your trial was not started.", "info");
      },
      onError: (err) => {
        busy = false;
        say(`PayPal error: ${err && err.message ? err.message : err}`, "error");
      }
    });
  }

  function readForm() {
    return {
      firstName: $("#tr-first").value.trim(),
      lastName: $("#tr-last").value.trim(),
      streetAddress: $("#tr-street").value.trim(),
      apartment: $("#tr-apt").value.trim(),
      locality: $("#tr-city").value.trim(),
      region: $("#tr-state").value.trim(),
      postalCode: $("#tr-zip").value.trim(),
      countryCode: "US",
      phone: $("#tr-phone").value.trim()
    };
  }

  async function startTrial(event) {
    if (event) event.preventDefault();
    if (busy) return;
    const shipping = readForm();
    const required = ["firstName", "lastName", "streetAddress", "locality", "region", "postalCode"];
    const missing = required.filter((k) => !shipping[k]);
    if (missing.length) {
      say(`Please fill in: ${missing.join(", ")}`, "error");
      return;
    }
    const qty = Math.max(1, Math.min(3, parseInt($("#tr-qty").value, 10) || 1));
    const note = $("#tr-note").value.trim();

    busy = true;
    const btn = $("#tr-start");
    if (btn) { btn.disabled = true; btn.textContent = "Creating your trial…"; }
    say("Saving your order details and creating a PayPal vault setup token…", "info");

    try {
      await initSdk();
      const res = await fetch("/api/trial/setup-token", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...riskHeaders() },
        body: JSON.stringify({
          buyerId: buyerId(),
          productId,
          qty,
          shipping,
          note,
          returnPath: location.pathname + location.search
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(errText(data));

      savedSetup = { trialId: data.trial.id, setupTokenId: data.setupToken.id };
      say("Approve saving your PayPal account — you will not be charged today.", "info");

      // ?pm=modal|redirect can force a presentation mode (demo recordings).
      const requestedPm = new URLSearchParams(location.search).get("pm");
      const pm = ["modal", "redirect"].includes(requestedPm) ? requestedPm : "auto";
      await saveSession.start(
        { presentationMode: pm },
        Promise.resolve({ vaultSetupToken: data.setupToken.id })
      );
    } catch (err) {
      busy = false;
      if (btn) { btn.disabled = false; btn.textContent = "Start 30-Day Trial — Link PayPal"; }
      say(`Could not start the trial: ${err.message}`, "error");
    }
  }

  async function handleApprove(approval) {
    const setupTokenId =
      (approval && (approval.vaultSetupToken || approval.setupTokenId)) ||
      (savedSetup && savedSetup.setupTokenId);
    if (!setupTokenId || !savedSetup) {
      busy = false;
      say("PayPal did not return a setup token — the trial was not started.", "error");
      return;
    }
    say("PayPal account approved. Starting your 30-day trial…", "info");
    try {
      const res = await fetch("/api/trial/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...riskHeaders() },
        body: JSON.stringify({
          trialId: savedSetup.trialId,
          setupTokenId,
          buyerId: buyerId()
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(errText(data));
      state.trial = data.trial;
      busy = false;
      render();
      Store.toast("Trial started — nothing charged today");
    } catch (err) {
      busy = false;
      say(`Could not activate the trial: ${err.message}`, "error");
    }
  }

  async function cancelTrial() {
    const t = state.trial;
    if (!t) return;
    if (!confirm("Cancel the trial and return the product?\n\nThe saved PayPal account will be unlinked and nothing will be charged.")) return;
    try {
      const res = await fetch(`/api/trial/${encodeURIComponent(t.id)}/cancel`, {
        method: "POST", headers: { ...riskHeaders() }
      });
      const data = await res.json();
      if (!res.ok) throw new Error(errText(data));
      state.trial = data.trial;
      render();
      Store.toast("Trial cancelled — return label issued");
    } catch (err) {
      say(`Cancel failed: ${err.message}`, "error");
    }
  }

  async function chargeTrial() {
    const t = state.trial;
    if (!t) return;
    if (!confirm(`Simulate day ${t.trialDays} and charge ${money(t.total)} to the saved PayPal account?`)) return;
    try {
      const res = await fetch(`/api/trial/${encodeURIComponent(t.id)}/charge`, {
        method: "POST", headers: { ...riskHeaders() }
      });
      const data = await res.json();
      if (!res.ok) throw new Error(errText(data));
      state.trial = data.trial;
      render();
      Store.toast("Day 30 charge captured");
    } catch (err) {
      say(`Charge failed: ${err.message}`, "error");
    }
  }

  async function refresh() {
    const res = await fetch(
      `/api/trial/state?buyerId=${encodeURIComponent(buyerId())}&productId=${encodeURIComponent(productId)}`
    );
    state = await res.json();
    render();
  }

  function bindForm() {
    const form = $("#tr-form");
    if (form) form.onsubmit = startTrial;
  }

  async function mount(cfg) {
    productId = cfg.productId;
    await refresh();

    // Returning from a redirect-mode PayPal flow: strip params so a refresh
    // cannot replay the approval, then resume the SDK session.
    const params = new URLSearchParams(location.search);
    if (params.get("trialReturn") || params.get("trialCancel")) {
      const returnHref = location.href;
      try {
        history.replaceState({}, "", location.pathname + "?id=" + encodeURIComponent(productId));
      } catch (e) { /* ignore */ }
      try {
        await initSdk();
        if (saveSession.hasReturned && saveSession.hasReturned(returnHref)) {
          say("Returning from PayPal…", "info");
          await saveSession.resume(returnHref);
        }
      } catch (err) {
        console.warn("trial resume failed:", err);
      }
    }
  }

  return { mount, refresh };
})();
