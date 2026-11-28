# PayPal「30 天免付款试用」集成指南

买家只授权**保存 PayPal 账户**，当天不扣款；第 30 天用 `vault_id` 建单扣款；试用期内取消则删除 token 并发预付退货 label。

> 仓库：`github.com/lixinbin1982/BT_PayPal-solution`
> 下文路径都是相对仓库根目录；行号对应当前 `main` 上这份文档同 commit 的代码。

---

## 1. 流程

**对应代码**

| 环节 | 位置 |
|---|---|
| 建试用（setup token） | `server.js:1581` `POST /api/trial/setup-token` |
| 换 vault（confirm） | `server.js:1706` `POST /api/trial/confirm` |
| 第 30 天扣款 | `server.js:1767` `POST /api/trial/:id/charge` → `server.js:1421` `chargeVault()` |
| 取消 + 退货 label | `server.js:1814` `POST /api/trial/:id/cancel` |
| Web 流程 | `public/js/trial.js` |
| iOS 流程 | `mobile-trial-demo/ios/Sources/ContentView.swift:185` `startTrial()` |
| Android 流程 | `mobile-trial-demo/android/app/src/main/java/com/benli/trialvault/MainActivity.kt:179` `startTrial()` |

```mermaid
sequenceDiagram
    participant B as 买家（Web / iOS / Android）
    participant S as 商户服务端
    participant P as PayPal

    B->>S: POST /api/trial/setup-token（buyerId + 收货地址）
    S->>P: POST /v3/vault/setup-tokens（无金额）
    P-->>S: setup_token
    S-->>B: { trial, setupToken }
    B->>P: SDK 打开 PayPal（只显示「保存账户」）
    P-->>B: 买家同意，返回 setup token
    B->>S: POST /api/trial/confirm
    S->>P: POST /v3/vault/payment-tokens
    P-->>S: vault_id
    S-->>B: TRIAL_ACTIVE（Day 0 / 30，$0）
    Note over S,P: 第 30 天
    S->>P: POST /v2/checkout/orders（vault_id）
    S->>P: POST /v2/checkout/orders/{id}/capture
    Note over B,S: 或者 30 天内取消
    B->>S: POST /api/trial/{id}/cancel
    S->>P: DELETE /v3/vault/payment-tokens/{vault_id}
```

状态（`server.js:1543` 起在 `/api/trial/state` 读）：

```
PENDING_APPROVAL ──confirm──▶ TRIAL_ACTIVE ──charge──▶ CHARGED
                                   │
                                cancel
                                   ▼
                               CANCELLED
```

| 状态 | 含义 |
|---|---|
| `PENDING_APPROVAL` | setup token 已建，等买家在 PayPal 授权 |
| `TRIAL_ACTIVE` | 已拿 `vault_id`，30 天倒计时 |
| `CHARGED` | 第 30 天扣款成功（有 order + capture id） |
| `CHARGE_PENDING` | 扣款已提交，capture 未确认（需重试 / 查单） |
| `CANCELLED` | 已删除付款 token，已发退货 label |

---

## 2. 服务端接口

**对应代码**：`server.js`

| 接口 | 位置 |
|---|---|
| `GET /api/config` | `server.js:358` |
| `GET /api/paypal/client-token`（Web vault 用） | `server.js:857` |
| `GET /api/trial/state` | `server.js:1543` |
| `POST /api/trial/setup-token` | `server.js:1581` |
| `POST /api/trial/confirm` | `server.js:1706` |
| `POST /api/trial/:id/charge` | `server.js:1767` |
| `POST /api/trial/:id/cancel` | `server.js:1814` |
| `GET /api/trial/list`（后台） | `server.js:1860` |
| 用 vault 建单 + capture | `server.js:1421` `chargeVault()` |
| OAuth token / REST 封装 / CMID 校验 | `server.js:107` / `144` / `136` |

环境变量：`PAYPAL_CLIENT_ID`、`PAYPAL_CLIENT_SECRET`、`BASE_URL`（公网 https，用于 Web 的 return/cancel URL）。

所有 `/api/trial/*` 请求建议带 `PayPal-Client-Metadata-Id`（见 §6）。

### 2.1 初始化凭据

```json
GET /api/config              → { "paypalClientId": "AeA1...", "currency": "USD" }   // 原生 App
GET /api/paypal/client-token → { "clientToken": "A21AA..." }                        // Web vault 必须用
```

### 2.2 `POST /api/trial/setup-token`

```json
{
  "buyerId": "user-123",
  "productId": "aurora-s1-trial",
  "qty": 1,
  "shipping": {
    "firstName": "Ben", "lastName": "Li",
    "streetAddress": "1 Cheeseman Ave", "apartment": "",
    "locality": "Brighton East", "region": "VIC", "postalCode": "3001",
    "countryCode": "AU", "phone": "0400000000"
  },
  "mobileScheme": "sdk.ios.paypal",
  "returnPath": "/product.html?id=aurora-s1-trial"
}
```

