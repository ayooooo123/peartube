import Network
import XCTest

final class PearTubeTVUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchEnvironment["PEARTUBE_STATE_FOLDER"] = "UITest-\(UUID().uuidString)"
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

    /// From Home's content: Up lands on Home, then one press per tab. The new tab must open.
    /// XCUI does not report hasFocus on SwiftUI tabs, so this counts presses instead of asking.
    private func openTabFromHome(_ name: String, file: StaticString = #filePath, line: UInt = #line) {
        let bar = ["home", "watch", "listen", "discover", "search"]
        let home = app.buttons["nav.home"]
        XCTAssertTrue(home.wait(for: \.isSelected, toEqual: true, timeout: 8), "Expected Home first", file: file, line: line)
        press(.up, count: 4, pause: 0.4)
        press(.right, count: bar.firstIndex(of: name)!, pause: 0.6)
        press(.select, count: 1, pause: 1.0)
        let tab = app.buttons["nav.\(name)"]
        XCTAssertTrue(tab.wait(for: \.isSelected, toEqual: true, timeout: 5), "Expected \(name) to open", file: file, line: line)
    }

    func testEndToEndCinemaNavigationDiscoverSearchHistoryAndRooms() throws {
        // 1. Wait for Home full-bleed cinema stage and floating top nav bar
        XCTAssertTrue(app.staticTexts["PearTube"].waitForExistence(timeout: 20), "Expected peartube wordmark on Home")
        XCTAssertTrue(app.staticTexts["Trending Movies"].waitForExistence(timeout: 25), "Expected Trending Movies shelf on Home")
        Thread.sleep(forTimeInterval: 1.5)
        capture("01-tvos-home-stage")
        let firstRowFocus = app.buttons.matching(
            NSPredicate(format: "identifier BEGINSWITH 'card.home.shelf.home_trending_movies.' AND hasFocus == true")
        ).firstMatch
        XCTAssertTrue(firstRowFocus.waitForExistence(timeout: 5), "Expected focus to start on the first row")

        // Focus starts on the first row. Glide right across its posters, then down to the next shelf.
        press(.right, count: 3)
        capture("02-tvos-home-focused-poster")

        press(.select, count: 1, pause: 1.5)
        XCTAssertTrue(app.buttons["Sources"].waitForExistence(timeout: 15), "Expected Sources button on a movie page")
        Thread.sleep(forTimeInterval: 1.2)
        capture("02b-tvos-movie-detail")
        let more = app.staticTexts.matching(NSPredicate(format: "label ENDSWITH 'like this' OR label == 'Credits'")).firstMatch
        XCTAssertTrue(more.waitForExistence(timeout: 5), "Expected the line that leads to the credits")
        XCTAssertLessThanOrEqual(more.frame.maxY, app.frame.maxY - 40, "The page runs past the bottom of the screen")
        press(.menu, count: 1, pause: 1.0)

        press(.down, count: 1)
        XCTAssertTrue(app.staticTexts["Trending TV Shows"].waitForExistence(timeout: 10), "Expected Trending TV Shows shelf")
        press(.right, count: 2)
        capture("03-tvos-home-trending-series")
        let homeCard = app.buttons.matching(
            NSPredicate(format: "identifier BEGINSWITH 'card.home.' AND hasFocus == true")
        ).firstMatch
        XCTAssertTrue(homeCard.exists, "Expected a focused Home card")
        let leftFrom = homeCard.identifier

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
        XCTAssertTrue(app.staticTexts["PearTube"].waitForExistence(timeout: 10), "Expected return to Home")
        XCTAssertTrue(app.buttons[leftFrom].hasFocus, "Expected Back to land on the card that was left")

        // 3. Navigate up to floating top nav bar -> Discover -> Shelves & Sci-Fi 7-column grid
        openTabFromHome("discover")
        XCTAssertTrue(app.buttons["Shelves"].waitForExistence(timeout: 15), "Expected Discover Shelves button")
        Thread.sleep(forTimeInterval: 1.5)
        capture("05-tvos-discover-shelves")

        // Switch to Sci-Fi genre 7-column grid and scroll down
        press(.down, count: 2, pause: 0.35)
        press(.right, count: 2, pause: 0.35)
        press(.select, count: 1, pause: 1.5)
        press(.down, count: 3, pause: 0.35)
        let gridCard = app.buttons.matching(
            NSPredicate(format: "identifier BEGINSWITH 'card.discover.' AND hasFocus == true")
        ).firstMatch
        XCTAssertTrue(gridCard.waitForExistence(timeout: 3), "Expected a focused Discover card")
        let lowerRow = gridCard.identifier
        let rowTop = gridCard.frame.minY
        XCTAssertLessThan(rowTop, 420, "The focused row must be the top one, or the row above is cut in half")
        capture("06-tvos-discover-grid")
        press(.up, count: 1, pause: 1.0)
        XCTAssertTrue(gridCard.waitForExistence(timeout: 3), "Expected Up to reach the row above")
        XCTAssertNotEqual(gridCard.identifier, lowerRow, "Expected Up to reach the row above")
        XCTAssertEqual(gridCard.frame.minY, rowTop, accuracy: 4, "Every grid row must rest at the same height")

        // 4. Navigate to Search -> verify Quick Search + persistent Recent Searches + Clear History
        press(.menu, count: 1, pause: 0.8)
        openTabFromHome("search")
        XCTAssertTrue(app.staticTexts["Quick Search"].waitForExistence(timeout: 10), "Expected Quick Search on Search screen")

        // Move down to Quick Search chip "Sci-Fi", trigger search, then clear and verify Recent Searches
        press(.down, count: 2, pause: 0.35)
        press(.select, count: 1, pause: 1.5)
        XCTAssertTrue(app.buttons["Clear"].waitForExistence(timeout: 10), "Expected Clear button after quick search")
        capture("07-tvos-search-results")

        // The search field holds the focus now; Search and Clear are to its right.
        let clearBtn = app.buttons["Clear"]
        for _ in 0..<5 where !clearBtn.hasFocus {
            press(.right, count: 1, pause: 0.25)
        }
        press(.select, count: 1, pause: 0.8)
        XCTAssertTrue(app.staticTexts["Recent searches on this TV"].waitForExistence(timeout: 8), "Expected persistent recent searches strip")
        capture("08-tvos-search-history")

        // 5. Visit Watch
        press(.menu, count: 1, pause: 0.8)
        openTabFromHome("watch")
        capture("09-tvos-watch")
    }

    /// AVPlayer has no Matroska support, so such a film fails to open.
    func testAFilmThatCannotPlaySaysSoAndGoesBack() throws {
        let film = Data([0x1A, 0x45, 0xDF, 0xA3, 0x8B, 0x42, 0x82, 0x88]) + Data("matroska".utf8)
        let server = try NWListener(using: .tcp, on: 18178)
        server.newConnectionHandler = { connection in
            connection.start(queue: .global())
            connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { _, _, _, _ in
                let head = "HTTP/1.1 200 OK\r\nContent-Type: video/x-matroska\r\nContent-Length: \(film.count)\r\nConnection: close\r\n\r\n"
                connection.send(content: Data(head.utf8) + film, completion: .contentProcessed { _ in connection.cancel() })
            }
        }
        server.start(queue: .global())
        defer { server.cancel() }

        app.terminate()
        app.launchEnvironment["PEARTUBE_CAST_PORT"] = "18176"
        app.launch()
        XCTAssertTrue(app.staticTexts["PearTube"].waitForExistence(timeout: 20), "Expected Home screen to load")

        var load = URLRequest(url: try XCTUnwrap(URL(string: "http://127.0.0.1:18176/cast/load")))
        load.httpMethod = "POST"
        load.setValue("application/json", forHTTPHeaderField: "Content-Type")
        load.httpBody = try JSONSerialization.data(withJSONObject: [
            "streamUrl": "http://127.0.0.1:18178/film.mkv",
            "title": "Test Film",
            "mediaKind": "movie"
        ])
        let loaded = expectation(description: "POST /cast/load")
        URLSession.shared.dataTask(with: load) { _, _, _ in loaded.fulfill() }.resume()
        wait(for: [loaded], timeout: 8)

        let message = app.staticTexts["Can’t play this file"]
        let appeared = message.waitForExistence(timeout: 15)
        capture("13-tvos-film-cannot-play")
        XCTAssertTrue(appeared, "Expected a message in place of a black picture")
        XCTAssertTrue(app.buttons["Back"].hasFocus, "Expected the remote to rest on Back")
        press(.select, count: 1, pause: 1.0)
        XCTAssertFalse(message.exists, "Expected Back to leave the player")
        XCTAssertTrue(app.staticTexts["PearTube"].waitForExistence(timeout: 8), "Expected return to Home")
    }

    func testCastMusicStartsMinimizedAndExpandsToFullPlayer() throws {
        // Relaunch with deterministic LAN cast port so the external sender / E2E harness can cast audio
        app.terminate()
        let castPort = ProcessInfo.processInfo.environment["PEARTUBE_CAST_PORT"] ?? "18176"
        let audioUrl = ProcessInfo.processInfo.environment["PEARTUBE_E2E_AUDIO_URL"] ?? "http://127.0.0.1:18177/sample.m4a"
        app.launchEnvironment["PEARTUBE_CAST_PORT"] = castPort
        app.launch()

        XCTAssertTrue(app.staticTexts["PearTube"].waitForExistence(timeout: 20), "Expected Home screen to load")
        Thread.sleep(forTimeInterval: 1.0)

        // Cast music over the live Apple TV LAN cast HTTP endpoint (simulating phone cast)
        let loadUrl = try XCTUnwrap(URL(string: "http://127.0.0.1:\(castPort)/cast/load"))
        var loadReq = URLRequest(url: loadUrl)
        loadReq.httpMethod = "POST"
        loadReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let loadPayload: [String: Any] = [
            "streamUrl": audioUrl,
            "title": "Midnight City",
            "artist": "M83",
            "album": "Hurry Up, We're Dreaming",
            "mediaKind": "music",
            "startPositionMs": 0
        ]
        loadReq.httpBody = try JSONSerialization.data(withJSONObject: loadPayload)

        let loadDone = expectation(description: "POST /cast/load")
        var loadStatus = 0
        URLSession.shared.dataTask(with: loadReq) { _, resp, _ in
            loadStatus = (resp as? HTTPURLResponse)?.statusCode ?? 0
            loadDone.fulfill()
        }.resume()
        wait(for: [loadDone], timeout: 8)
        XCTAssertEqual(loadStatus, 200, "Expected 200 OK from Apple TV /cast/load")

        // Verify music starts MINIMIZED: top-nav Now Playing pill & bottom mini dock appear, full player does NOT
        let miniOpen = app.buttons["music.mini.open"]
        let topPill = app.buttons["nav.musicNowPlaying"]
        XCTAssertTrue(miniOpen.waitForExistence(timeout: 8), "Expected minimized music dock Open Player button")
        XCTAssertTrue(topPill.waitForExistence(timeout: 8), "Expected top-nav Now Playing pill")
        XCTAssertFalse(app.buttons["music.full.minimize"].exists, "Full music player must NOT auto-open on cast")
        Thread.sleep(forTimeInterval: 1.5)
        capture("10-tvos-cast-music-minimized")

        // Verify live playback state over GET /cast/state (minimized & playing)
        let stateUrl = try XCTUnwrap(URL(string: "http://127.0.0.1:\(castPort)/cast/state"))
        let stateCheck1 = expectation(description: "GET /cast/state minimized")
        var stateJson1: [String: Any] = [:]
        URLSession.shared.dataTask(with: stateUrl) { data, _, _ in
            if let data, let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                stateJson1 = obj
            }
            stateCheck1.fulfill()
        }.resume()
        wait(for: [stateCheck1], timeout: 6)
        let st1 = stateJson1["state"] as? [String: Any] ?? [:]
        XCTAssertEqual(st1["expanded"] as? Bool, false, "Expected cast state expanded=false while minimized")
        XCTAssertEqual(st1["mediaKind"] as? String, "music")

        // Open full music player via top-nav Now Playing pill (press Up to top bar, navigate right to pill, select)
        press(.up, count: 4, pause: 0.3)
        for _ in 0..<10 where !topPill.hasFocus {
            press(.right, count: 1, pause: 0.25)
        }
        XCTAssertTrue(topPill.hasFocus, "Expected Siri Remote focus to reach top-nav Now Playing pill")
        press(.select, count: 1, pause: 1.0)

        let fullMinimize = app.buttons["music.full.minimize"]
        XCTAssertTrue(fullMinimize.waitForExistence(timeout: 8), "Expected full-screen music player to open")
        XCTAssertTrue(app.staticTexts["Midnight City"].exists, "Expected track title in full music player")
        XCTAssertTrue(app.staticTexts["M83"].exists, "Expected artist in full music player")
        Thread.sleep(forTimeInterval: 1.0)
        capture("11-tvos-cast-music-fullscreen")

        // Press Menu on Siri Remote to minimize back to browsing while music keeps playing
        press(.menu, count: 1, pause: 0.9)
        XCTAssertFalse(fullMinimize.exists, "Expected Menu press to minimize full music player")
        XCTAssertTrue(miniOpen.waitForExistence(timeout: 6), "Expected minimized dock to remain visible after minimizing")
        XCTAssertTrue(topPill.exists, "Expected top-nav Now Playing pill to remain visible")
        capture("12-tvos-cast-music-reminimized")

        // Send remote pause and stop commands from phone sender and verify music dock dismisses on stop
        func sendCmd(_ action: String) {
            guard let cmdUrl = URL(string: "http://127.0.0.1:\(castPort)/cast/command") else { return }
            var req = URLRequest(url: cmdUrl)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONSerialization.data(withJSONObject: ["action": action])
            let exp = expectation(description: "cmd \(action)")
            URLSession.shared.dataTask(with: req) { _, _, _ in exp.fulfill() }.resume()
            wait(for: [exp], timeout: 6)
        }
        sendCmd("pause")
        Thread.sleep(forTimeInterval: 0.5)
        sendCmd("stop")
        Thread.sleep(forTimeInterval: 0.8)
        XCTAssertFalse(miniOpen.exists, "Expected minimized music dock to disappear after remote stop")
    }
}
