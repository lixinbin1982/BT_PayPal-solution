import SwiftUI
import PayPalWebPayments
import FraudProtection
import CorePayments

// MARK: - API models

struct TokenInfo: Decodable { let id: String; let status: String }
struct ChargeInfo: Decodable { let id: String; let status: String; let captureId: String?; let amount: String }
struct TrialInfo: Decodable {
    let id: String
    let status: String
    let total: String
    let trialDays: Int
    let daysLeft: Int?
    let returnLabel: String?
    let chargeOrder: ChargeInfo?
}
struct ConfigResponse: Decodable { let paypalClientId: String }
struct SetupResponse: Decodable { let trial: TrialInfo; let setupToken: TokenInfo }
struct StateResponse: Decodable { let trial: TrialInfo? }
struct TrialResponse: Decodable { let trial: TrialInfo }

// MARK: - Model

@MainActor
final class TrialModel: ObservableObject {
    @Published var busy = false
    @Published var status = "Not started"
    @Published var detail = ""
    @Published var logs: [String] = []

    /// Override with TRIAL_BASE_URL (e.g. http://localhost:3100) for local demos.
    let baseURL = URL(string: ProcessInfo.processInfo.environment["TRIAL_BASE_URL"] ?? "https://lumenx.benlidemo.com")!
    let buyerId: String

    private var clientID: String?
    private var clientMetadataId: String = ""
    private var paypalClient: PayPalWebCheckoutClient?
    private var trial: TrialInfo?
    private var pending: (trialId: String, setupTokenId: String)?

    init() {
        if let forced = ProcessInfo.processInfo.environment["TRIAL_BUYER_ID"], !forced.isEmpty {
            buyerId = forced
        } else if let saved = UserDefaults.standard.string(forKey: "buyerId") {
            buyerId = saved
        } else {
            let id = "ios-" + String(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(10))
            buyerId = id
            UserDefaults.standard.set(id, forKey: "buyerId")
        }
        Task { await restore() }
    }

    func restore() async {
        do {
            let st: StateResponse = try await request(
                "GET",
                "/api/trial/state?buyerId=\(buyerId)&productId=aurora-s1-trial",
                as: StateResponse.self
            )
            guard let t = st.trial else { return }
            trial = t
            switch t.status {
            case "TRIAL_ACTIVE":
                status = "TRIAL ACTIVE"
                detail = "\(t.id) · \(t.daysLeft ?? 0) day(s) left · \(money(t.total)) charged on day \(t.trialDays) unless cancelled"
            case "CHARGED":
                status = "CHARGED"
                detail = "\(t.id) · order \(t.chargeOrder?.id ?? "—") · capture \(t.chargeOrder?.captureId ?? "—")"
            case "CANCELLED":
                status = "CANCELLED"
                detail = "\(t.id) · return label \(t.returnLabel ?? "—")"
            default:
                status = t.status
                detail = t.id
            }
            log("Restored \(t.status) trial \(t.id)")
        } catch {
            // no existing trial is fine
        }
    }

    var canCharge: Bool { trial?.status == "TRIAL_ACTIVE" }
    var canCancel: Bool { trial?.status == "TRIAL_ACTIVE" }

    private func log(_ line: String) {
        logs.insert(line, at: 0)
        if logs.count > 40 { logs.removeLast() }
    }

    // MARK: HTTP

