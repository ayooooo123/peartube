import XCTest

final class MusicHubAndCraftUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchArguments = [
            "-peartube-e2e",
            "-peartube-ui-seed-music",
            "-peartube-storage", "music-hub-\(UUID().uuidString)",
            "-peartube-lan", "false"
        ]
        XCUIDevice.shared.orientation = .portrait
        app.launch()
    }

    private func element(_ id: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier == %@", id)).firstMatch
    }

    private func tapElement(_ id: String, timeout: TimeInterval = 10, file: StaticString = #filePath, line: UInt = #line) {
        let target = element(id)
        XCTAssertTrue(target.waitForExistence(timeout: timeout), "Missing \(id)", file: file, line: line)
        XCTAssertTrue(target.isHittable, "Not hittable: \(id)", file: file, line: line)
        target.tap()
    }

    func testHomeScopePillsListenSubTabsLikedWorkflowAndMiniPlayerClose() {
        // 1. Verify Home scope pills (All · Music · Liked · Watch)
        XCTAssertTrue(element("home.scope.all").waitForExistence(timeout: 15))
        tapElement("home.scope.music")
        tapElement("home.scope.liked")
        XCTAssertTrue(app.staticTexts["Liked Songs"].waitForExistence(timeout: 10))
        tapElement("home.scope.watch")
        tapElement("home.scope.all")

        // 2. Switch to Listen and verify symmetrical sub-tabs (For You · Liked · Albums · Artists · Tracks)
        tapElement("nav.listen")
        XCTAssertTrue(element("listen.section.foryou").waitForExistence(timeout: 10))
        XCTAssertTrue(element("listen.section.liked").exists)
        XCTAssertTrue(element("listen.section.albums").exists)
        XCTAssertTrue(element("listen.section.artists").exists)
        XCTAssertTrue(element("listen.section.tracks").exists)

        tapElement("listen.section.albums")
        tapElement("listen.section.artists")
        tapElement("listen.section.tracks")

        // 3. Star a song in Tracks, verify it appears in Liked Songs, unlike it, and restore via Undo
        let likeButtonId = "listen.track.like.seed-track-1"
        tapElement(likeButtonId)

        tapElement("listen.section.liked")
        let likedRowId = "liked.song.sig:lunar tides|midnight echo"
        XCTAssertTrue(element(likedRowId).waitForExistence(timeout: 10))

        tapElement("liked.song.unlike.sig:lunar tides|midnight echo")
        let undoButton = element("liked.undo")
        XCTAssertTrue(undoButton.waitForExistence(timeout: 5))
        undoButton.tap()
        XCTAssertTrue(element(likedRowId).waitForExistence(timeout: 5))

        // 4. Start playing a track and verify Mini-Player dock + explicit 1-tap Close button
        tapElement("listen.section.tracks")
        tapElement("listen.track.seed-track-1")

        let dock = element("music.dock")
        XCTAssertTrue(dock.waitForExistence(timeout: 10))
        let closeButton = element("music.dock.close")
        XCTAssertTrue(closeButton.waitForExistence(timeout: 5))
        closeButton.tap()
        XCTAssertTrue(dock.waitForNonExistence(timeout: 5))
    }

    func testShuffleAllIsTheOnePlayButtonOfTheLibrary() {
        XCTAssertTrue(element("nav.listen").waitForExistence(timeout: 15))
        tapElement("nav.listen")

        // 1. One labelled button on each section; Liked keeps its own Play and Shuffle.
        let shuffleAll = app.buttons["library.shuffleAll"]
        for section in ["foryou", "albums", "artists", "tracks"] {
            tapElement("listen.section.\(section)")
            XCTAssertTrue(shuffleAll.waitForExistence(timeout: 5), "No Shuffle all on \(section)")
            XCTAssertTrue(shuffleAll.isEnabled, "Shuffle all is disabled on \(section)")
            XCTAssertEqual(shuffleAll.label, "Shuffle all")
        }
        tapElement("listen.section.liked")
        XCTAssertTrue(shuffleAll.waitForNonExistence(timeout: 5))

        // 2. One saved chip narrows the list, and the count shows only then.
        tapElement("listen.section.albums")
        let count = element("listen.shuffleCount")
        XCTAssertTrue(shuffleAll.waitForExistence(timeout: 5))
        XCTAssertFalse(count.exists)
        XCTAssertEqual(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Saved on'")).count, 1)
        tapElement("listen.saved")
        XCTAssertTrue(count.waitForExistence(timeout: 5))
        XCTAssertEqual(count.label, "2 tracks")
        tapElement("listen.saved")
        XCTAssertTrue(count.waitForNonExistence(timeout: 5))

        // 3. A filter with no match disables the button and does not move it.
        tapElement("listen.section.tracks")
        tapElement("listen.tracks.filter")
        app.typeText("quiet")
        XCTAssertTrue(count.waitForExistence(timeout: 5))
        XCTAssertEqual(count.label, "1 track")
        let frame = shuffleAll.frame
        app.typeText("zz")
        XCTAssertTrue(app.staticTexts["0 tracks"].waitForExistence(timeout: 5))
        XCTAssertFalse(shuffleAll.isEnabled)
        XCTAssertEqual(shuffleAll.frame, frame)
        app.buttons["Clear track filter"].tap()

        // 4. A tap starts the music.
        XCTAssertTrue(count.waitForNonExistence(timeout: 5))
        XCTAssertFalse(element("music.dock").exists)
        shuffleAll.tap()
        XCTAssertTrue(element("music.dock").waitForExistence(timeout: 10))
    }

    func testCastMusicFromIosToAppleTvSimulator() throws {
        // Requires a running Apple TV Simulator advertising _peartube-tvcast._tcp on the local machine
        app.terminate()
        let audioUrl = ProcessInfo.processInfo.environment["PEARTUBE_E2E_AUDIO_URL"] ?? "http://127.0.0.1:18177/sample.m4a"
        app.launchArguments = [
            "-peartube-e2e",
            "-peartube-ui-seed-music",
            "-peartube-storage", "cast-appletv-\(UUID().uuidString)",
            "-peartube-lan", "true"
        ]
        app.launchEnvironment["PEARTUBE_E2E_AUDIO_URL"] = audioUrl
        app.launch()

        // 1. Play seeded track from Listen -> Tracks and open full Music Player
        XCTAssertTrue(element("home.scope.all").waitForExistence(timeout: 15))
        tapElement("nav.listen")
        tapElement("listen.section.tracks")
        tapElement("listen.track.seed-track-1")

        let dock = element("music.dock")
        XCTAssertTrue(dock.waitForExistence(timeout: 10), "Expected iOS music dock after playing track")
        dock.tap()

        // 2. Tap Cast inside iOS Music Player
        tapElement("music.cast", timeout: 12)

        // 3. Verify the running Apple TV Simulator is discovered via Bonjour (_peartube-tvcast._tcp)
        // `ios/e2e.mjs --apple-tv` names its simulator, so that the test never casts to a real TV on this network.
        let tvId = ProcessInfo.processInfo.environment["PEARTUBE_E2E_APPLE_TV_ID"] ?? ""
        let appleTvRow = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "cast.appletv.\(tvId)")).firstMatch
        XCTAssertTrue(appleTvRow.waitForExistence(timeout: 15), "Expected iOS Cast sheet to discover running Apple TV Simulator via Bonjour")

        let shot1 = XCUIScreen.main.screenshot()
        let att1 = XCTAttachment(screenshot: shot1)
        att1.name = "01-ios-cast-sheet-appletv-discovered"
        att1.lifetime = .keepAlways
        add(att1)

        // 4. Tap the discovered Apple TV to cast the active music track
        appleTvRow.tap()
        Thread.sleep(forTimeInterval: 2.0)

        let shot2 = XCUIScreen.main.screenshot()
        let att2 = XCTAttachment(screenshot: shot2)
        att2.name = "02-ios-after-cast-to-appletv"
        att2.lifetime = .keepAlways
        add(att2)
    }
}
