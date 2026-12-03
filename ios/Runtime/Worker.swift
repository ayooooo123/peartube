import BareStowHost
import Foundation

extension IPC: @retroactive BareStowHost.Transport {}

struct WorkerError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

/// The P2P worker over bare-kit-swift (Runtime/BareKit) and BareStowHost. Writes go one at a time
/// from `writes`, so lines reach the worklet in the order they were sent.
@MainActor
final class Worker {
    var onEvent: (([String: Any]) -> Void)?
    private var worklet: Worklet?
    private var stow: BareStowHost.IPC?
    private let bonjour = BonjourHost()
    private var pending = Data()
    private var nextID = 0
    private var requests: [Int: CheckedContinuation<Any, Error>] = [:]
    private var writes: [Data] = []
    private var writing = false
    private var suspended = false
    private var closed = false

    init() throws {
        guard let bundle = Bundle.main.url(forResource: "worker", withExtension: "bundle") else {
            throw WorkerError(message: "The PearTube worklet is missing from this app.")
        }
        let source = try Data(contentsOf: bundle)
        let worklet: Worklet
        let rawIpc: IPC
        do {
            worklet = try Worklet()
            // The ipc exists before the worker runs, so nothing it writes at start is missed.
            rawIpc = try IPC(worklet: worklet)
            try worklet.start("/worker.bundle", source: source)
        } catch {
            throw WorkerError(message: "Cannot start the embedded P2P runtime: \(error)")
        }
        let stow = BareStowHost.IPC(rawIpc, kill: { worklet.terminate() }, timeout: 30)
        Task {
            let code = await worklet.wait()
            stow.exited(code: code)
        }
        self.worklet = worklet
        self.stow = stow
        bonjour.send = { [weak self] message in self?.send(message) }
        Task { [weak self] in
            do {
                try await stow.ready()
                for try await data in stow { self?.receive(data) }
                guard let self, !self.closed else { return }
                self.fail("The embedded P2P worker closed its connection.")
            } catch {
                guard let self, !self.closed else { return }
                self.fail(error.localizedDescription)
            }
        }
    }

    func request(_ method: String, _ params: [String: Any] = [:]) async throws -> Any {
        guard !closed else { throw WorkerError(message: "The P2P worker is closed.") }
        nextID += 1
        let id = nextID
        var data = try JSONSerialization.data(withJSONObject: ["id": id, "method": method, "params": params])
        data.append(10)
        return try await withCheckedThrowingContinuation { continuation in
            requests[id] = continuation
            writes.append(data)
            flush()
        }
    }

    func vaultStatus() async throws -> [String: Any] {
        try await request("vaultStatus") as? [String: Any] ?? [:]
    }

    func vaultSetup(_ params: [String: Any]) async throws -> [String: Any] {
        try await request("vaultSetup", params) as? [String: Any] ?? [:]
    }

    func vaultUnlock(_ params: [String: Any]) async throws -> [String: Any] {
        try await request("vaultUnlock", params) as? [String: Any] ?? [:]
    }

    func vaultLock() async throws -> [String: Any] {
        try await request("vaultLock") as? [String: Any] ?? [:]
    }

    func vaultSealPending(_ record: [String: Any]) async throws -> [String: Any] {
        try await request("vaultSealPending", ["record": record]) as? [String: Any] ?? [:]
    }

    func accountSyncStatus() async throws -> AccountSyncStatus {
        let raw = try await request("accountSyncStatus") as? [String: Any] ?? [:]
        return AccountSyncStatus(raw)
    }

    func accountState() async throws -> AccountState {
        let raw = try await request("accountState") as? [String: Any] ?? [:]
        return AccountState(raw)
    }

    func accountMergePlan(localSnapshot: [String: Any]) async throws -> [String: Any] {
        try await request("accountMergePlan", ["localSnapshot": localSnapshot]) as? [String: Any] ?? [:]
    }

    func openUri(_ uri: String) async throws -> OpenURIResult {
        let raw = try await request("openUri", ["uri": uri]) as? [String: Any] ?? [:]
        return OpenURIResult(raw)
    }

    @discardableResult
    func accountPut(key: String, value: Any) async throws -> [String: Any] {
        try await request("accountPut", ["key": key, "value": value]) as? [String: Any] ?? [:]
    }

    @discardableResult
    func accountDelete(key: String) async throws -> [String: Any] {
        try await request("accountDelete", ["key": key]) as? [String: Any] ?? [:]
    }

    func pairStart(deviceName: String, ttlMs: Int = 300_000) async throws -> PairStatus {
        let raw = try await request("pairStart", ["deviceName": deviceName, "ttlMs": ttlMs]) as? [String: Any] ?? [:]
        return PairStatus(raw)
    }

    func pairCancel() async throws -> PairStatus {
        let raw = try await request("pairCancel") as? [String: Any] ?? [:]
        return PairStatus(raw)
    }

    func pairStatus() async throws -> PairStatus {
        let raw = try await request("pairStatus") as? [String: Any] ?? [:]
        return PairStatus(raw)
    }

