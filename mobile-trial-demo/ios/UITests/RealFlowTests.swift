import XCTest

/// Real end-to-end: start trial -> PayPal login -> Agree -> TRIAL ACTIVE -> charge.
/// Password comes from TEST_RUNNER_DEMO_PAYPAL_PASSWORD.
final class RealFlowTests: XCTestCase {
    private var app: XCUIApplication!
    private var safari: XCUIApplication { XCUIApplication(bundleIdentifier: "com.apple.SafariViewService") }
    private var springboard: XCUIApplication { XCUIApplication(bundleIdentifier: "com.apple.springboard") }

    private func tapSystemPromptIfAny() {
        for label in ["继续", "Continue", "允许", "Allow"] {
            let b = springboard.buttons[label]
            if b.exists && b.isHittable { b.tap(); return }
        }
    }

    private func tapSafariButton(_ labels: [String]) -> Bool {
        for l in labels {
            let b = safari.buttons[l]
            if b.exists && b.isHittable { b.tap(); return true }
        }
        return false
    }

    func testRealCharge() {
        let pw = ProcessInfo.processInfo.environment["DEMO_PAYPAL_PASSWORD"] ?? ""
        let buyer = ProcessInfo.processInfo.environment["DEMO_BUYER_ID"] ?? "real-ios-run"
        let emailAddr = ProcessInfo.processInfo.environment["DEMO_PAYPAL_EMAIL"] ?? "AUvaulttest@gmail.com"
        print("=== start buyer=\(buyer) pwlen=\(pw.count)")

        app = XCUIApplication()
        app.launchEnvironment["TRIAL_BASE_URL"] = ProcessInfo.processInfo.environment["DEMO_BASE_URL"] ?? "http://localhost:3100"
        app.launchEnvironment["TRIAL_BUYER_ID"] = buyer
        app.launch()

        let start = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Start 30-Day Trial'")).firstMatch
        XCTAssertTrue(start.waitForExistence(timeout: 20), "start button missing")
        start.tap()

        let deadline = Date().addingTimeInterval(180)
        var loggedIn = false
        while Date() < deadline {
            tapSystemPromptIfAny()

            // consent page (signed in) or after login
            if tapSafariButton(["Agree and Continue", "同意并继续", "Agree & Continue", "同意"]) {
                print("=== tapped agree")
                break
            }

            let email = safari.textFields.firstMatch
            if email.exists && email.isHittable && !loggedIn {
                email.tap()
                let current = (email.value as? String) ?? ""
                if current.isEmpty || !current.contains("@") {
                    email.typeText(emailAddr)
                } else if current.lowercased() != emailAddr.lowercased() {
                    // prefilled with another account -> clear then type
                    for _ in 0..<60 { email.typeText(XCUIKeyboardKey.delete.rawValue) }
                    email.typeText(emailAddr)
                }
                tapSafariButton(["Next", "下一页", "下一步"])
                if pw.isEmpty { print("=== WARNING empty password") }
                var ok = false
                for attempt in 1...3 {
                    let pwd = safari.secureTextFields.firstMatch
                    guard pwd.waitForExistence(timeout: 20) else { break }
                    pwd.tap()
                    usleep(700_000)
                    pwd.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 40))
                    usleep(200_000)
                    if attempt == 1 {
                        pwd.typeText(pw)
                    } else {
                        for ch in pw { pwd.typeText(String(ch)); usleep(120_000) }
                    }
                    usleep(500_000)
                    tapSafariButton(["Log In", "登录"])
                    let od = Date().addingTimeInterval(15)
                    while Date() < od {
                        if safari.buttons["Agree and Continue"].exists || safari.buttons["同意并继续"].exists { ok = true; break }
                        if safari.staticTexts["Check your info and try again."].exists ||
                           safari.staticTexts["请检查您的信息，然后重试。"].exists { break }
                        usleep(400_000)
                    }
                    if ok { break }
                    print("=== login attempt \(attempt) failed")
                }
                loggedIn = true
                print("=== password submitted ok=\(ok)")
                continue
            }
            usleep(400_000)
        }
        print("=== login phase done, loggedIn=\(loggedIn)")

        // wait for app to come back
        let activeDeadline = Date().addingTimeInterval(90)
        while Date() < activeDeadline && !app.staticTexts["TRIAL ACTIVE"].exists {
            tapSystemPromptIfAny()
            usleep(500_000)
        }
        XCTAssertTrue(app.staticTexts["TRIAL ACTIVE"].exists, "trial not active\n\(app.debugDescription)\n--- safari ---\n\(safari.debugDescription)")
        sleep(7)

        let charge = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Simulate day 30'")).firstMatch
        XCTAssertTrue(charge.waitForExistence(timeout: 10))
        charge.tap()
        XCTAssertTrue(app.staticTexts["CHARGED"].waitForExistence(timeout: 120), "charge failed")
        sleep(10)
    }
}
