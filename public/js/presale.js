/**
 * Pre-order scenario — PayPal Vault WITHOUT purchase (save wallet, no order).
 *
 * Flow:
 *   1. Merchant picks a deposit policy (0 = no deposit, or a % of the price).
 *   2. Buyer clicks "Reserve Now".
 *   3. Server creates a PayPal vault setup token (POST /v3/vault/setup-tokens).
 *      No order and no amount exist at this point — nothing can be charged.
 *   4. JS SDK v6 createPayPalSavePaymentSession().start(..., { vaultSetupToken })
 *      opens the PayPal sheet; the buyer approves *saving the account*.
 *   5. onApprove -> server exchanges the approved setup token for a permanent
 *      payment token, stores it, and (only if a deposit is configured) charges
 *      just the deposit from the vault.
 *
 * Vaulting requires `clientToken` (not clientId) when creating the SDK instance.
 */
const Presale = (() => {
  const BUYER_KEY = "lumenxBuyerId";
  let productId = null;
  let sdk = null;
  let saveSession = null;
  let state = null;
  let busy = false;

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

  function say(msg, cls) {
    const el = $("#ps-status");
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

  function qty() {
    const v = parseInt($("#ps-qty") && $("#ps-qty").value, 10);
    return isNaN(v) || v < 1 ? 1 : Math.min(5, v);
  }

  function statusOk(status) {
    return ["DEPOSIT_PAID", "IN_PRODUCTION", "SHIPPED", "PAID_IN_FULL"].includes(status);
  }

  /**
   * One payment transaction row (deposit or balance). Shows amount, PayPal
   * order id, capture id and status — the evidence the merchant needs after
   * charging the saved wallet.
   */
  function txRow(label, tx, fallbackAmount, emptyText) {
    if (!tx) {
      const zero = Number(fallbackAmount) === 0;
      return `
        <div class="ps-tx pending">
          <div class="ps-tx-head">
            <span class="ps-tx-tag">${label}</span>
            <strong>${money(fallbackAmount)}</strong>
            <span class="status-badge ${zero ? "plain" : "warn"}">${zero ? "NONE" : "PENDING"}</span>
          </div>
          <div class="ps-tx-meta">${esc(emptyText || "Not charged yet")}</div>
        </div>`;
    }
    return `
      <div class="ps-tx">
        <div class="ps-tx-head">
          <span class="ps-tx-tag">${label}</span>
          <strong>${money(tx.amount)}</strong>
          <span class="status-badge ${tx.status === "COMPLETED" ? "ok" : "warn"}">${esc(tx.status)}</span>
        </div>
        <div class="ps-tx-meta">
          Order <code>${esc(tx.id)}</code>
          ${tx.captureId ? ` · Capture <code>${esc(tx.captureId)}</code>` : ""}
          ${tx.paidWith === "vault_id" ? " · saved PayPal account" : ""}
        </div>
      </div>`;
  }

  function paidTotal(r) {
    const paid =
      (r.depositOrder && r.depositOrder.status === "COMPLETED" ? Number(r.depositOrder.amount) : 0) +
      (r.productionOrder && r.productionOrder.status === "COMPLETED" ? Number(r.productionOrder.amount) : 0) +
      (r.balanceOrder && r.balanceOrder.status === "COMPLETED" ? Number(r.balanceOrder.amount) : 0);
    const total = Number(r.subtotal || 0);
    return `
      <div class="ps-tx-total">
        <span>Paid to date</span>
        <strong>${money(paid)}</strong>
        <span class="muted">of ${money(total)}</span>
      </div>`;
  }

  /* ------------------------------------------------------------------ */
  /*  Rendering                                                          */
  /* ------------------------------------------------------------------ */
  function render() {
    const q = state.quote || { subtotal: "0.00", depositAmount: "0.00", balanceDue: "0.00" };
    const reservation = state.reservation;
    const vault = state.vault || { saved: false };
    const price = state.product ? state.product.price : 0;
    const subtotal = (price * qty()).toFixed(2);
    // Recompute for the selected qty (the server quote is for qty = 1).
    const rate = Number(q.depositPercent || 0) / 100;
    const depositNow = reservation
      ? reservation.depositAmount
      : (Math.round(Number(subtotal) * rate * 100) / 100).toFixed(2);

    if ($("#ps-subtotal")) $("#ps-subtotal").textContent = money(subtotal);
    if ($("#ps-deposit")) $("#ps-deposit").textContent = money(depositNow);
    if ($("#ps-balance")) {
      const bal = reservation
        ? reservation.balanceDue
        : Math.max(0, Number(subtotal) - Number(depositNow)).toFixed(2);
      $("#ps-balance").textContent = money(bal);
    }

    // Deposit policy line (merchant setting currently in force)
    const policy = $("#ps-policy");
    if (policy) {
      policy.textContent =
        state.settings.depositMode === "percent"
          ? `${state.settings.depositPercent}% deposit`
          : "No deposit (0%)";
    }

    const reserveBtn = $("#ps-reserve");
    const settingsBtn = $("#ps-settings");
    // The reserve button is ALWAYS available for the demo: an active
    // reservation is replaced (after confirmation), shipped ones are history.
    const activeReservation = reservation && reservation.status !== "SHIPPED";
    if (reserveBtn) {
      reserveBtn.classList.remove("hidden");
      reserveBtn.textContent = activeReservation
        ? "🔒 Start a New Reservation — Replace Current"
        : reservation
        ? "🔒 Reserve Another Unit — Link PayPal"
        : "🔒 Reserve Now — Link PayPal";
    }
    if (settingsBtn) settingsBtn.disabled = busy;

    // Vault-without-purchase explainer + deposit wording
    const note = $("#ps-vault-note");
    if (note) {
      const dep = Number(depositNow);
      note.innerHTML = dep > 0
        ? `<strong>Vault without purchase:</strong> PayPal saves your account, then only the <b>${money(dep)}</b> deposit (${Number(q.depositPercent)}%) is charged today. The balance is collected before shipping.`
        : `<strong>Vault without purchase:</strong> PayPal is asked to <em>save your account</em>, not to pay — <b>no charge today</b>. The balance is collected before shipping.`;
    }

    // Linked account + reservation details
    const box = $("#ps-linked");
    if (box) {
      if (!reservation && !vault.saved) {
        box.className = "presale-linked hidden";
        box.innerHTML = "";
      } else {
        box.className = "presale-linked";
        const r = reservation || {};
        const shipped = r.status === "SHIPPED";
        const inProduction = r.status === "IN_PRODUCTION";
        box.innerHTML = `
          <div class="ps-linked-head">
            <span class="ps-check">${shipped ? "🚚" : inProduction ? "🏭" : reservation ? "✅" : "🔗"}</span>
            <strong>${shipped ? "Pre-order shipped" : inProduction ? "In production — deposit received" : reservation ? "Reservation confirmed" : "PayPal account linked"}</strong>
            ${reservation ? `<span class="status-badge ${statusOk(r.status) ? "ok" : "warn"}">${esc(String(r.status).replace(/_/g, " "))}</span>` : ""}
          </div>
          ${vault.saved ? `<div class="line"><span>PayPal account</span><span>${esc(vault.name || "PayPal buyer")}${vault.email ? " · " + esc(vault.email) : ""}</span></div>` : ""}
          ${vault.vaultId ? `<div class="line"><span>Payment token</span><span><code>${esc(vault.vaultId)}</code></span></div>` : ""}
          ${reservation ? `
            <div class="line"><span>Reservation</span><span><code>${esc(r.id)}</code></span></div>
            <div class="line"><span>Product</span><span>${esc(r.productName)} × ${r.qty}</span></div>
            <div class="line"><span>Order total</span><span>${money(r.subtotal)}</span></div>
            <div class="line"><span>Reserved at</span><span>${esc(new Date(r.createdAt).toLocaleString())}</span></div>
            ${shipped && r.fulfillment ? `<div class="line"><span>Shipped</span><span>${esc(r.fulfillment.carrier)} · <code>${esc(r.fulfillment.trackingNumber)}</code> · ${esc(new Date(r.fulfillment.shippedAt).toLocaleString())}</span></div>` : ""}
            <div class="ps-tx-list">
              <div class="ps-tx-title">Payment transactions</div>
              ${txRow("Deposit", r.depositOrder, r.depositAmount, Number(r.depositAmount) === 0 ? "No deposit — nothing charged" : "")}
              ${(r.productionOrder || Number(state.settings.productionDepositPercent) > 0)
                ? txRow(
                    "Production",
                    r.productionOrder,
                    (Math.round(Number(r.subtotal) * Number(state.settings.productionDepositPercent) ) / 100).toFixed(2),
                    "Not charged yet — collected when production starts"
                  )
                : ""}
              ${txRow("Balance", r.balanceOrder, r.balanceDue, shipped ? "" : "Not charged yet — due before shipping")}
              ${paidTotal(r)}
            </div>
            <p class="ps-refresh-note">
              Refreshing this page is safe — the reservation is stored in this browser and
              no new PayPal order is created. Use “Cancel reservation &amp; unlink” to start over.
            </p>
          ` : ""}
          <div class="ps-linked-actions">
            ${reservation && !shipped ? `<button class="link-btn" id="ps-cancel-reservation">Cancel reservation & unlink</button>` : ""}
          </div>`;
        const c = $("#ps-cancel-reservation");
        if (c) c.onclick = cancelReservation;
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Merchant deposit settings modal                                    */
  /* ------------------------------------------------------------------ */
  function openSettings() {
    const modal = $("#ps-modal");
    if (!modal) return;
    const s = state.settings;
    modal.querySelectorAll('input[name="ps-deposit-mode"]').forEach((el) => {
      el.checked = el.value === s.depositMode;
    });
    const pct = $("#ps-percent");
    pct.value = s.depositMode === "percent" ? s.depositPercent : 20;
    pct.disabled = s.depositMode !== "percent";
    const prodPct = $("#ps-production-percent");
    if (prodPct) {
      prodPct.value =
        s.productionDepositPercent === undefined ? 30 : s.productionDepositPercent;
    }
    updatePreview();
    modal.classList.remove("hidden");
    loadFulfillment();
  }

  function closeSettings() {
    const modal = $("#ps-modal");
    if (modal) modal.classList.add("hidden");
  }

  function updatePreview() {
    const mode = document.querySelector('input[name="ps-deposit-mode"]:checked');
    const pctEl = $("#ps-percent");
    const prodEl = $("#ps-production-percent");
    const price = state.product ? state.product.price : 0;
    const subtotal = price * qty();
    const pct = mode && mode.value === "percent" ? Math.min(100, Math.max(0, Number(pctEl.value) || 0)) : 0;
    const deposit = Math.round(subtotal * (pct / 100) * 100) / 100;
    const prodPct = Math.min(100, Math.max(0, Number(prodEl && prodEl.value) || 0));
    const production = Math.round(subtotal * (prodPct / 100) * 100) / 100;
    const preview = $("#ps-preview");
    if (preview) {
      preview.innerHTML = `
        <div class="line"><span>Buyer pays today</span><strong>${money(deposit)}</strong></div>
        <div class="line"><span>Production stage (later)</span><span>${money(production)} (${prodPct}%)</span></div>
        <div class="line"><span>Balance before shipping</span><span>${money(Math.max(0, subtotal - deposit - production))}</span></div>
        <div class="muted">Settings apply to NEW reservations. Existing reservations keep the deposit they were quoted.</div>`;
    }
    if (pctEl) pctEl.disabled = !(mode && mode.value === "percent");
  }

  async function saveSettings() {
    const mode = document.querySelector('input[name="ps-deposit-mode"]:checked');
    const pct = Number($("#ps-percent").value) || 0;
    const btn = $("#ps-save-settings");
    btn.disabled = true;
    btn.textContent = "Saving…";
    try {
      const res = await fetch("/api/presale/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          depositMode: mode ? mode.value : "none",
          depositPercent: pct,
          productionDepositPercent: Number($("#ps-production-percent").value) || 0,
          productId
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(errText(data));
      state.settings = data.settings;
      if (state.product) {
        state.quote = data.quote || state.quote;
      }
      closeSettings();
      render();
      Store.toast("Deposit settings saved");
    } catch (err) {
      say(`Could not save settings: ${err.message}`, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "Save settings";
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Fulfilment (merchant): charge the balance to the saved wallet      */
  /* ------------------------------------------------------------------ */
  function fulfilRow(r) {
    const shipped = r.status === "SHIPPED";
    const cancelled = r.status === "CANCELLED";
    const balance = Number(r.balanceDue || 0);
    const pct = Number(state.settings.productionDepositPercent || 0);
    const prodDone = !!(r.productionOrder && r.productionOrder.status === "COMPLETED");
    const prodEligible = !shipped && !cancelled && pct > 0 && !prodDone;
    const prodAmt = prodDone
      ? Number(r.productionDepositAmount)
      : Math.round(Number(r.subtotal) * pct) / 100;
    return `
      <div class="ps-fulfil-row ${cancelled ? "cancelled" : ""}">
        <div class="ps-fulfil-main">
          <div class="ps-fulfil-line">
            <strong>${esc(r.vault && r.vault.email ? r.vault.email : r.buyerId)}</strong>
            <span class="status-badge ${statusOk(r.status) ? "ok" : "warn"}">${esc(String(r.status).replace(/_/g, " "))}</span>
          </div>
          <div class="muted">
            <code>${esc(r.id)}</code> · ${esc(r.productName)} × ${r.qty}
          </div>
          <div class="ps-fulfil-amounts">
            <span>Deposit <b>${money(r.depositAmount)}</b></span>
            <span>Production <b>${prodDone ? money(prodAmt) : "—"}</b></span>
            <span>Balance <b>${money(r.balanceDue)}</b></span>
            <span>Total <b>${money(r.subtotal)}</b></span>
          </div>
          ${prodDone ? `
            <div class="ps-fulfil-tx">
              Production <code>${esc(r.productionOrder.id)}</code>
              ${r.productionOrder.captureId ? " / " + esc(r.productionOrder.captureId) : ""}
              · ${esc(r.productionOrder.status)}
            </div>` : ""}
          ${shipped ? `
            <div class="ps-fulfil-tx">
              🚚 ${esc(r.fulfillment ? r.fulfillment.carrier : "Shipped")}
              ${r.fulfillment ? ` · <code>${esc(r.fulfillment.trackingNumber)}</code>` : ""}
            </div>
            <div class="ps-fulfil-tx">
              ${r.depositOrder ? `Deposit <code>${esc(r.depositOrder.id)}</code>${r.depositOrder.captureId ? " / " + esc(r.depositOrder.captureId) : ""}` : "No deposit"}
              ${r.balanceOrder ? ` · Balance <code>${esc(r.balanceOrder.id)}</code>${r.balanceOrder.captureId ? " / " + esc(r.balanceOrder.captureId) : ""}` : ""}
            </div>` : ""}
        </div>
        <div class="ps-fulfil-side">
          ${shipped || cancelled
            ? `<span class="muted">${shipped ? "Paid in full" : "Cancelled"}</span>`
            : `${prodEligible
                  ? `<button class="btn small secondary" data-prod="${esc(r.id)}">
                       Production deposit ${money(prodAmt)}
                     </button>`
                  : ""}
               <button class="btn small" data-ship="${esc(r.id)}">
                 ${balance > 0 ? `Charge ${money(balance)} & ship` : "Mark shipped"}
               </button>`}
        </div>
      </div>`;
  }

  async function loadFulfillment() {
    const list = $("#ps-fulfil-list");
    if (!list) return;
    list.innerHTML = `<div class="muted">Loading pre-orders…</div>`;
    try {
      const data = await fetch("/api/presale/reservations").then((r) => r.json());
      const rows = data.reservations || [];
      if (!rows.length) {
        list.innerHTML = `<div class="muted">No pre-orders yet — reserve one on this page first.</div>`;
        return;
      }
      list.innerHTML = rows.map(fulfilRow).join("");
      list.querySelectorAll("button[data-ship]").forEach((btn) => {
        btn.onclick = () => shipReservation(btn.getAttribute("data-ship"), btn);
      });
      list.querySelectorAll("button[data-prod]").forEach((btn) => {
        btn.onclick = () => chargeProduction(btn.getAttribute("data-prod"), btn);
      });

      // Batch button label: how many reservations are eligible right now.
      const batch = $("#ps-charge-production");
      if (batch) {
        const pct = Number(state.settings.productionDepositPercent || 0);
        const eligible = rows.filter(
          (r) =>
            !["SHIPPED", "CANCELLED"].includes(r.status) &&
            !(r.productionOrder && r.productionOrder.status === "COMPLETED")
        ).length;
        batch.textContent = `🏭 Charge ${pct}% production deposit (${eligible})`;
        batch.disabled = eligible === 0 || pct <= 0;
      }
    } catch (err) {
      list.innerHTML = `<div class="alert error">Could not load pre-orders: ${esc(err.message)}</div>`;
    }
  }

  async function shipReservation(id, btn) {
    const statusEl = $("#ps-fulfil-status");
    const sayF = (msg, cls) => {
      if (!statusEl) return;
      statusEl.textContent = msg || "";
      statusEl.className = msg ? `alert ${cls || "info"}` : "hidden";
    };
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Charging saved PayPal account…";
    }
    try {
      const res = await fetch(
        `/api/presale/reservations/${encodeURIComponent(id)}/ship`,
        { method: "POST" }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(errText(data));
      const r = data.reservation;
      const bal = r && r.balanceOrder;
      sayF(
        bal
          ? `✅ Balance ${money(bal.amount)} captured (order ${bal.id}${bal.captureId ? ", capture " + bal.captureId : ""}). Marked shipped.`
          : "✅ Marked shipped (balance was already $0).",
        "success"
      );
      Store.toast("Balance charged · pre-order shipped");
      await loadFulfillment();
      await refresh();
    } catch (err) {
      sayF(`Fulfilment failed: ${err.message}`, "error");
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Retry charge & ship";
      }
    }
  }

  async function chargeProduction(id, btn) {
    const statusEl = $("#ps-fulfil-status");
    const sayF = (msg, cls) => {
      if (!statusEl) return;
      statusEl.textContent = msg || "";
      statusEl.className = msg ? `alert ${cls || "info"}` : "hidden";
    };
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Charging…";
    }
    try {
      const res = await fetch(
        `/api/presale/reservations/${encodeURIComponent(id)}/production-deposit`,
        { method: "POST" }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(errText(data));
      const r = data.reservation;
      sayF(
        `✅ Production deposit ${money(r.productionDepositAmount)} captured (order ${
          r.productionOrder ? r.productionOrder.id : "—"
        }). Balance now ${money(r.balanceDue)}.`,
        "success"
      );
      Store.toast("Production deposit charged");
      await loadFulfillment();
      await refresh();
    } catch (err) {
      sayF(`Production deposit failed: ${err.message}`, "error");
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Retry production deposit";
      }
    }
  }

  /** Charge the configured production deposit on every eligible pre-order. */
  async function chargeProductionAll() {
    const statusEl = $("#ps-fulfil-status");
    const sayF = (msg, cls) => {
      if (!statusEl) return;
      statusEl.textContent = msg || "";
      statusEl.className = msg ? `alert ${cls || "info"}` : "hidden";
    };
    const pct = Number(state.settings.productionDepositPercent || 0);
    if (
      !confirm(
        `Charge a ${pct}% production deposit to every eligible pre-order's saved PayPal account?`
      )
    ) return;

    const btn = $("#ps-charge-production");
    if (btn) btn.disabled = true;
    try {
      const res = await fetch("/api/presale/production/charge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ productId })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(errText(data));
      const failed = (data.results || []).filter((x) => !x.ok);
      sayF(
        `🏭 Charged ${data.charged}/${data.attempted} reservation(s).` +
          (failed.length
            ? ` Failed: ${failed.map((f) => `${f.id} (${f.error})`).join("; ")}`
            : ""),
        failed.length ? "info" : "success"
      );
      await loadFulfillment();
      await refresh();
    } catch (err) {
      sayF(`Batch charge failed: ${err.message}`, "error");
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /**
   * Demo housekeeping: clear purchase history so the next customer sees a
   * clean flow. Deletes the reservations AND the stored PayPal payment tokens
   * on the server, then gives this browser a fresh buyer id.
   */
  async function clearHistory(scope) {
    const what =
      scope === "all"
        ? "ALL demo reservations for every buyer"
        : "this browser's reservation";
    if (
      !confirm(
        `Clear ${what}?\n\n` +
        "Saved PayPal payment tokens are deleted too, so nothing can be charged again. " +
        "Deposit settings are kept."
      )
    ) return;

    try {
      const res = await fetch("/api/presale/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope, buyerId: buyerId() })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(errText(data));
      // Fresh demo identity for the next run.
      localStorage.removeItem(BUYER_KEY);
      location.href = location.pathname + "?id=" + encodeURIComponent(productId) + "&cleared=1";
    } catch (err) {
      say(`Clear failed: ${err.message}`, "error");
    }
  }

  /* ------------------------------------------------------------------ */
  /*  PayPal vault-without-purchase session                              */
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
      // Vaulting requires a client token (clientId is not accepted here).
      clientToken: data.clientToken,
      components: ["paypal-payments"],
      pageType: "checkout"
    });

    saveSession = sdk.createPayPalSavePaymentSession({
      onApprove: handleApprove,
      onCancel: () => {
        busy = false;
        render();
        say("PayPal was closed before linking. Nothing was saved or charged.", "info");
      },
      onError: (err) => {
        busy = false;
        render();
        console.error("PayPal save session error:", err);
        say(`PayPal error: ${err && err.message ? err.message : err}`, "error");
      }
    });
  }

  /** Create the setup token server-side, then open the PayPal save sheet. */
  async function startReservation() {
    if (busy) return;

    // Demo reset: an existing active reservation is cancelled first (which
    // also deletes its PayPal payment token) so the buyer can run the flow
    // again. Shipped reservations are kept as history.
    if (state.reservation && state.reservation.status !== "SHIPPED") {
      const ok = confirm(
        `Replace the current reservation ${state.reservation.id}?\n\n` +
        `It will be cancelled and its saved PayPal account removed. ` +
        `Any deposit already charged stays charged (sandbox).`
      );
      if (!ok) return;
      try {
        const res = await fetch(
          `/api/presale/reservations/${encodeURIComponent(state.reservation.id)}?buyerId=${encodeURIComponent(buyerId())}`,
          { method: "DELETE" }
        );
        const data = await res.json();
        if (!res.ok) throw new Error(errText(data));
        state.reservation = null;
        state.vault = { saved: false };
        render();
      } catch (err) {
        say(`Could not reset the current reservation: ${err.message}`, "error");
        return;
      }
    }

    busy = true;
    // Remember the qty across a full-page PayPal return (redirect mode).
    try { sessionStorage.setItem("presaleQty", String(qty())); } catch (e) {}
    const btn = $("#ps-reserve");
    if (btn) btn.disabled = true;
    say("Creating a vault setup token — no order, no charge…", "info");

    try {
      await initSdk();

      const res = await fetch("/api/presale/vault/setup-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          buyerId: buyerId(),
          productId,
          returnPath: location.pathname + location.search
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(errText(data));

      say(
        Number(state.quote && state.quote.depositAmount) > 0
          ? "Approve saving your PayPal account in the PayPal window. Only the deposit is charged after approval."
          : "Approve saving your PayPal account in the PayPal window — you will not be charged today.",
        "info"
      );

      // The SDK accepts a promise of { vaultSetupToken } so the setup token can
      // be created in parallel with the click-to-open gesture.
      // ?pm=modal|redirect can force a specific PayPal presentation mode
      // (used for demo recordings); the default auto flow stays as-is.
      const requestedPm = new URLSearchParams(location.search).get("pm");
      const pm = ["modal", "redirect"].includes(requestedPm) ? requestedPm : "auto";
      await saveSession.start(
        { presentationMode: pm },
        Promise.resolve({ vaultSetupToken: data.id })
      );
    } catch (err) {
      console.error("Presale start failed:", err);
      busy = false;
      if (btn) btn.disabled = false;
      render();
      say(`Unable to open PayPal: ${err && err.message ? err.message : err}`, "error");
    }
  }

  /** Buyer approved saving the wallet -> exchange token, store, charge deposit. */
  async function handleApprove(approval) {
    const setupTokenId = approval && (approval.vaultSetupToken || approval.setupTokenId);
    if (!setupTokenId) {
      busy = false;
      render();
      say("PayPal did not return a setup token — nothing was saved.", "error");
      return;
    }
    say("PayPal account approved. Vaulting it and confirming your reservation…", "info");
    let reservedQty = qty();
    try {
      const stored = parseInt(sessionStorage.getItem("presaleQty"), 10);
      if (stored >= 1) reservedQty = Math.min(5, stored);
    } catch (e) {}
    try {
      const res = await fetch("/api/presale/reservations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          buyerId: buyerId(),
          setupTokenId,
          productId,
          qty: reservedQty
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(errText(data));

      state.reservation = data.reservation;
      state.vault = { saved: true, ...data.vault };
      busy = false;
      render();
      const r = data.reservation;
      if (data.duplicate) {
        say(
          "This browser already has an active reservation — reused it. No new order was created and nothing was charged again.",
          "info"
        );
      } else {
        say(
          Number(r.depositAmount) > 0
            ? `✅ Reserved! Deposit ${money(r.depositAmount)} charged (${r.depositPercent}%). ${money(r.balanceDue)} due before shipping.`
            : `✅ Reserved! Your PayPal account is saved — no charge today. ${money(r.balanceDue)} due before shipping.`,
          "success"
        );
      }
    } catch (err) {
      busy = false;
      render();
      console.error("Reservation failed:", err);
      say(`Reservation failed: ${err.message}`, "error");
    }
  }

  async function cancelReservation() {
    if (!state.reservation) return;
    if (!confirm("Cancel this reservation and remove the saved PayPal account?")) return;
    try {
      const res = await fetch(
        `/api/presale/reservations/${encodeURIComponent(state.reservation.id)}?buyerId=${encodeURIComponent(buyerId())}`,
        { method: "DELETE" }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(errText(data));
      state.reservation = null;
      state.vault = { saved: false };
      render();
      say("Reservation cancelled. The PayPal payment token was deleted.", "info");
    } catch (err) {
      say(`Cancel failed: ${err.message}`, "error");
    }
  }

  async function refresh() {
    const res = await fetch(
      `/api/presale/state?buyerId=${encodeURIComponent(buyerId())}&productId=${encodeURIComponent(productId)}`
    );
    state = await res.json();
    render();
  }

  /* ------------------------------------------------------------------ */
  /*  Mount                                                              */
  /* ------------------------------------------------------------------ */
  async function mount(cfg) {
    productId = cfg.productId;
    await refresh();

    // Shown after a demo reset reloads the page.
    if (new URLSearchParams(location.search).get("cleared")) {
      Store.toast("Demo history cleared — fresh demo ready");
      try {
        history.replaceState(
          {},
          "",
          location.pathname + "?id=" + encodeURIComponent(productId)
        );
      } catch (e) { /* ignore */ }
    }

    $("#ps-reserve").onclick = startReservation;
    $("#ps-settings").onclick = openSettings;
    $("#ps-clear").onclick = () => clearHistory("buyer");
    $("#ps-clear-all").onclick = () => clearHistory("all");
    $("#ps-charge-production").onclick = chargeProductionAll;
    $("#ps-close-settings").onclick = closeSettings;
    $("#ps-save-settings").onclick = saveSettings;
    document.querySelectorAll('input[name="ps-deposit-mode"]').forEach((el) => {
      el.onchange = updatePreview;
    });
    $("#ps-percent").oninput = updatePreview;
    $("#ps-production-percent").oninput = updatePreview;
    $("#ps-qty").oninput = () => {
      const q = qty();
      $("#ps-qty").value = q;
      render();
    };
    $("#ps-modal").onclick = (e) => {
      if (e.target.id === "ps-modal") closeSettings();
    };

    // Redirect / App Switch return: the buyer comes back with ?vaultSetupToken=…
    // and the SDK session needs resume() to fire onApprove.
    const params = new URLSearchParams(location.search);
    if (params.get("presaleReturn") || params.get("presaleCancel")) {
      const returnHref = location.href;
      // Clean the URL FIRST so a refresh can never replay onApprove (which
      // would re-post the reservation). The SDK still gets the original href.
      try {
        history.replaceState(
          {},
          "",
          location.pathname + "?id=" + encodeURIComponent(productId)
        );
      } catch (e) { /* ignore */ }
      try {
        await initSdk();
        const returned = !!(
          saveSession &&
          saveSession.hasReturned &&
          saveSession.hasReturned(returnHref)
        );
        if (returned) {
          say("Returning from PayPal…", "info");
          await saveSession.resume(returnHref);
        }
      } catch (err) {
        console.warn("resume failed:", err);
        say("Could not resume the PayPal session. Please try reserving again.", "error");
      }
    }
  }

  return { mount, refresh };
})();
