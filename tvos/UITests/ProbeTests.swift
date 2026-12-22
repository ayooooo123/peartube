import UIKit
import XCTest

final class ProbeTests: XCTestCase {
    @MainActor
    func testRightMovesBetweenPlayerControls() {
        continueAfterFailure = true
        let app = XCUIApplication()
        let remote = XCUIRemote.shared
        func rest(_ seconds: TimeInterval) { RunLoop.current.run(until: Date().addingTimeInterval(seconds)) }
        let status = app.staticTexts["test.focusPoint"]
        let play = app.buttons["Play"], info = app.buttons["Info"], close = app.buttons["Close"]
        func value() -> String { (status.value as? String) ?? "-" }
        func shot(_ name: String) {
            let a = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            a.name = name; a.lifetime = .keepAlways; add(a)
        }
        // The buttons whose frame holds the item that tvOS has focused.
        func look() -> String {
            let parts = value().components(separatedBy: " closes=")
            let p = NSCoder.cgPoint(for: parts[0])
            let held = app.buttons.allElementsBoundByIndex.filter { $0.frame.contains(p) }.map(\.label)
            return "\(parts[0]) on=\(held) closes=\(parts.last ?? "?")"
        }
        func press(_ button: XCUIRemote.Button, _ note: String) {
            remote.press(button); rest(1.2); print("DIAG \(note): \(look())")
        }
        func paused() {
            app.launch(); rest(3)
            for _ in 1...3 where !play.exists { remote.press(.playPause); rest(2) }
            XCTAssertTrue(play.exists)
            print("DIAG paused: \(look()) buttons=\(app.buttons.allElementsBoundByIndex.map(\.label))")
        }

        // Info sheet.
        paused()
        for _ in 0..<7 {
            if look().contains("\"Info\"") { break }
            remote.press(.right); rest(1)
        }
        print("DIAG at info: \(look())")
        press(.select, "info select")
        print("DIAG info sheet open=\(close.exists)")
        shot("info-open")
        press(.right, "info right")
        press(.left, "info left")
        press(.up, "info up")
        press(.right, "info right again")
        press(.select, "info select inside")
        print("DIAG info sheet open=\(close.exists)")
        shot("info-after")
        press(.right, "right after info closed")
        for _ in 0..<7 {
            if look().contains("\"Info\"") { break }
            remote.press(.right); rest(1)
        }
        press(.select, "info again")
        press(.menu, "info menu")
        print("DIAG info sheet open=\(close.exists)")
        press(.right, "right after info menu")

        // Chapter rail from the seek bar, with the controls visible.
        paused()
        press(.down, "hud down to seek bar")
        press(.down, "seek bar down to rail")
        shot("rail-open")
        press(.up, "rail up")
        press(.right, "rail right")
        press(.up, "rail up again")
        press(.down, "rail down")
        press(.right, "rail right after down")
        press(.select, "rail select")
        shot("rail-after")
        press(.right, "right after rail closed")
        press(.down, "down after rail closed")
        press(.down, "rail again")
        press(.menu, "rail menu")
        press(.right, "right after rail menu")

        // Chapter rail while the controls are hidden, which main can reach too.
        paused()
        remote.press(.menu); rest(1.5)
        press(.down, "hidden down to rail")
        press(.up, "hidden rail up")
        press(.right, "hidden rail right")
        press(.down, "hidden rail down")
        press(.menu, "hidden rail menu")
    }
}
