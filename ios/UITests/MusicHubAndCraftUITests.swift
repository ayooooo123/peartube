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
}