- `mobileScheme` **只有原生 App 传**（iOS `sdk.ios.paypal`、Android 你的 scheme）；Web 不传。
- 响应 `201`：`{ "trial": { "id": "TRL-...", "status": "PENDING_APPROVAL" }, "setupToken": { "id": "...", "status": "PAYER_ACTION_REQUIRED" } }`

### 2.3 `POST /api/trial/confirm`

```json
{ "trialId": "TRL-...", "setupTokenId": "6GC52567HF4671921" }
```

服务端用 setup token 换 `vault_id`，返回 `TRIAL_ACTIVE` + `daysLeft: 30`。重复调用返回 `duplicate: true`。

### 2.4 `POST /api/trial/:id/charge`

```json
{ "charged": true, "trial": { "status": "CHARGED",
  "chargeOrder": { "id": "1PR38567TT384011A", "captureId": "1A6163386N4662941" } } }
```

已扣过再调 → `409`。

### 2.5 `POST /api/trial/:id/cancel`

```json
{ "cancelled": true, "tokenDeleted": true,
  "trial": { "status": "CANCELLED", "returnLabel": "LX-RET-MWZMJ8IA" } }
```

先 `DELETE /v3/vault/payment-tokens/{vault_id}`；删除失败只记 warning，仍标记 `CANCELLED`。

### 2.6 PayPal 调用对照

| 动作 | PayPal API | 仓库位置 |
|---|---|---|
| 建「保存账户」会话 | `POST /v3/vault/setup-tokens` | `server.js:1581`（`paypalRest`） |
| 换长期 vault | `POST /v3/vault/payment-tokens` | `server.js:1706`（`paypalRest`） |
| 第 30 天扣款 | `POST /v2/checkout/orders` + `/capture` | `server.js:1421` `chargeVault()` |
| 取消解绑 | `DELETE /v3/vault/payment-tokens/{id}` | `server.js:1814`（`paypalRest`） |

setup token 关键字段：

```js
{
  customer: { id: buyerId.slice(0, 20) },              // 最长 20 字符
  payment_source: { paypal: {
    usage_type: "MERCHANT", customer_type: "CONSUMER",
    permit_multiple_payment_tokens: true,
    experience_context: {
      brand_name: "Your Store", locale: "en-US",
      return_url: mobileScheme ? `${mobileScheme}://vault/success` : `${BASE_URL}/product.html?...`,
      cancel_url: mobileScheme ? `${mobileScheme}://vault/cancel` : `${BASE_URL}/product.html?...`,
      vault_instruction: "ON_PAYER_APPROVAL"
    }
  }}
}
```

扣款关键字段（REST wire format；仓库里用 SDK 时是 camelCase：`purchaseUnits` / `paymentSource.vaultId`）：

```js
{
  intent: "CAPTURE",
  purchase_units: [{ amount: { currency_code: "USD", value: "219.00" } }],  // 必须字符串
  payment_source: { paypal: { vault_id: "6h7591983c074291e" } }
}
// 必须带 PayPal-Request-Id（SDK: paypalRequestId）
```

---

## 3. Web 集成

**对应代码**

| 文件 | 作用 |
|---|---|
| `public/product.html:9` | 最先载入 FraudNet |
| `public/js/fraudnet.js` | 生成 CMID + `fnparams` 参数块 + 载入 `fb.js` |
| `public/js/trial.js:249` | `initSdk()`：取 client token、`createInstance` |
| `public/js/trial.js:262` | `createPayPalSavePaymentSession()`（onApprove / onCancel / onError） |
| `public/js/trial.js:309` / `352` / `379` / `397` | setup-token / confirm / cancel / charge 请求（带 CMID） |

1. 载入 FraudNet（§6.1），拿到 CMID。
2. 用 **client token** 初始化 SDK，创建「保存账户」会话：

```js
const { clientToken } = await (await fetch("/api/paypal/client-token")).json();
const sdk = await paypal.createInstance({
  clientToken, components: ["paypal-payments"], pageType: "checkout"
});
const saveSession = sdk.createPayPalSavePaymentSession({
  onApprove: async (d) => {
    await fetch("/api/trial/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...PayPalRisk.headers() },
      body: JSON.stringify({ trialId, setupTokenId: d.vaultSetupToken || d.setupTokenId })
    });
  },
  onCancel: () => resetUi(),
  onError: (e) => showError(e)
});
```

3. 建 setup token，再弹 PayPal：

```js
const r = await fetch("/api/trial/setup-token", {
  method: "POST",
  headers: { "Content-Type": "application/json", ...PayPalRisk.headers() },
  body: JSON.stringify({ buyerId, productId, qty: 1, shipping })
});
const { trial, setupToken } = await r.json();
await saveSession.start({ presentationMode: "auto" },
  Promise.resolve({ vaultSetupToken: setupToken.id }));
