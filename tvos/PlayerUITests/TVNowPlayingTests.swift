import UIKit
import XCTest

final class TVNowPlayingTests: XCTestCase {
    // XCUI can stop reporting hasFocus on SwiftUI tabs. Match the center of the item that tvOS has
    // focused against the tab's independent accessibility frame.
    @MainActor
    private func holdsFocus(_ tab: XCUIElement, status: XCUIElement, within seconds: TimeInterval) -> Bool {
        let focused = NSPredicate { _, _ in
            guard let value = status.value as? String, !value.isEmpty else { return false }
            return tab.frame.contains(NSCoder.cgPoint(for: value))
        }
        return XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: focused, object: nil)], timeout: seconds) == .completed
    }

    /// The real root view, model and Menu routing. The stream never answers, so no media plays.
    @MainActor
    func testProductionRootKeepsOneSessionThroughMenuAndTabs() {
        continueAfterFailure = false
        let app = XCUIApplication()
        let remote = XCUIRemote.shared
        app.launchArguments = ["production-root"]
        app.launch()

        let home = app.buttons["nav.home"]
        let account = app.buttons["nav.account"]
        let launcher = app.buttons["tv.nowPlaying"]
        let expand = app.buttons["tv.mini.expand"]
        let transport = app.buttons["tv.transport.toggle"]
        let mini = app.descendants(matching: .any)["tv.mini"]
        let status = app.staticTexts["test.focusPoint"]

        func expectFocus(_ button: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
            XCTAssertTrue(button.waitForExistence(timeout: 5), file: file, line: line)
            XCTAssertTrue(button.wait(for: \.hasFocus, toEqual: true, timeout: 3),
                          "Expected focus on \(button.identifier)", file: file, line: line)
        }
        func attachScreen(_ name: String) {
            let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            attachment.name = name
            attachment.lifetime = .keepAlways
            add(attachment)
        }

        // Pause first: the controls hide by themselves only while the video plays.
        XCTAssertTrue(transport.waitForExistence(timeout: 10))
        remote.press(.playPause)
        XCTAssertTrue(transport.wait(for: \.label, toEqual: "Play", timeout: 3))
        remote.press(.menu)
        XCTAssertTrue(transport.waitForNonExistence(timeout: 5))
        XCTAssertFalse(launcher.exists)
        // Up brings the hidden controls back, and the remote can still move between them.
        remote.press(.up)
        expectFocus(transport)
        remote.press(.right)
        let more = app.buttons["tv.transport.more"]
        expectFocus(more)
        remote.press(.select)
        expectFocus(app.buttons["tv.transport.backward"])
        XCTAssertFalse(transport.exists)
        // Menu closes More first, then the controls, then moves the video to the corner.
        remote.press(.menu)
        expectFocus(more)
        remote.press(.menu)
        XCTAssertTrue(transport.waitForNonExistence(timeout: 5))
        remote.press(.menu)
        expectFocus(launcher)
        XCTAssertTrue(mini.exists)
        XCTAssertTrue(home.isSelected)
        attachScreen("tv-production-corner")

        remote.press(.select)
        expectFocus(expand)
        remote.press(.menu)
        XCTAssertTrue(expand.waitForNonExistence(timeout: 5))
        expectFocus(launcher)

        // Menu on another tab goes Home. It does not touch the video or leave the app.
        remote.press(.right)
        expectFocus(app.buttons["nav.cast"])
        remote.press(.right)
        XCTAssertTrue(holdsFocus(account, status: status, within: 5), "Got \(String(describing: status.value))")
        remote.press(.select)
        XCTAssertTrue(account.wait(for: \.isSelected, toEqual: true, timeout: 3))
        attachScreen("tv-production-account")
        remote.press(.menu)
        XCTAssertTrue(home.wait(for: \.isSelected, toEqual: true, timeout: 5))
        XCTAssertEqual(app.state, .runningForeground)
        XCTAssertTrue(mini.exists)

        // Await each hop, because a focus animation can outlive a simulated press.
        XCTAssertTrue(holdsFocus(account, status: status, within: 5), "Got \(String(describing: status.value))")
        remote.press(.left)
        expectFocus(app.buttons["nav.cast"])
        remote.press(.left)
        XCTAssertTrue(holdsFocus(launcher, status: status, within: 5), "Got \(String(describing: status.value))")
        remote.press(.select)
        expectFocus(expand)
        remote.press(.select)
        expectFocus(transport)
        // A replacement session would start playing.
        XCTAssertEqual(transport.label, "Play")
        remote.press(.right)
        expectFocus(more)
        remote.press(.select)
        expectFocus(app.buttons["tv.transport.backward"])
        for identifier in ["forward", "minimize", "info"] {
            remote.press(.right)
            expectFocus(app.buttons["tv.transport.\(identifier)"])
        }
        // Behind the sheet, Right once reached Stop and Select ended the video.
        remote.press(.select)
        let closeInfo = app.buttons["Close"]
        expectFocus(closeInfo)
        attachScreen("tv-production-info")
        remote.press(.right)
        expectFocus(closeInfo)
        remote.press(.select)
        XCTAssertTrue(closeInfo.waitForNonExistence(timeout: 5))
        expectFocus(app.buttons["tv.transport.info"])
        let stop = app.buttons["tv.transport.stop"]
        remote.press(.right)
        expectFocus(stop)
        remote.press(.select)
        XCTAssertTrue(stop.waitForNonExistence(timeout: 5))
        XCTAssertFalse(transport.exists)
        XCTAssertFalse(launcher.exists)
        XCTAssertFalse(mini.exists)
        XCTAssertTrue(home.isSelected)
        attachScreen("tv-production-after-stop")
    }
    /// With no free corner, the picture hides instead of covering the focused item.
    @MainActor
    func testTheCornerHidesWhileAFocusedItemFillsThePage() {
        continueAfterFailure = false
        let app = XCUIApplication()
        let remote = XCUIRemote.shared
        app.launchArguments = ["full-page-card"]
        app.launch()
        let status = app.staticTexts["browser.featured"]
        let mini = app.descendants(matching: .any)["tv.mini"]
        let launcher = app.buttons["tv.nowPlaying"], card = app.buttons["library.0"]
        // tvOS may start on the card. Begin in the top bar, where a corner is free.
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        remote.press(.up)
        XCTAssertTrue(mini.waitForExistence(timeout: 5))
        let corner = mini.frame
        XCTAssertTrue(card.frame.intersects(corner))
        remote.press(.down)
        XCTAssertTrue(holdsFocus(card, status: status, within: 5), "Got \(String(describing: status.value))")
        XCTAssertTrue(mini.waitForNonExistence(timeout: 5))
        XCTAssertTrue(launcher.exists)
        remote.press(.up)
        XCTAssertTrue(mini.waitForExistence(timeout: 5))
        XCTAssertEqual(mini.frame, corner)
    }

    /// Close must give focus back to the tab in use, not only to Home.
    @MainActor
    func testClosingTheCornerOnAnotherTabReturnsToThatTab() {
        continueAfterFailure = false
        let app = XCUIApplication()
        let remote = XCUIRemote.shared
        app.launchArguments = ["production-root"]
        app.launch()
        let status = app.staticTexts["test.focusPoint"]
        let account = app.buttons["nav.account"], cast = app.buttons["nav.cast"]
        let launcher = app.buttons["tv.nowPlaying"]
        let transport = app.buttons["tv.transport.toggle"]
        func expectFocus(_ button: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
            XCTAssertTrue(button.waitForExistence(timeout: 5), file: file, line: line)
            XCTAssertTrue(holdsFocus(button, status: status, within: 5),
                          "\(button.identifier): got \(String(describing: status.value))", file: file, line: line)
        }

        XCTAssertTrue(transport.waitForExistence(timeout: 10))
        remote.press(.playPause)
        XCTAssertTrue(transport.wait(for: \.label, toEqual: "Play", timeout: 3))
        remote.press(.menu)
        XCTAssertTrue(transport.waitForNonExistence(timeout: 5))
        remote.press(.menu)
        expectFocus(launcher)
        remote.press(.right)
        expectFocus(cast)
        remote.press(.right)
        expectFocus(account)
        remote.press(.select)
        XCTAssertTrue(account.wait(for: \.isSelected, toEqual: true, timeout: 3))
        expectFocus(account)
        remote.press(.left)
        expectFocus(cast)
        remote.press(.left)
        expectFocus(launcher)
        remote.press(.select)
        for name in ["expand", "toggle", "close"] {
            if name != "expand" { remote.press(.right) }
            expectFocus(app.buttons["tv.mini.\(name)"])
        }
        remote.press(.select)
        XCTAssertTrue(launcher.waitForNonExistence(timeout: 5))
        XCTAssertFalse(app.descendants(matching: .any)["tv.mini"].exists)
        XCTAssertTrue(account.isSelected)
        expectFocus(account)
        // The next arrow still works.
        remote.press(.left)
        expectFocus(cast)
        XCTAssertEqual(app.state, .runningForeground)
    }

    /// The controls hide by themselves, then the host pauses the way a phone command does.
    @MainActor
    func testAPhonePauseShowsTheHiddenControls() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["production-root", "phone-pause"]
        app.launch()
        let transport = app.buttons["tv.transport.toggle"]
        XCTAssertTrue(transport.waitForExistence(timeout: 10))
        XCTAssertEqual(transport.label, "Pause")
        XCTAssertTrue(transport.waitForNonExistence(timeout: 10))
        XCTAssertTrue(transport.waitForExistence(timeout: 15))
        XCTAssertEqual(transport.label, "Play")
    }


    @MainActor
    func testNowPlayingRemoteJourney() {
        continueAfterFailure = false
        let app = XCUIApplication()
        let remote = XCUIRemote.shared
        app.launch()

        var home: XCUIElement { app.buttons["nav.home"] }
        var launcher: XCUIElement { app.buttons["tv.nowPlaying"] }
        var expand: XCUIElement { app.buttons["tv.mini.expand"] }
        let toggle = app.buttons["tv.mini.toggle"]
        let close = app.buttons["tv.mini.close"]
        let controls = [expand, toggle, close]
        let transport = app.buttons["tv.transport.toggle"]
        let minimize = app.buttons["tv.transport.minimize"]

        func expectFocus(_ button: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
            XCTAssertTrue(button.waitForExistence(timeout: 5), file: file, line: line)
            XCTAssertTrue(button.wait(for: \.hasFocus, toEqual: true, timeout: 3),
                          "Expected focus on \(button.identifier)", file: file, line: line)
        }

        func expectTabFocus(_ tab: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
            let status = app.staticTexts["browser.featured"]
            XCTAssertTrue(holdsFocus(tab, status: status, within: 5),
                          "\(tab.identifier): expected focus in \(tab.frame), got \(String(describing: status.value))", file: file, line: line)
        }

        // A focus animation can outlive a simulated remote press. Await each hop, never repeat an input.
        func moveAlongTopBar(to button: XCUIElement) {
            let tabs = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'nav.'"))
            let row = (tabs.allElementsBoundByIndex + [launcher]).sorted { $0.frame.minX < $1.frame.minX }
            guard let start = row.firstIndex(where: \.hasFocus),
                  let end = row.firstIndex(where: { $0.identifier == button.identifier }) else {
                XCTFail("Expected the top bar to own focus")
                return
            }
            let step = start < end ? 1 : -1
            for index in stride(from: start, to: end, by: step) {
                remote.press(step > 0 ? .right : .left)
                expectFocus(row[index + step])
            }
            XCTAssertTrue(button.hasFocus)
        }

        func expectBrowsing() {
            XCTAssertTrue(launcher.waitForExistence(timeout: 5))
            for button in controls { XCTAssertFalse(button.exists) }
            XCTAssertFalse(transport.exists)
            XCTAssertFalse(minimize.exists)
        }

        expectBrowsing()
        XCTAssertEqual(launcher.label, "Now playing")
        // Even if tvOS restores focus on the launcher, prove the route from Home.
        moveAlongTopBar(to: home)
        expectTabFocus(home)
        moveAlongTopBar(to: launcher)
        expectTabFocus(launcher)
        let screen = app.frame
        let launcherFrame = launcher.frame
        XCTAssertFalse(launcherFrame.isEmpty)
        XCTAssertTrue(screen.contains(launcherFrame))
        XCTAssertLessThan(launcherFrame.maxY, screen.midY)

        func attachScreen(_ name: String) {
            let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            attachment.name = name
            attachment.lifetime = .keepAlways
            add(attachment)
        }

        let mini = app.descendants(matching: .any)["tv.mini"]
        let card = app.buttons["library.2"]
        XCTAssertTrue(mini.waitForExistence(timeout: 5))
        XCTAssertTrue(card.waitForExistence(timeout: 5))
        let original = mini.frame
        XCTAssertTrue(screen.contains(original))
        XCTAssertGreaterThan(original.midX, screen.midX)
        XCTAssertGreaterThan(original.midY, screen.midY)
        XCTAssertTrue(original.intersects(card.frame))
        remote.press(.down)
        expectFocus(card)
        let moved = NSPredicate { _, _ in
            let frame = mini.frame
            return !frame.isEmpty && screen.contains(frame) && !frame.intersects(original)
                && card.hasFocus && !frame.intersects(card.frame)
        }
        wait(for: [XCTNSPredicateExpectation(predicate: moved, object: nil)], timeout: 5)
        XCTAssertTrue(original.intersects(card.frame))
        let heading = app.staticTexts["browser.libraryHeading"]
        XCTAssertTrue(heading.exists)
        XCTAssertFalse(mini.frame.intersects(heading.frame))
        XCTAssertFalse(mini.frame.intersects(launcherFrame))
        attachScreen("tv-mini-avoids-focused-library-card")
        XCTAssertTrue(card.hasFocus)
        // Up lands on the current tab, whatever card it leaves.
        remote.press(.up)
        expectTabFocus(home)
        XCTAssertTrue(mini.frame.intersects(original), "Mini did not return after leaving the row")
        moveAlongTopBar(to: launcher)
        expectTabFocus(launcher)

        // Use screen-relative AX frames, including the current focus enlargement.
        func checkControls() {
            let frames = controls.map(\.frame)
            for (index, frame) in frames.enumerated() {
                XCTAssertFalse(frame.isEmpty)
                XCTAssertTrue(screen.contains(frame), "Clipped \(controls[index].identifier): \(frame)")
                XCTAssertFalse(frame.intersects(launcherFrame))
                for other in frames.prefix(index) { XCTAssertFalse(frame.intersects(other)) }
            }
        }

        remote.press(.select)
        expectFocus(expand)
        attachScreen("tv-top-bar-now-playing-long-title-expand-focused")
        checkControls()
        XCTAssertEqual(toggle.label, "Play")
        remote.press(.up)
        expectFocus(expand)
        remote.press(.down)
        expectFocus(expand)

        remote.press(.menu)
        XCTAssertEqual(app.state, .runningForeground)
        expectBrowsing()
        expectFocus(launcher)
        attachScreen("tv-after-menu-now-playing")
        // A physical playback key must work without entering the corner or losing browse focus.
        remote.press(.playPause)
        expectFocus(launcher)
        expectBrowsing()
        remote.press(.select)
        expectFocus(expand)
        XCTAssertEqual(toggle.label, "Pause")
        remote.press(.right)
        expectFocus(toggle)
        remote.press(.select)
        XCTAssertTrue(toggle.wait(for: \.label, toEqual: "Play", timeout: 3))
        remote.press(.left)
        expectFocus(expand)
        remote.press(.select)
        expectFocus(transport)
        attachScreen("tv-fullscreen-transport")
        XCTAssertFalse(launcher.exists)
        for button in controls { XCTAssertFalse(button.exists) }
        let elapsed = app.staticTexts["tv.elapsed"]
        XCTAssertTrue(elapsed.exists)
        let start = elapsed.label
        let info = app.buttons["tv.transport.info"]
        let stop = app.buttons["tv.transport.stop"]
        let more = app.buttons["tv.transport.more"]
        for name in ["audio", "subtitles", "chapters", "sources", "next", "more"] {
            XCTAssertFalse(stop.exists)
            remote.press(.right)
            expectFocus(app.buttons["tv.transport.\(name)"])
            XCTAssertTrue(screen.contains(app.buttons["tv.transport.\(name)"].frame))
        }
        remote.press(.select)
        for button in [app.buttons["tv.transport.backward"], app.buttons["tv.transport.forward"], minimize, info, stop,
                       app.buttons["tv.transport.less"]] {
            if button.identifier != "tv.transport.backward" { remote.press(.right) }
            expectFocus(button)
            XCTAssertTrue(screen.contains(button.frame))
            if button.identifier == "tv.transport.backward" {
                remote.press(.select)
                XCTAssertTrue(elapsed.wait(for: \.label, toEqual: "15:25 / 1:00:00", timeout: 3))
            } else if button.identifier == "tv.transport.forward" {
                remote.press(.select)
                XCTAssertTrue(elapsed.wait(for: \.label, toEqual: start, timeout: 3))
            }
        }
        attachScreen("tv-fullscreen-more")
        remote.press(.select)
        expectFocus(more)
        remote.press(.select)
        expectFocus(app.buttons["tv.transport.backward"])
        remote.press(.right)
        remote.press(.right)
        expectFocus(minimize)
        remote.press(.select)
        expectBrowsing()
        expectFocus(launcher)
        remote.press(.select)
        expectFocus(expand)

        // Menu hides the transport first; a second press minimizes the same paused session.
        remote.press(.select)
        expectFocus(transport)
        remote.press(.menu)
        XCTAssertTrue(transport.waitForNonExistence(timeout: 5))
        XCTAssertFalse(launcher.exists)
        for button in controls { XCTAssertFalse(button.exists) }
        XCTAssertEqual(app.state, .runningForeground)
        remote.press(.menu)
        expectBrowsing()
        expectFocus(launcher)
        remote.press(.select)
        expectFocus(expand)

        remote.press(.right)
        expectFocus(toggle)
        XCTAssertEqual(toggle.label, "Play")
        checkControls()
        remote.press(.select)
        XCTAssertTrue(toggle.wait(for: \.label, toEqual: "Pause", timeout: 3))
        expectFocus(toggle)
        checkControls()
        remote.press(.right)
        expectFocus(close)
        checkControls()
        attachScreen("tv-ready-to-close")
        remote.press(.select)
        XCTAssertTrue(launcher.waitForNonExistence(timeout: 5))
        for button in controls { XCTAssertFalse(button.exists) }
        XCTAssertFalse(transport.exists)
        XCTAssertFalse(minimize.exists)
        expectTabFocus(home)
        attachScreen("tv-browser-after-close")
        let watch = app.buttons["nav.watch"]
        XCTAssertTrue(home.isSelected)
        XCTAssertFalse(watch.isSelected)
        remote.press(.right)
        expectTabFocus(watch)
        remote.press(.select)
        XCTAssertTrue(watch.wait(for: \.isSelected, toEqual: true, timeout: 3))
        XCTAssertFalse(home.isSelected)
        attachScreen("tv-watch-after-close")
        remote.press(.left)
        expectTabFocus(home)
        remote.press(.select)
        XCTAssertTrue(home.wait(for: \.isSelected, toEqual: true, timeout: 3))
        XCTAssertFalse(watch.isSelected)
    }
}
