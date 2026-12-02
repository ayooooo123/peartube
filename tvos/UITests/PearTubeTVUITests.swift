import XCTest

final class PearTubeTVUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launch()
    }

    private func capture(_ name: String) {
        let shot = XCUIScreen.main.screenshot()
        let att = XCTAttachment(screenshot: shot)
        att.name = name
        att.lifetime = .keepAlways
        add(att)
    }

    private func press(_ button: XCUIRemote.Button, count: Int = 1, pause: TimeInterval = 0.35) {
        for _ in 0..<count {
            XCUIRemote.shared.press(button)
            Thread.sleep(forTimeInterval: pause)
        }
    }

    func testEndToEndCinemaNavigationDiscoverSearchHistoryAndRooms() throws {
        // 1. Wait for Home full-bleed cinema stage and floating top nav bar
        XCTAssertTrue(app.staticTexts["peartube"].waitForExistence(timeout: 20), "Expected peartube wordmark on Home")
        XCTAssertTrue(app.staticTexts["Trending Movies"].waitForExistence(timeout: 25), "Expected Trending Movies shelf on Home")
        Thread.sleep(forTimeInterval: 1.5)
        capture("01-tvos-home-stage")

        // Glide right across Trending Movies posters and down across multiple Home shelves
        press(.down, count: 1)
        press(.right, count: 3)
        capture("02-tvos-home-focused-poster")

        press(.down, count: 1)
        XCTAssertTrue(app.staticTexts["Trending TV Shows"].waitForExistence(timeout: 10), "Expected Trending TV Shows shelf")
        press(.right, count: 2)
        capture("03-tvos-home-trending-series")

        // 2. Open Title Detail screen from focused TV Show poster
        press(.select, count: 1, pause: 1.5)
        XCTAssertTrue(app.buttons["Sources"].waitForExistence(timeout: 15), "Expected Sources button on Title Detail")
        Thread.sleep(forTimeInterval: 1.2)
        capture("04-tvos-title-detail")

        // Open Sources sheet and dismiss cleanly with Menu
        press(.right, count: 1)
        press(.select, count: 1, pause: 0.8)
        XCTAssertTrue(app.buttons["Close"].waitForExistence(timeout: 8), "Expected Sources overlay Close button")
        press(.menu, count: 1, pause: 0.6)

        // Return to Home via Menu
        press(.menu, count: 1, pause: 0.8)
        XCTAssertTrue(app.staticTexts["peartube"].waitForExistence(timeout: 10), "Expected return to Home")

        // 3. Navigate up to floating top nav bar -> Discover -> Shelves & Sci-Fi 7-column grid
        press(.up, count: 4, pause: 0.3)
        let discoverNav = app.buttons["nav.discover"]
        XCTAssertTrue(discoverNav.waitForExistence(timeout: 8))
        for _ in 0..<6 where !discoverNav.hasFocus {
            press(.right, count: 1, pause: 0.25)
        }
        press(.select, count: 1, pause: 1.5)
        XCTAssertTrue(app.buttons["Shelves"].waitForExistence(timeout: 15), "Expected Discover Shelves button")
        Thread.sleep(forTimeInterval: 1.5)
        capture("05-tvos-discover-shelves")

        // Switch to Sci-Fi genre 7-column grid and scroll down
        press(.down, count: 2, pause: 0.35)
        press(.right, count: 2, pause: 0.35)
        press(.select, count: 1, pause: 1.5)
        press(.down, count: 3, pause: 0.35)
        capture("06-tvos-discover-grid")

        // 4. Navigate to Search -> verify Quick Search + persistent Recent Searches + Clear History
        press(.menu, count: 1, pause: 0.8)
        press(.up, count: 4, pause: 0.3)
        let searchNav = app.buttons["nav.search"]
        XCTAssertTrue(searchNav.waitForExistence(timeout: 8))
        for _ in 0..<6 where !searchNav.hasFocus {
            press(.right, count: 1, pause: 0.25)
        }
        press(.select, count: 1, pause: 1.0)
        XCTAssertTrue(app.staticTexts["Quick Search"].waitForExistence(timeout: 10), "Expected Quick Search on Search screen")

        // Move down to Quick Search chip "Sci-Fi", trigger search, then clear and verify Recent Searches
        press(.down, count: 2, pause: 0.35)
        press(.select, count: 1, pause: 1.5)
        XCTAssertTrue(app.buttons["Clear"].waitForExistence(timeout: 10), "Expected Clear button after quick search")
        capture("07-tvos-search-results")

        // Focus Clear button and tap it
        press(.up, count: 2, pause: 0.3)
        let clearBtn = app.buttons["Clear"]
        for _ in 0..<5 where !clearBtn.hasFocus {
            press(.right, count: 1, pause: 0.25)
        }
        press(.select, count: 1, pause: 0.8)
        XCTAssertTrue(app.staticTexts["Recent Searches"].waitForExistence(timeout: 8), "Expected persistent Recent Searches strip")
        capture("08-tvos-search-history")

        // 5. Visit Library (History tab), Providers, and Account rooms cleanly
        press(.menu, count: 1, pause: 0.8)
        press(.up, count: 4, pause: 0.3)
        let libraryNav = app.buttons["nav.library"]
        XCTAssertTrue(libraryNav.waitForExistence(timeout: 8))
        for _ in 0..<6 where !libraryNav.hasFocus {
            press(.right, count: 1, pause: 0.25)
        }
        press(.select, count: 1, pause: 0.8)
        capture("09-tvos-library")
    }
}
