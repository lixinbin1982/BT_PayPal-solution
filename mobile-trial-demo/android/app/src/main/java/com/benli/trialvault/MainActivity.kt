package com.benli.trialvault

import android.content.Intent
import android.os.Bundle
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import com.paypal.android.corepayments.CoreConfig
import com.paypal.android.corepayments.Environment
import com.paypal.android.fraudprotection.PayPalDataCollector
import com.paypal.android.paypalwebpayments.PayPalPresentAuthChallengeResult
import com.paypal.android.paypalwebpayments.PayPalWebCheckoutClient
import com.paypal.android.paypalwebpayments.PayPalWebCheckoutFinishVaultResult
import com.paypal.android.paypalwebpayments.PayPalWebVaultRequest
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID

/**
 * 30-day trial demo — PayPal vault WITHOUT purchase, using PayPal Android SDK 2.3.0.
 *
 * Flow:
 *  1. POST /api/trial/setup-token (order details + shipping) -> setup token id
 *  2. PayPalWebCheckoutClient.vault(activity, PayPalWebVaultRequest(setupTokenId))
 *  3. Chrome Custom Tab -> buyer approves saving the account -> onNewIntent
 *  4. finishVault(intent) -> POST /api/trial/confirm (server exchanges the setup token)
 *  5. "Simulate day 30" -> server charges the saved vault id; "Cancel" -> server deletes it
 */
class MainActivity : AppCompatActivity() {

    // Override with `adb shell am start ... --es base_url http://10.0.2.2:3100` for local demos.
    private val base: String by lazy {
        intent?.getStringExtra("base_url") ?: "https://lumenx.benlidemo.com"
    }
    private val scheme = "com.benli.trialvault"

    private lateinit var statusView: TextView
    private lateinit var detailView: TextView
    private lateinit var logView: TextView
    private lateinit var startBtn: Button
    private lateinit var chargeBtn: Button
    private lateinit var cancelBtn: Button