```

手机浏览器建议 `presentationMode: "redirect"`（回来用 `hasReturned()` / `resume()` 收尾）。

---

## 4. iOS 集成（paypal-ios 2.0.1）

**对应代码**

| 文件 | 作用 |
|---|---|
| `mobile-trial-demo/ios/project.yml:31` | 依赖 `FraudProtection`（内建 PPRiskMagnes） |
| `mobile-trial-demo/ios/Sources/ContentView.swift:34` | `baseURL`（可用 `TRIAL_BASE_URL` 覆盖） |
| `mobile-trial-demo/ios/Sources/ContentView.swift:95` | 统一 `request()`，自动加 CMID 头 |
| `mobile-trial-demo/ios/Sources/ContentView.swift:115` | `loadClientID()` + Magnes `collectDeviceData()` |
| `mobile-trial-demo/ios/Sources/ContentView.swift:185` | `startTrial()` → 调 setup-token（`mobileScheme: "sdk.ios.paypal"`） |
| `mobile-trial-demo/ios/Sources/ContentView.swift:214` | `vault(setupTokenID:)` |
| `mobile-trial-demo/ios/Sources/ContentView.swift:231` | `/api/trial/confirm` |
| `mobile-trial-demo/ios/Sources/ContentView.swift:249` / `270` | 扣款 / 取消 |

```swift
let client = PayPalWebCheckoutClient(
    config: CoreConfig(clientID: clientId, environment: .sandbox)
)
client.vault(PayPalVaultRequest(setupTokenID: setupTokenId)) { result in
    switch result {
    case .success: Task { await confirm(trialId: trialId, setupTokenId: setupTokenId) }
    case .failure(let e): print(e)
    }
}
```

要点：建 setup token 时**必须传 `mobileScheme`**，令 `return_url` = `sdk.ios.paypal://vault/success`。
不传就会跳回 https 网页，`ASWebAuthenticationSession` 收不到回调。

---

## 5. Android 集成（paypal-web-payments 2.3.0）

**对应代码**

| 文件 | 作用 |
|---|---|
| `mobile-trial-demo/android/app/build.gradle.kts:29` | `com.paypal.android:fraud-protection:2.3.0` |
| `mobile-trial-demo/android/app/src/main/java/com/benli/trialvault/MainActivity.kt:109` | `request()`，自动加 CMID 头 |
| `mobile-trial-demo/android/app/src/main/java/com/benli/trialvault/MainActivity.kt:136` | `collectDeviceData()`（Magnes） |
| `mobile-trial-demo/android/app/src/main/java/com/benli/trialvault/MainActivity.kt:179` | `startTrial()` |
| `mobile-trial-demo/android/app/src/main/java/com/benli/trialvault/MainActivity.kt:212` | `client.vault(this, PayPalWebVaultRequest(token))` |
| `mobile-trial-demo/android/app/src/main/java/com/benli/trialvault/MainActivity.kt:218` | `onNewIntent()` → `finishVault(intent)` |
| `mobile-trial-demo/android/app/src/main/java/com/benli/trialvault/MainActivity.kt:230` / `250` / `269` | confirm / charge / cancel |
| `mobile-trial-demo/android/app/src/main/AndroidManifest.xml:27` | `<data android:scheme="com.benli.trialvault" />` |

```kotlin
when (val r = client.vault(this, PayPalWebVaultRequest(setupTokenId))) {
    is PayPalPresentAuthChallengeResult.Success -> {}
    is PayPalPresentAuthChallengeResult.Failure -> showError(r.error)
}

override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    when (val r = client.finishVault(intent)) {
        is PayPalWebCheckoutFinishVaultResult.Success -> confirmTrial()
        is PayPalWebCheckoutFinishVaultResult.Failure -> showError(r.error)
        PayPalWebCheckoutFinishVaultResult.Canceled -> setStatus("Cancelled")
        PayPalWebCheckoutFinishVaultResult.NoResult -> {}
    }
}
```

`launchMode` 必须 `singleTop`，`android:scheme` 必须与 `mobileScheme` 完全一致，否则 `finishVault()` 收不到。

---

## 6. 风控信号（FraudNet / Magnes）

PayPal Risk 要用设备指纹评估这笔 vault / 扣款；缺数据会更常要求额外验证甚至拒绝。
做法：客户端生成 **32 位 CMID** → 每个请求带 `PayPal-Client-Metadata-Id` → 服务端转发给 PayPal。

**对应代码**

