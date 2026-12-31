import XCTest
@testable import PearTubeTV

final class TvDetailLogicTests: XCTestCase {
    // MARK: Optional facts

    private func parse(_ json: String) throws -> TvCatalogDetail? {
        let row = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
        return TvMediaClient.parseCatalogDetail(row, fallbackImdb: "tt1", fallbackType: "movie", relayUrl: nil)
    }

    func testMissingNullAndPlaceholderFactsAreEmpty() throws {
        let missing = try XCTUnwrap(try parse(#"{"id":"tt1000001","title":"A Film","episodes":[{"season":1,"episode":1}]}"#))
        let unusable = try XCTUnwrap(try parse(#"""
        {"id":"tt1000001","title":"A Film","writer":null,"awards":"N/A","country":"  ","status":null,
         "releaseInfo":null,"trailers":null,"director":null,"cast":["N/A",""],
         "episodes":[{"season":1,"episode":1,"rating":"0"}]}
        """#))
        for detail in [missing, unusable] {
            XCTAssertEqual(detail.writer, [])
            XCTAssertEqual(detail.awards, "")
            XCTAssertEqual(detail.country, "")
            XCTAssertEqual(detail.status, "")
            XCTAssertEqual(detail.releaseInfo, "")
            XCTAssertEqual(detail.trailers, [])
            XCTAssertEqual(detail.director, [])
            XCTAssertEqual(detail.cast, [])
            XCTAssertEqual(detail.episodes.first?.rating, "")
            XCTAssertEqual(TvDetailLogic.facts(detail: detail, isSeries: false, fallbackYear: nil), [])
        }
    }

    func testFactsFromTheRelayAndFromCinemetaReadTheSame() throws {
        let relay = try XCTUnwrap(try parse(#"""
        {"id":"tt0903747","title":"A Show","type":"series","year":2008,"writer":["V. G."],"awards":"Won 16 awards",
         "country":"United States","status":"Ended","releaseInfo":"2008-2013","trailers":["abc"],"genres":["Crime","Drama"],
         "episodes":[{"season":4,"episode":1,"rating":"8"}]}
        """#))
        let cinemeta = try XCTUnwrap(try parse(#"""
        {"id":"tt0903747","name":"A Show","type":"series","writer":"V. G.","awards":"Won 16 awards",
         "country":"United States","status":"Ended","releaseInfo":"2008–2013","trailers":[{"source":"abc","type":"Trailer"}],
         "genres":["Crime","Drama"],"videos":[{"season":4,"number":1,"rating":8.0}]}
        """#))
        for detail in [relay, cinemeta] {
            XCTAssertEqual(detail.writer, ["V. G."])
            XCTAssertEqual(detail.trailers, ["abc"])
            XCTAssertEqual(detail.episodes.first?.rating, "8.0")
            XCTAssertEqual(
                TvDetailLogic.facts(detail: detail, isSeries: true, fallbackYear: nil),
                ["2008–2013", "Ended", "Crime, Drama"]
            )
        }
    }

    // MARK: Requests

    @MainActor
    func testARequestThatNeverAnswersReportsNoAnswerOnceAndItsLateAnswerIsIgnored() async throws {
        let request = TvLatestRequest()
        let gate = AsyncStream<Void>.makeStream()
        var reports: [String?] = []
        let timedOut = expectation(description: "deadline")
        request.start(deadline: .milliseconds(40)) {
            // Ignores cancellation, like a server that answers after the viewer gave up.
            await Task.detached { for await _ in gate.stream { break } }.value
            return "late"
        } finish: { (value: String?) in
            reports.append(value)
            timedOut.fulfill()
        }
        await fulfillment(of: [timedOut], timeout: 5)
        XCTAssertEqual(reports, [nil])

        gate.continuation.yield()
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(reports, [nil])
    }

    @MainActor
    func testAnOlderAnswerNeverReplacesTheNewerRequest() async throws {
        let request = TvLatestRequest()
        let gate = AsyncStream<Void>.makeStream()
        var reports: [String?] = []
        request.start(deadline: .seconds(5)) {
            await Task.detached { for await _ in gate.stream { break } }.value
            return "old"
        } finish: { (value: String?) in reports.append(value) }

        let answered = expectation(description: "new answer")
        request.start(deadline: .seconds(5)) { "new" } finish: { (value: String?) in
            reports.append(value)
            answered.fulfill()
        }
        await fulfillment(of: [answered], timeout: 5)
        gate.continuation.yield()
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(reports, ["new"])
    }

    @MainActor
    func testACancelledRequestReportsNothing() async throws {
        let request = TvLatestRequest()
        var reports = 0
        request.start(deadline: .milliseconds(20)) { () async -> String? in
            try? await Task.sleep(for: .seconds(5))
            return nil
        } finish: { _ in reports += 1 }
        request.cancel()
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(reports, 0)
    }

    @MainActor
    func testTheDeadlineIsFifteenSeconds() {
        XCTAssertEqual(TvLatestRequest.answerDeadline, .seconds(15))
    }

    // MARK: Main action and episode marks

    private let episodes = [(1, 1), (1, 2), (2, 1), (0, 1)].map { season, episode in
        TvCatalogEpisode(
            id: "\(season):\(episode)", season: season, episode: episode, title: "", overview: "",
            thumbnail: "", released: season == 2 ? "2011-08-01T01:00:00.000Z" : ""
        )
    }

    private func watched(_ season: Int, _ episode: Int, at positionMs: Int64) -> TvRecentWatchItem {
        TvRecentWatchItem(
            id: "cat:tt1000001", title: "A Show", imdbId: "tt1000001", mediaType: "series",
            season: season, episode: episode, positionMs: positionMs, durationMs: 3_000_000
        )
    }

    func testPlayStartsInProgressThenNextThenFirst() {
        func start(_ latest: TvRecentWatchItem?, asked: (Int?, Int?) = (nil, nil)) -> String? {
            TvDetailLogic.startEpisode(in: episodes, asked: asked, latest: latest)?.id
        }
        XCTAssertEqual(start(nil), "1:1")
        XCTAssertEqual(start(watched(1, 2, at: 900_000)), "1:2")
        XCTAssertEqual(start(watched(1, 2, at: 2_990_000)), "2:1", "a finished episode leads to the next season")
        XCTAssertEqual(start(watched(2, 1, at: 2_990_000)), "2:1", "nothing follows the last episode, and never a special")
        XCTAssertEqual(start(watched(1, 2, at: 900_000), asked: (1, 1)), "1:1")
    }

    func testEpisodeMarksComeFromHistoryOnly() {
        func marks(_ latest: TvRecentWatchItem?) -> [TvEpisodeMark] {
            let next = TvDetailLogic.nextEpisode(after: latest, in: episodes)?.id
            return episodes.map {
                TvDetailLogic.mark(for: $0, history: latest.map { [$0] } ?? [], imdbId: "tt1000001", upNextId: next)
            }
        }
        XCTAssertEqual(marks(nil), [.none, .none, .none, .none])
        XCTAssertEqual(marks(watched(1, 1, at: 750_000)), [.resume(positionMs: 750_000, fraction: 0.25), .upNext, .none, .none])
        XCTAssertEqual(marks(watched(1, 2, at: 2_990_000)), [.none, .watched, .upNext, .none])
    }

    func testShuffleSkipsSpecialsAndEpisodesNotOutYet() throws {
        let format = ISO8601DateFormatter()
        let before = try XCTUnwrap(format.date(from: "2011-07-31T12:00:00Z"))
        let after = try XCTUnwrap(format.date(from: "2011-08-02T12:00:00Z"))
        XCTAssertEqual(TvDetailLogic.shuffleable(episodes, now: before).map(\.id), ["1:1", "1:2"])
        XCTAssertEqual(TvDetailLogic.shuffleable(episodes, now: after).map(\.id), ["1:1", "1:2", "2:1"])
    }

    func testReleaseDateIsTheSuppliedUTCDay() {
        XCTAssertEqual(TvDetailLogic.releaseDate("2011-08-01T01:00:00.000Z"), "Aug 1, 2011")
        XCTAssertEqual(TvDetailLogic.releaseDate(""), "")
    }

    // MARK: Sources

    func testSourceLanguageIgnoresWordsInTheTitle() {
        XCTAssertEqual(TvSourceLogic.language(inRelease: "The.Italian.Job.2003.1080p.BluRay"), "")
        XCTAssertEqual(TvSourceLogic.language(inRelease: "Some.Film.2019.iTALiAN.ENG.1080p.WEB-DL"), "Italian, English")
        XCTAssertEqual(TvSourceLogic.language(inRelease: "A Show S04E03 1080p MULTi"), "Several languages")
        XCTAssertEqual(TvSourceLogic.language(inRelease: "French Film"), "")
    }

    func testSourceQualityAndAvailability() {
        XCTAssertEqual(TvSourceLogic.quality(resolution: "1080p", quality: "WEB-DL"), "1080p · WEB-DL")
        XCTAssertEqual(TvSourceLogic.quality(resolution: "1080p", quality: "1080p BluRay"), "1080p BluRay")
        XCTAssertEqual(TvSourceLogic.quality(resolution: "", quality: ""), "")

        func availability(_ kind: String = "magnet", cached: Bool = false, rejected: Bool = false, relays: Int = 0, seeders: Int = 0) -> String {
            TvSourceLogic.availability(kind: kind, cached: cached, rejected: rejected, relays: relays, seeders: seeders)
        }
        XCTAssertEqual(availability(cached: true, rejected: true), "May not play")
        XCTAssertEqual(availability("direct"), "Ready to play")
        XCTAssertEqual(availability(relays: 1, seeders: 9), "On 1 relay")
        XCTAssertEqual(availability(seeders: 9), "Shared by 9 people")
        XCTAssertEqual(availability(), "")
    }
}