    func pairApprove(requestId: String) async throws -> [String: Any] {
        try await request("pairApprove", ["requestId": requestId]) as? [String: Any] ?? [:]
    }

    func pairDeny(requestId: String) async throws -> [String: Any] {
        try await request("pairDeny", ["requestId": requestId]) as? [String: Any] ?? [:]
    }

    func pairJoin(uriOrCode: String, deviceName: String, applyNow: Bool = true) async throws -> PairJoinResult {
        let trimmed = uriOrCode.trimmingCharacters(in: .whitespacesAndNewlines)
        var params: [String: Any] = ["deviceName": deviceName, "applyNow": applyNow]
        if trimmed.lowercased().hasPrefix("peartube:") {
            params["uri"] = trimmed
        } else {
            params["code"] = trimmed
        }
        let raw = try await request("pairJoin", params) as? [String: Any] ?? [:]
        return PairJoinResult(raw)
    }

    func start(
        trackersDir: String,
        defaultFolder: String = "default",
        settings: [String: Any],
        vaultKey: String? = nil,
        masterSeed: String? = nil
    ) async throws -> [String: Any] {
        var params: [String: Any] = [
            "trackersDir": trackersDir,
            "defaultFolder": defaultFolder,
            "settings": settings
        ]
        if let vaultKey, !vaultKey.isEmpty { params["vaultKey"] = vaultKey }
        if let masterSeed, !masterSeed.isEmpty { params["masterSeed"] = masterSeed }
        return try await request("start", params) as? [String: Any] ?? [:]
    }

    func generateRecoveryPhrase(wordCount: Int = 12) async throws -> RecoveryPhraseDraft {
        let raw = try await request("generateRecoveryPhrase", ["wordCount": wordCount]) as? [String: Any] ?? [:]
        let draft = RecoveryPhraseDraft(raw)
        guard !draft.mnemonic.isEmpty else {
            throw WorkerError(message: "Could not generate a recovery phrase.")
        }
        return draft
    }

    func claimDevice(masterSeed: String = "", mnemonic: String = "", alias: String = "") async throws -> [String: Any] {
        var params: [String: Any] = ["alias": alias]
        if !masterSeed.isEmpty { params["masterSeed"] = masterSeed }
        if !mnemonic.isEmpty { params["mnemonic"] = mnemonic }
        return try await request("claimDevice", params) as? [String: Any] ?? [:]
    }

    func migrateLocalLibrary() async throws -> [String: Any] {
        try await request("migrateLocalLibrary", [:]) as? [String: Any] ?? [:]
    }

    private func send(_ message: [String: Any]) {
        guard !closed else { return }
        do {
            var data = try JSONSerialization.data(withJSONObject: message)
            data.append(10)
            writes.append(data)
            flush()
        } catch { fail(error.localizedDescription) }
    }

    private func flush() {
        guard !writing, !writes.isEmpty, let stow, !closed else { return }
        writing = true
        let data = writes.removeFirst()
        Task { [weak self] in
            do {
                try await stow.write(data)
                guard let self, !self.closed else { return }
                self.writing = false
                self.flush()
            } catch {
                guard let self, !self.closed else { return }
                self.writing = false
                self.fail(error.localizedDescription)
            }
        }
    }

    private func receive(_ data: Data) {
        guard !closed else { return }
        pending.append(data)
        while let newline = pending.firstIndex(of: 10) {
            let line = Data(pending[..<newline])
            pending.removeSubrange(...newline)
            if line.isEmpty { continue }
            do {
                guard let message = try JSONSerialization.jsonObject(with: line) as? [String: Any] else {
                    throw WorkerError(message: "The P2P worker sent an invalid message.")
                }
                if let event = message["event"] as? String {
                    if event == "bonjour" { bonjour.handle(message) }
                    else if event == "fatal" { fail(message["error"] as? String ?? "P2P runtime failed") }
                    else { onEvent?(message) }
                } else if let id = message["id"] as? Int, let continuation = requests.removeValue(forKey: id) {
                    if let error = message["error"] as? String { continuation.resume(throwing: WorkerError(message: error)) }
                    else { continuation.resume(returning: message["result"] ?? NSNull()) }
                }
            } catch { fail(error.localizedDescription) }
        }
    }

    private func fail(_ message: String) {
        let waiting = requests
        requests.removeAll()
        for continuation in waiting.values { continuation.resume(throwing: WorkerError(message: message)) }
        onEvent?(["event": "fatal", "error": message])
    }

    func suspend() {
        guard !closed, !suspended else { return }
        suspended = true
        worklet?.suspend(linger: 5000)
    }

    func resume() {
        guard !closed, suspended else { return }
        suspended = false
        worklet?.resume()
    }

    func refreshDiscovery() {
        guard !closed else { return }
        bonjour.refreshBrowsers()
    }

    func close() {
        guard !closed else { return }
        bonjour.close()
        closed = true
        fail("The P2P worker was closed.")
        let activeStow = stow
        let activeWorklet = worklet
        stow = nil
        worklet = nil
        if let activeStow {
            Task {
                _ = await activeStow.terminate()
                _ = activeWorklet
            }
        }
    }
}
