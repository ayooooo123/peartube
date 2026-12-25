import XCTest
#if canImport(PearTube)
@testable import PearTube
#endif

/// Engine stores stay out of the device backup, also those that builds before #769 left in `trackers`.
final class StoreBackupTests: XCTestCase {
    private let suffix = "backup-\(UUID().uuidString)"
    private var root: URL!
    private var trackers: URL { root.appendingPathComponent("trackers", isDirectory: true) }

    override func setUpWithError() throws {
        root = try FileManager.default
            .url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("PearTube-e2e-\(suffix)", isDirectory: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
    }

    func testAnOldStoreIsExcluded() throws {
        try makeStore("default")

        _ = try AppStorage(suffix: suffix)

        XCTAssertTrue(try isExcluded("trackers"))
        XCTAssertTrue(try isExcluded("trackers/default"))
        XCTAssertTrue(try isExcluded("node"))
    }

    func testEveryOldStoreIsExcluded() throws {
        try makeStore("linked")
        try makeStore(String(repeating: "a", count: 64))

        _ = try AppStorage(suffix: suffix)

        XCTAssertTrue(try isExcluded("trackers/linked"))
        XCTAssertTrue(try isExcluded("trackers/" + String(repeating: "a", count: 64)))
    }

    func testAStoreThatAppearsBetweenTwoStartsIsExcluded() throws {
        try makeStore("default")
        _ = try AppStorage(suffix: suffix)
        try makeStore("linked")

        _ = try AppStorage(suffix: suffix)

        XCTAssertTrue(try isExcluded("trackers/linked"))
    }

    /// Released builds marked `trackers` only. The worklet renames an old store to `node` after `AppStorage` is made.
    func testAnOldStoreStaysExcludedWhenItMovesToNode() throws {
        try makeStore("default")
        var values = URLResourceValues(); values.isExcludedFromBackup = true
        var folder = trackers
        try folder.setResourceValues(values)
        let storage = try AppStorage(suffix: suffix)

        try FileManager.default.removeItem(at: storage.node)
        try FileManager.default.moveItem(at: trackers.appendingPathComponent("default"), to: storage.node)

        XCTAssertTrue(try isExcluded("node"))
    }

    func testNoTrackersFolderIsMade() throws {
        _ = try AppStorage(suffix: suffix)

        XCTAssertFalse(FileManager.default.fileExists(atPath: trackers.path))
        XCTAssertTrue(try isExcluded("node"))
    }

    func testPrivateFilesStayInTheBackup() throws {
        try makeStore("default")

        _ = try AppStorage(suffix: suffix)

        XCTAssertFalse(try isExcluded("private"))
        XCTAssertFalse(try isExcluded(""))
    }

    func testAnOldStoreThatCannotBeMarkedDoesNotStopTheStart() throws {
        try makeStore("default")
        try makeStore("linked")
        let fm = FileManager.default
        let stuck = trackers.appendingPathComponent("default").path
        try fm.setAttributes([.immutable: true], ofItemAtPath: stuck)
        defer { try? fm.setAttributes([.immutable: false], ofItemAtPath: stuck) }

        XCTAssertNoThrow(try AppStorage(suffix: suffix))

        XCTAssertFalse(try isExcluded("trackers/default"), "The folder must refuse the mark for this test to mean anything")
        XCTAssertTrue(try isExcluded("trackers/linked"))
    }

    private func makeStore(_ name: String) throws {
        let store = trackers.appendingPathComponent(name, isDirectory: true)
        try FileManager.default.createDirectory(at: store.appendingPathComponent("corestore"), withIntermediateDirectories: true)
        try Data("{}".utf8).write(to: store.appendingPathComponent("identity.json"))
    }

    /// The mark of the folder itself, read again from the disk.
    private func isExcluded(_ path: String) throws -> Bool {
        let url = URL(fileURLWithPath: root.appendingPathComponent(path).path)
        return try XCTUnwrap(url.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup)
    }
}
