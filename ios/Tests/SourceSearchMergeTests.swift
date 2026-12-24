import Foundation
import XCTest
#if canImport(PearTube)
@testable import PearTube
#endif

/// Each source's answer joins the list as it lands; a slow source (Soulseek) holds back only its own rows, and merging
/// every source leaves each one's rows once.
final class SourceSearchMergeTests: XCTestCase {
    private let youtube = SourceSearchResponse(
        query: "weeds",
        sources: ["youtube"],
        grouped: ["youtube": [
            SourceCandidate(source: "youtube", title: "Weeds"),
            SourceCandidate(source: "youtube", title: "Weeds S01E01"),
        ]]
    )

    func testFastSourceShowsBeforeTheSlowOneAndTheEndHoldsEachRowOnce() {
        let start = SourceSearchResponse(query: "weeds", sources: ["soulseek", "youtube"])
        let early = start.merging(youtube, from: .youtube, error: nil)
        XCTAssertEqual(early.results(for: .youtube).map(\.title), ["Weeds", "Weeds S01E01"])
        XCTAssertTrue(early.results(for: .soulseek).isEmpty)

        let soulseek = SourceSearchResponse(
            query: "weeds",
            sources: ["soulseek"],
            grouped: ["soulseek": [SourceCandidate(source: "soulseek", title: "Weeds OST")]]
        )
        let end = early.merging(soulseek, from: .soulseek, error: nil).merging(youtube, from: .youtube, error: nil)
        XCTAssertEqual(end.results(for: .youtube).count, 2, "a source merged again replaces its rows")
        XCTAssertEqual(end.results(for: .soulseek).map(\.title), ["Weeds OST"])
        XCTAssertEqual(end.totalResults, 3)
    }

    func testSourcePastItsDeadlineKeepsItsErrorAndTheOtherRows() {
        let start = SourceSearchResponse(query: "weeds", sources: ["soulseek", "youtube"])
        let timedOut = SourceSearchResponse(query: "weeds", sources: ["soulseek"], errors: ["soulseek": "No answer in 30 s"])
        let end = start.merging(youtube, from: .youtube, error: nil).merging(timedOut, from: .soulseek, error: nil)
        XCTAssertEqual(end.errors["soulseek"], "No answer in 30 s")
        XCTAssertEqual(end.results(for: .youtube).count, 2)

        let failed = start.merging(nil, from: .soulseek, error: "The request timed out.")
        XCTAssertEqual(failed.errors["soulseek"], "The request timed out.")
    }
}
