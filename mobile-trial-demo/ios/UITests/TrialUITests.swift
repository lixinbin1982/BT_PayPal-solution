import XCTest

final class TrialUITests: XCTestCase {
    func testChargeSavedAccount() {
        let app = XCUIApplication()
        app.launch()

        XCTAssertTrue(app.staticTexts["TRIAL ACTIVE"].waitForExistence(timeout: 25), "active trial not restored")

        let charge = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Simulate day 30'")).firstMatch
        XCTAssertTrue(charge.exists)
        charge.tap()

        XCTAssertTrue(app.staticTexts["CHARGED"].waitForExistence(timeout: 60), "charge did not complete")
        sleep(2)
        let a = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        a.lifetime = .keepAlways
        add(a)
    }
}
