import XCTest
@testable import PearTubeTV

final class TvPosterRowTests: XCTestCase {
    private let row = TvPosterRowGeometry(count: 20)

    func testOnlyTheOpenCardWidensAndTheHeightStays() {
        XCTAssertEqual(row.width(of: 2, open: 2), 400)
        XCTAssertEqual(row.width(of: 3, open: 2), 150)
        XCTAssertEqual(row.width(of: 2, open: nil), 150)
        XCTAssertEqual(row.openWidth / row.size.height, 16.0 / 9.0, accuracy: 0.01)
    }

    func testCardsBeforeTheOpenOneStayAndCardsAfterItSlide() {
        for index in 0...4 {
            XCTAssertEqual(row.x(of: index, open: 4), row.x(of: index, open: nil))
        }
        for index in 5..<20 {
            XCTAssertEqual(row.x(of: index, open: 4) - row.x(of: index, open: nil), 250)
        }
    }

    func testNeighboursNeverOverlapWhicheverCardIsOpen() {
        for open in [nil, 0, 7, 19] as [Int?] {
            for index in 1..<20 {
                let previousEnd = row.x(of: index - 1, open: open) + row.width(of: index - 1, open: open)
                XCTAssertEqual(row.x(of: index, open: open) - previousEnd, row.gap)
            }
        }
    }

    func testAFocusedCardAlreadyOnScreenDoesNotScrollTheRow() {
        XCTAssertEqual(row.scroll(from: 0, focus: 3, open: 3), 0)
        XCTAssertEqual(row.scroll(from: 186, focus: 3, open: 3), 186)
    }

    func testFocusAlwaysLandsBetweenTheGuttersWithTheNextCardPeeking() {
        var scroll: CGFloat = 0
        for index in Array(0..<20) + Array((0..<20).reversed()) {
            scroll = row.scroll(from: scroll, focus: index, open: index)
            let leading = row.x(of: index, open: index) - scroll
            let trailing = leading + row.width(of: index, open: index)
            XCTAssertGreaterThanOrEqual(leading, row.gutter)
            XCTAssertLessThanOrEqual(trailing, row.viewport - row.gutter)
            if index < 19 { XCTAssertLessThan(row.x(of: index + 1, open: index) - scroll, row.viewport) }
            if index > 0 { XCTAssertGreaterThan(row.x(of: index - 1, open: index) + row.posterWidth - scroll, 0) }
        }
        XCTAssertEqual(scroll, 0)
    }

    func testScrollStopsAtTheEndsAndAShortRowNeverMoves() {
        let end = row.scroll(from: 99_999, focus: nil, open: nil)
        XCTAssertEqual(row.x(of: 19, open: nil) + row.posterWidth - end, row.viewport - row.gutter)
        XCTAssertEqual(row.scroll(from: -50, focus: nil, open: nil), 0)
        XCTAssertEqual(TvPosterRowGeometry(count: 3).scroll(from: 400, focus: 2, open: 2), 0)
        XCTAssertEqual(TvPosterRowGeometry(count: 0).scroll(from: 400, focus: nil, open: nil), 0)
    }

    func testAFullGridRowFitsWithoutScrollingWhicheverCardIsOpen() {
        for size in [TvPosterSize.home, .browse, .large] {
            let grid = TvPosterRowGeometry(count: size.columns, size: size)
            for index in 0..<size.columns {
                XCTAssertEqual(grid.scroll(from: 0, focus: index, open: index), 0, "height \(size.height)")
            }
        }
    }

    @MainActor
    func testFocusReturnsToTheCardOrToTheOneThatTookItsPlace() {
        XCTAssertEqual(TvRowMemory.landing(ids: ["a", "b", "c"], left: nil), "a")
        XCTAssertEqual(TvRowMemory.landing(ids: ["c", "a", "b"], left: ("b", 1)), "b")
        XCTAssertEqual(TvRowMemory.landing(ids: ["a", "c"], left: ("b", 1)), "c")
        XCTAssertEqual(TvRowMemory.landing(ids: ["a", "b"], left: ("c", 2)), "b")
        XCTAssertNil(TvRowMemory.landing(ids: [], left: ("a", 0)))
    }

    func testMountedCardsCoverTheScreenAndTheNextMove() {
        XCTAssertEqual(row.mounted(scroll: 0).lowerBound, 0)
        for focus in 0..<20 {
            let scroll = row.scroll(from: 0, focus: focus, open: focus)
            let mounted = row.mounted(scroll: scroll)
            for index in 0..<20 {
                let leading = row.x(of: index, open: focus) - scroll
                if leading < row.viewport && leading + row.width(of: index, open: focus) > 0 {
                    XCTAssertTrue(mounted.contains(index), "card \(index) is on screen but not built")
                }
            }
        }
        XCTAssertTrue(TvPosterRowGeometry(count: 0).mounted(scroll: 0).isEmpty)
    }

    func testMotionIsCriticallyDamped() {
        XCTAssertEqual(TvPosterMotion.spring.dampingRatio, 1, accuracy: 0.001)
        XCTAssertEqual(TvPosterMotion.spring.stiffness, 400, accuracy: 0.001)
    }
}
