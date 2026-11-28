import XCTest

/// Drives the demo end-to-end for screen recording (local server).
final class DemoRecordingTests: XCTestCase {
    func testCharge() { run(mode: "charge") }
    func testCancel() { run(mode: "cancel") }

    private func run(mode: String) {
        let app = XCUIApplication()
        app.launchEnvironment["TRIAL_BASE_URL"] = ProcessInfo.processInfo.environment["DEMO_BASE_URL"] ?? "http://localhost:3100"
        app.launchEnvironment["TRIAL_BUYER_ID"] = mode == "charge" ? "ios-demo" : "ios-demo-cancel"
        app.launch()

        XCTAssertTrue(app.staticTexts["TRIAL ACTIVE"].waitForExistence(timeout: 30), "trial not active")
        sleep(3)

        let needle = mode == "charge" ? "Simulate day 30" : "Cancel trial"
        let button = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", needle)).firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 10), "button \(needle) not found")
        button.tap()

        let done = mode == "charge" ? "CHARGED" : "CANCELLED"
        XCTAssertTrue(app.staticTexts[done].waitForExistence(timeout: 120), "\(done) not reached")
        sleep(6)
    }
}
