import XCTest
#if canImport(PearTube)
@testable import PearTube
#endif

/// The Keychain holds one vault key, and a new one replaces it. The key of a vault must never go.
@MainActor
final class VaultEnrollmentTests: XCTestCase {
    private struct EngineError: Error {}

    /// A device whose Keychain, engine and folder are plain values.
    private final class Device {
        var key: String? = "old"
        var configured: Bool? = false
        var fileExists = false
        /// What the engine does with a setup, before its answer.
        var setup: (Device) throws -> Void = { $0.configured = true }

        @MainActor
        func enroll() async throws {
            try await VaultEnrollment.run(
                configured: { self.configured },
                vaultFileExists: { self.fileExists },
                saveKey: { self.key = "new" },
                setup: { try self.setup(self) },
                deleteKey: { self.key = nil }
            )
        }
    }

    private func assertFails(_ device: Device, keeps key: String?, _ why: String) async {
        do {
            try await device.enroll()
            XCTFail("\(why): no error")
        } catch {
            XCTAssertEqual(device.key, key, why)
            XCTAssertFalse(error.localizedDescription.isEmpty, why)
        }
    }

    func testAFirstVaultGetsTheNewKey() async throws {
        // A Keychain item outlives a deleted app. The vault it opened is gone, so it does not block a new one.
        let device = Device()
        try await device.enroll()
        XCTAssertEqual(device.key, "new")
    }

    func testAnySignOfAVaultKeepsItsKeyAndStartsNoSetup() async {
        let signs: [(String, Bool?, Bool)] = [
            ("configured", true, true),
            ("no answer from the engine", nil, false),
            ("a file that the engine cannot read", false, true)
        ]
        for (why, configured, fileExists) in signs {
            let device = Device()
            device.configured = configured
            device.fileExists = fileExists
            var started = false
            device.setup = { _ in started = true }
            await assertFails(device, keeps: "old", why)
            XCTAssertFalse(started, why)
        }
    }

    /// Builds before #769 kept each engine store in `trackers/<folder>`. Its vault needs the same one key.
    func testAVaultInAnyFolderOfTheAppCounts() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let store = root.appendingPathComponent("trackers/old", isDirectory: true)
        let trackers = store.deletingLastPathComponent()
        defer {
            for folder in [trackers, store] {
                try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path)
            }
            try? fm.removeItem(at: root)
        }
        let found = { VaultEnrollment.mayHoldVault(in: root) }
        try fm.createDirectory(at: root.appendingPathComponent("node"), withIntermediateDirectories: true)
        XCTAssertFalse(found(), "a new app")
        try fm.createDirectory(at: store, withIntermediateDirectories: true)
        try Data().write(to: trackers.appendingPathComponent(".DS_Store"))
        XCTAssertFalse(found(), "an old store without a vault, and a stray file")
        for folder in [trackers, store] {
            try fm.setAttributes([.posixPermissions: 0o000], ofItemAtPath: folder.path)
            XCTAssertTrue(found(), "cannot read \(folder.lastPathComponent)")
            try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path)
        }
        let old = store.appendingPathComponent("vault.enc")
        try Data().write(to: old)
        XCTAssertTrue(found(), "a vault in an old store")
        try fm.removeItem(at: old)
        try Data().write(to: root.appendingPathComponent("node/vault.enc"))
        XCTAssertTrue(found(), "the vault of the app")
    }

    func testATestStorageHasItsOwnKeychainItem() {
        let app = VaultKeychain.service(storage: nil)
        XCTAssertEqual(app, "com.peartube.vault.vmk.v1", "the key of installed apps")
        let names = Set([app, VaultKeychain.service(storage: "a"), VaultKeychain.service(storage: "b")])
        XCTAssertEqual(names.count, 3)
    }

    func testAFailedSetupKeepsTheNewKeyUnlessNoVaultWasSaved() async {
        let outcomes: [(String, Bool?, Bool, String?)] = [
            ("nothing saved", false, false, nil),
            ("saved, then an error", true, true, "new"),
            ("no answer afterwards", nil, false, "new"),
            ("saved, not opened", false, true, "new")
        ]
        for (why, configured, fileExists, key) in outcomes {
            let device = Device()
            device.setup = {
                $0.configured = configured
                $0.fileExists = fileExists
                throw EngineError()
            }
            await assertFails(device, keeps: key, why)
        }
    }
}