    private var client: PayPalWebCheckoutClient? = null
    private var clientId: String? = null
    private var clientMetadataId: String = ""
    private var buyerId: String = ""
    private var trialId: String? = null
    private var setupTokenId: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val prefs = getSharedPreferences("demo", MODE_PRIVATE)
        buyerId = intent?.getStringExtra("buyer_id")
            ?: prefs.getString("buyerId", null)
            ?: ("android-" + UUID.randomUUID().toString().take(8)).also {
                prefs.edit().putString("buyerId", it).apply()
            }
        buildUi()
        fetchClientId()   // collects Magnes CMID first, then restores the trial
    }

    private fun buildUi() {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 72, 48, 48)
        }
        val title = TextView(this).apply {
            text = "PayPal Vault without purchase"
            textSize = 13f
        }
        statusView = TextView(this).apply {
            text = "Not started"
            textSize = 24f
        }
        detailView = TextView(this).apply {
            text = ""
            textSize = 14f
        }
        startBtn = Button(this).apply {
            text = "Start 30-Day Trial — Vault without purchase"
            setOnClickListener { startTrial() }
        }
        chargeBtn = Button(this).apply {
            text = "Simulate day 30 — charge saved account"
            isEnabled = false
            setOnClickListener { charge() }
        }
        cancelBtn = Button(this).apply {
            text = "Cancel trial & return"
            isEnabled = false
            setOnClickListener { cancelTrial() }
        }
        logView = TextView(this).apply {
            textSize = 11f
        }
        listOf(title, statusView, detailView, startBtn, chargeBtn, cancelBtn, logView).forEach {
            root.addView(it, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }
        setContentView(ScrollView(this).apply { addView(root) })
    }

    // ---------- HTTP ----------

    private fun request(method: String, path: String, body: JSONObject? = null): JSONObject {
        val conn = URL(base + path).openConnection() as HttpURLConnection
        conn.requestMethod = method
        conn.connectTimeout = 20000
        conn.readTimeout = 45000
        if (clientMetadataId.isNotEmpty()) {
            conn.setRequestProperty("PayPal-Client-Metadata-Id", clientMetadataId)
        }
        if (body != null) {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(body.toString().toByteArray()) }
        }
        val code = conn.responseCode
        val text = (if (code in 200..299) conn.inputStream else conn.errorStream)
            ?.bufferedReader()?.readText() ?: ""
        if (code !in 200..299) throw RuntimeException("HTTP $code: $text")
        return JSONObject(text)
    }

    /**
     * Magnes (PayPal Risk SDK): collects device data once per app launch and
     * returns the PayPal-Client-Metadata-Id that our server forwards to PayPal.
     */
    private fun collectDeviceData() {
        try {
            val id = clientId ?: return
            val collector = PayPalDataCollector(CoreConfig(id, Environment.SANDBOX))
            clientMetadataId = collector.collectDeviceData(this)
            ui { log("Magnes CMID ${clientMetadataId.take(8)}… (len=${clientMetadataId.length})") }
        } catch (e: Exception) {
            ui { log("Magnes failed: ${e.message}") }
        }
    }

    private fun fetchClientId() {
        Thread {
            try {
                clientId = request("GET", "/api/config").getString("paypalClientId")
                collectDeviceData()   // sets clientMetadataId before any PayPal-backed call
                restoreTrial()
                ui { log("PayPal client id loaded") }
            } catch (e: Exception) {
                ui { log("config error: ${e.message}") }
            }
        }.start()
    }

    private fun restoreTrial() {
        Thread {
            try {
                val st = request("GET", "/api/trial/state?buyerId=$buyerId&productId=aurora-s1-trial")
                if (!st.isNull("trial")) {
                    val t = st.getJSONObject("trial")
                    trialId = t.getString("id")
                    ui {
                        setStatus(t.getString("status").replace('_', ' '))
                        detailView.text = "daysLeft=${t.optInt("daysLeft", 0)} total=${t.optString("total")}"
                        updateButtons(t.getString("status"))
                        log("Restored ${t.getString("id")}")
                    }
                }
            } catch (e: Exception) {
                ui { log("restore failed: ${e.message}") }
            }
        }.start()
    }

    // ---------- Flow ----------

    private fun startTrial() {
        setStatus("Creating setup token…")
        Thread {
            try {
                val shipping = JSONObject()
                    .put("firstName", "Ben").put("lastName", "LI")
                    .put("streetAddress", "1 Cheeseman Ave").put("locality", "Brighton East")
                    .put("region", "VIC").put("postalCode", "3001").put("countryCode", "US")
                val body = JSONObject()
                    .put("buyerId", buyerId)
                    .put("productId", "aurora-s1-trial")
                    .put("qty", 1)
                    .put("platform", "android")
                    .put("mobileScheme", scheme)
                    .put("shipping", shipping)
                    .put("note", "Android 2.3.0 demo")
                val r = request("POST", "/api/trial/setup-token", body)
                trialId = r.getJSONObject("trial").getString("id")
                setupTokenId = r.getJSONObject("setupToken").getString("id")
                ui { openVault() }
            } catch (e: Exception) {
                ui { setStatus("Error"); log(e.message ?: "") }
            }
        }.start()
    }

    private fun openVault() {
        val id = clientId
        val token = setupTokenId
        if (id == null || token == null) { log("missing client id / setup token"); return }
        val c = PayPalWebCheckoutClient(applicationContext, CoreConfig(id, Environment.SANDBOX), scheme)
        client = c
        setStatus("Opening PayPal vault…")
        when (val r = c.vault(this, PayPalWebVaultRequest(token))) {
            is PayPalPresentAuthChallengeResult.Success -> log("Chrome Custom Tab opened — setup token $token")
            is PayPalPresentAuthChallengeResult.Failure -> { setStatus("Vault failed"); log(r.error.message ?: "") }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val c = client ?: return
        val result = c.finishVault(intent) ?: return
        when (result) {
            is PayPalWebCheckoutFinishVaultResult.Success -> confirmTrial()
            is PayPalWebCheckoutFinishVaultResult.Failure -> { setStatus("Vault failed"); log(result.error.message ?: "") }
            PayPalWebCheckoutFinishVaultResult.Canceled -> setStatus("Cancelled")
            PayPalWebCheckoutFinishVaultResult.NoResult -> { /* retry allowed */ }
        }
    }

    private fun confirmTrial() {
        val id = trialId
        val token = setupTokenId
        if (id == null || token == null) return
        Thread {
            try {
                val body = JSONObject().put("trialId", id).put("setupTokenId", token).put("buyerId", buyerId)
                val t = request("POST", "/api/trial/confirm", body).getJSONObject("trial")
                ui {
                    setStatus("TRIAL ACTIVE")
                    detailView.text = "${t.getString("id")} · ${t.optString("total")} charged on day ${t.optInt("trialDays")} unless cancelled"
                    updateButtons("TRIAL_ACTIVE")
                    log("✅ Trial active — nothing charged today")
                }
            } catch (e: Exception) {
                ui { setStatus("Confirm failed"); log(e.message ?: "") }
            }
        }.start()
    }

    private fun charge() {
        val id = trialId ?: return
        setStatus("Charging saved account…")
        Thread {
            try {
                val t = request("POST", "/api/trial/$id/charge").getJSONObject("trial")
                val order = t.optJSONObject("chargeOrder")
                ui {
                    setStatus("CHARGED")
                    detailView.text = "${order?.optString("amount")} · order ${order?.optString("id")} · capture ${order?.optString("captureId")}"
                    updateButtons("CHARGED")
                    log("💳 Charged")
                }
            } catch (e: Exception) {
                ui { setStatus("Charge failed"); log(e.message ?: "") }
            }
        }.start()
    }

    private fun cancelTrial() {
        val id = trialId ?: return
        setStatus("Cancelling…")
        Thread {
            try {
                val t = request("POST", "/api/trial/$id/cancel").getJSONObject("trial")
                ui {
                    setStatus("CANCELLED")
                    detailView.text = "return label ${t.optString("returnLabel")} · nothing charged"
                    updateButtons("CANCELLED")
                    log("📦 Cancelled")
                }
            } catch (e: Exception) {
                ui { setStatus("Cancel failed"); log(e.message ?: "") }
            }
        }.start()
    }

    // ---------- UI helpers ----------

    private fun ui(block: () -> Unit) = runOnUiThread(block)

    private fun setStatus(text: String) {
        runOnUiThread { statusView.text = text; startBtn.isEnabled = text == "Not started" || text in listOf("CHARGED", "CANCELLED") }
    }

    private fun updateButtons(status: String) {
        chargeBtn.isEnabled = status == "TRIAL_ACTIVE"
        cancelBtn.isEnabled = status == "TRIAL_ACTIVE"
    }

    private fun log(line: String) {
        logView.text = "$line\n${logView.text}"
    }
}
