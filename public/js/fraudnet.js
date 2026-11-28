/**
 * FraudNet — PayPal device fingerprinting for web checkouts.
 *
 * 1. Creates a 32-char Client Metadata ID (CMID) per browser session.
 * 2. Feeds it to fraudnet's fnparams block and loads fb.js, which posts the
 *    device payload to PayPal Risk Services.
 * 3. Exposes window.PayPalRisk.headers() so API calls can carry the same CMID;
 *    the server forwards it as `PayPal-Client-Metadata-Id`.
 *
 * Must load BEFORE any call that creates a setup token / order.
 */
(function () {
  try {
    var CMID_KEY = "pp_cmid";
    var FLOW_KEY = "pp_flow_id";

    var cmid = sessionStorage.getItem(CMID_KEY);
    if (!cmid) {
      var bytes = new Uint8Array(16);
      (window.crypto || window.msCrypto).getRandomValues(bytes);
      cmid = Array.prototype.map
        .call(bytes, function (b) { return ("0" + b.toString(16)).slice(-2); })
        .join("");
      sessionStorage.setItem(CMID_KEY, cmid);
    }

    var flowId = sessionStorage.getItem(FLOW_KEY);
    if (!flowId) {
      flowId = "lx-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
      sessionStorage.setItem(FLOW_KEY, flowId);
    }

    window.PayPalRisk = {
      cmid: cmid,
      flowId: flowId,
      headers: function () {
        return { "PayPal-Client-Metadata-Id": cmid };
      }
    };

    // fncls value is fixed by PayPal; fb.js looks for exactly this string.
    var params = document.createElement("script");
    params.type = "application/json";
    params.setAttribute("fncls", "fnparams-dede7cc5-15fd-4c75-a9f4-36c430ee3a99");
    params.textContent = JSON.stringify({ f: cmid, s: flowId });
    document.head.appendChild(params);

    var loader = document.createElement("script");
    loader.src = "https://c.paypal.com/da/r/fb.js";
    loader.async = true;
    loader.onerror = function () { console.warn("FraudNet failed to load"); };
    document.head.appendChild(loader);
  } catch (e) {
    console.warn("FraudNet init failed", e);
  }
})();