    private func request<T: Decodable>(_ method: String, _ path: String, body: [String: Any]? = nil, as: T.Type) async throws -> T {
        let url = URL(string: path, relativeTo: baseURL) ?? baseURL.appendingPathComponent(path)
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = 45
        if !clientMetadataId.isEmpty {
            req.setValue(clientMetadataId, forHTTPHeaderField: "PayPal-Client-Metadata-Id")
        }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, resp) = try await URLSession.shared.data(for: req)
        guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let text = String(data: data, encoding: .utf8) ?? "HTTP error"
            throw NSError(domain: "api", code: 1, userInfo: [NSLocalizedDescriptionKey: text])
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    private func loadClientID() async throws -> String {
        let cfg: ConfigResponse = try await request("GET", "/api/config", as: ConfigResponse.self)
        if clientMetadataId.isEmpty {
            // Magnes (PayPal Risk SDK) — device data for PayPal Risk Services.
            // Returns `{"correlation_id":"<32-char CMID>"}`; we forward the id only.
            let raw = PayPalDataCollector(
                config: CoreConfig(clientID: cfg.paypalClientId, environment: .sandbox)
            ).collectDeviceData()
            if let data = raw.data(using: .utf8),
               let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let id = json["correlation_id"] as? String, !id.isEmpty {
                clientMetadataId = id
            }
            log("Magnes CMID \(String(clientMetadataId.prefix(8)))…")
        }
        return cfg.paypalClientId
    }

    private func shipping() -> [String: Any] {
        [
            "firstName": "Ben", "lastName": "LI",
            "streetAddress": "1 Cheeseman Ave", "locality": "Brighton East",
            "region": "VIC", "postalCode": "3001", "countryCode": "US",
            "phone": "0400000000"
        ]
    }

    // MARK: Flow

    func loadState() {
        Task {
            do {
                let st: StateResponse = try await request("GET", "/api/trial/state?buyerId=\(buyerId)&productId=aurora-s1-trial", as: StateResponse.self)
                if let t = st.trial {
                    trial = t
                    status = t.status.replacingOccurrences(of: "_", with: " ")
                    detail = t.id + " · " + (t.chargeOrder.map { "charged " + $0.amount } ?? "balance " + t.total)
                    log("Loaded existing trial \(t.id) (\(t.status))")
                }
            } catch {
                log("state: \(error.localizedDescription)")
            }
        }
    }

    func refresh() async {
        do {
            if clientID == nil { clientID = try await loadClientID() }
            let state: StateResponse = try await request(
                "GET",
                "/api/trial/state?buyerId=\(buyerId)&productId=aurora-s1-trial",
                as: StateResponse.self
            )
            if let t = state.trial {
                trial = t
                status = t.status.replacingOccurrences(of: "_", with: " ")
                if let order = t.chargeOrder {
                    detail = "order \(order.id) · capture \(order.captureId ?? "—")"
                } else if let label = t.returnLabel {
                    detail = "Return label \(label) — nothing charged"
                } else if let days = t.daysLeft {
                    detail = "\(t.id) · \(days) days left of \(t.trialDays)"
                }
                log("Loaded existing trial \(t.id) — \(t.status)")
            }
        } catch {
            log("state: \(error.localizedDescription)")
        }
    }

    func startTrial() {
        guard !busy else { return }
        busy = true
        status = "Creating setup token…"
        Task {
            defer { busy = false }
            do {
                if clientID == nil { clientID = try await loadClientID() }
                let setup: SetupResponse = try await request("POST", "/api/trial/setup-token", body: [
                    "buyerId": buyerId,
                    "productId": "aurora-s1-trial",
                    "qty": 1,
                    "mobileScheme": "sdk.ios.paypal",
                    "shipping": shipping(),
                    "note": "iOS 2.0.1 demo"
                ], as: SetupResponse.self)
                trial = setup.trial
                pending = (setup.trial.id, setup.setupToken.id)
                log("Setup token \(setup.setupToken.id)")
                status = "Opening PayPal vault…"
                try await vault(setupTokenID: setup.setupToken.id)
            } catch {
                status = "Error"
                detail = error.localizedDescription
                log("❌ \(error.localizedDescription)")
            }
        }
    }