| 端 | 位置 |
|---|---|
| Web | `public/js/fraudnet.js`（全文件）、`public/js/trial.js:39` `riskHeaders()` |
| iOS | `mobile-trial-demo/ios/Sources/ContentView.swift:115-127`（`FraudProtection` 产品）、`:3` import |
| Android | `mobile-trial-demo/android/app/src/main/java/com/benli/trialvault/MainActivity.kt:136-138`（收集）、`:114-115`（加头） |
| 服务端接收 / 校验 | `server.js:136` `requestClientMetadataId()` |
| 服务端转发 | `server.js:144` `paypalRest()`；`server.js:1421` `chargeVault(cmid)` |

### 6.1 Web — FraudNet

```js
// 每会话一个 32 位 hex CMID
const cmid = crypto.randomUUID().replace(/-/g, "");

// 参数块（fncls 值固定）
const p = document.createElement("script");
p.type = "application/json";
p.setAttribute("fncls", "fnparams-dede7cc5-15fd-4c75-a9f4-36c430ee3a99");
p.textContent = JSON.stringify({ f: cmid, s: "unique-flow-id" });
document.head.appendChild(p);

// 载入 fb.js，它会上报设备数据
const s = document.createElement("script");
s.src = "https://c.paypal.com/da/r/fb.js";
s.async = true;
document.head.appendChild(s);
```

之后所有自有接口带 `PayPal-Client-Metadata-Id: cmid`。有 CSP 要放行 `c.paypal.com`（script / img / frame）。

### 6.2 iOS — Magnes

```swift
import FraudProtection

let raw = PayPalDataCollector(
  config: CoreConfig(clientID: clientId, environment: .sandbox)
).collectDeviceData()

// ⚠️ 返回 JSON：{"correlation_id":"d286ecb6..."}
let obj = try? JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any]
let cmid = obj?["correlation_id"] as? String ?? ""
```

### 6.3 Android — Magnes

```kotlin
val cmid = PayPalDataCollector(
  CoreConfig(clientId, Environment.SANDBOX)
).collectDeviceData(context)      // 直接返回 32 位 CMID
conn.setRequestProperty("PayPal-Client-Metadata-Id", cmid)
```

### 6.4 服务端转发

接收头 `PayPal-Client-Metadata-Id`（或 body `clientMetadataId`），校验 `^[A-Za-z0-9._-]{8,64}$` 后存到 trial，并附加到：

`POST /v3/vault/setup-tokens`、`POST /v3/vault/payment-tokens`、`POST /v2/checkout/orders`、
`POST /v2/checkout/orders/{id}/capture`、`DELETE /v3/vault/payment-tokens/{id}`。

> `@paypal/paypal-server-sdk` 的 VaultController 不暴露 CMID 参数，所以 vault 三个调用要用
> 原生 REST（`Bearer` token + `PayPal-Client-Metadata-Id` 头），Orders 用 SDK 的 `paypalClientMetadataId`。

验证日志：

```
[cmid] POST /api/trial/setup-token bf5188fd…
paypalRest POST /v3/vault/setup-tokens cmid=bf5188fd…
```

---

## 7. 参考的 PayPal 文档

| 主题 | 链接 |
|---|---|
| Vault / Payment Tokens v3（setup token、payment token、删除） | <https://developer.paypal.com/docs/api/payment-tokens/v3/> |
| Orders v2（建单、capture） | <https://developer.paypal.com/docs/api/orders/v2/> |
| JS SDK v6 参考（`createInstance`、`createPayPalSavePaymentSession`） | <https://developer.paypal.com/sdk/js/reference/#createpaypalsavepaymentsession> |
| JS SDK v6 配置（client token / components） | <https://developer.paypal.com/sdk/js/configuration/> |
| PayPal iOS SDK（含 `FraudProtection` / PPRiskMagnes） | <https://github.com/paypal/paypal-ios> |
| PayPal Android SDK（`paypal-web-payments`、`fraud-protection`） | <https://github.com/paypal/paypal-android> |
| FraudNet 集成（`fnparams`、`fb.js`、CSP） | <https://developer.paypal.com/limited-release/fraudnet/integrate> |
| FraudNet 参数块 | <https://developer.paypal.com/limited-release/fraudnet/integrate/add-parameter-block> |
| FraudNet 参数参考 | <https://developer.paypal.com/limited-release/fraudnet/reference> |
| Magnes 概览（移动端风控） | <https://developer.paypal.com/limited-release/magnes> |
| Magnes Android 集成 | <https://developer.paypal.com/limited-release/magnes/integrate/android> |
| Magnes iOS（Swift）集成 | <https://developer.paypal.com/limited-release/magnes/integrate/ios-swift> |
| Magnes payload 参数 | <https://developer.paypal.com/limited-release/magnes/reference/payload-parameters> |