    private func vault(setupTokenID: String) async throws {
        guard let clientID else { throw NSError(domain: "api", code: 2, userInfo: [NSLocalizedDescriptionKey: "Missing client id"]) }
        let client = PayPalWebCheckoutClient(config: CoreConfig(clientID: clientID, environment: .sandbox))
        paypalClient = client // keep a strong reference for the whole flow
        log("PayPalWebCheckoutClient.vault(setupTokenID:) — SDK 2.0.1")

        let result: PayPalVaultResult = try await withCheckedThrowingContinuation { (cont: CheckedContinuation<PayPalVaultResult, Error>) in
            client.vault(PayPalVaultRequest(setupTokenID: setupTokenID)) { res in
                switch res {
                case .success(let r): cont.resume(returning: r)
                case .failure(let e): cont.resume(throwing: e)
                }
            }
        }
        log("Vault result tokenID \(result.tokenID)")
        guard let pending else { return }

        let confirm: TrialResponse = try await request("POST", "/api/trial/confirm", body: [
            "trialId": pending.trialId,
            "setupTokenId": setupTokenID,
            "buyerId": buyerId
        ], as: TrialResponse.self)
        trial = confirm.trial
        status = "TRIAL ACTIVE"
        detail = "\(confirm.trial.id) · Day 0 of \(confirm.trial.trialDays) · \(money(confirm.trial.total)) charged on day \(confirm.trial.trialDays) unless cancelled"
        log("✅ Trial active — nothing charged today")
    }

    func charge() {
        guard let trial, !busy else { return }
        busy = true
        status = "Charging saved PayPal account…"
        Task {
            defer { busy = false }
            do {
                let resp: TrialResponse = try await request("POST", "/api/trial/\(trial.id)/charge", as: TrialResponse.self)
                self.trial = resp.trial
                status = "CHARGED"
                let order = resp.trial.chargeOrder
                detail = "\(money(order?.amount ?? resp.trial.total)) · order \(order?.id ?? "—") · capture \(order?.captureId ?? "—")"
                log("💳 Charged \(detail)")
            } catch {
                status = "Charge failed"
                detail = error.localizedDescription
                log("❌ \(error.localizedDescription)")
            }
        }
    }

    func cancel() {
        guard let trial, !busy else { return }
        busy = true
        status = "Cancelling trial…"
        Task {
            defer { busy = false }
            do {
                let resp: TrialResponse = try await request("POST", "/api/trial/\(trial.id)/cancel", as: TrialResponse.self)
                self.trial = resp.trial
                status = "CANCELLED"
                detail = "Return label \(resp.trial.returnLabel ?? "—") — nothing charged"
                log("📦 Cancelled, return label \(resp.trial.returnLabel ?? "—")")
            } catch {
                status = "Cancel failed"
                detail = error.localizedDescription
                log("❌ \(error.localizedDescription)")
            }
        }
    }

    private func money(_ v: String) -> String { "$" + v }
}

// MARK: - UI

struct ContentView: View {
    @StateObject private var model = TrialModel()

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text("PayPal Vault without purchase")
                        .font(.caption).foregroundStyle(.secondary)
                    Text(model.status).font(.title2.bold())
                    if !model.detail.isEmpty {
                        Text(model.detail).font(.subheadline).foregroundStyle(.secondary)
                    }

                    Button {
                        model.startTrial()
                    } label: {
                        Label("Start 30-Day Trial — Link PayPal", systemImage: "lock.shield")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(model.busy)

                    Button("Simulate day 30 — charge saved account") { model.charge() }
                        .buttonStyle(.bordered)
                        .disabled(!model.canCharge || model.busy)

                    Button("Cancel trial & return") { model.cancel() }
                        .buttonStyle(.bordered)
                        .disabled(!model.canCancel || model.busy)

                    Divider()
                    Text("buyerId \(model.buyerId)").font(.caption2).foregroundStyle(.secondary)
                    Text("SDK: paypal-ios 2.0.1 · PayPalWebPayments").font(.caption2).foregroundStyle(.secondary)

                    ForEach(model.logs, id: \.self) { line in
                        Text(line).font(.caption.monospaced())
                    }
                }
                .padding(20)
            }
            .navigationTitle("Trial Vault Demo")
            .task { await model.refresh() }
        }
        .onAppear {
            if ProcessInfo.processInfo.arguments.contains("-autoStart") {
                model.startTrial()
            }
        }
    }
}
