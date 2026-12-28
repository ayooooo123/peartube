import BareStowHost
import Foundation

struct WorkerError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

/// The P2P worker over bare-kit-swift (`Runtime/BareKit`), `BareStowHost`, and
/// multiplexed `HRPC` (`WorkerRPCTransport`). All binary framing, media streaming,
/// and socket I/O run off `@MainActor` inside `WorkerRPCTransport`.
///
/// The app keeps one `Worker` for as long as it lives. `reopen` replaces a closed worklet inside it, so code that
/// holds the worker across an `await` always calls the current worklet.
@MainActor
final class Worker {
    var onEvent: (([String: Any]) -> Void)?
    private var transport: WorkerRPCTransport?
    private var worklet: Worklet?
    private let bonjour = BonjourHost()
    private var suspended = false
    private var closed = false
    private var closeMessage: String?
    private var exited = false

    /// Why the worker closed, or `nil` while it is open.
    var closeReason: String? { closeMessage ?? transport?.closeReason }
    var isClosed: Bool { closeReason != nil }

    init() throws {
        bonjour.send = { [weak self] message in
            self?.sendHostEvent(message)
        }
        try open()
    }

    private func open() throws {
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
        self.worklet = worklet
        suspended = false
        closed = false
        closeMessage = nil
        exited = false
        let stow = BareStowHost.IPC(rawIpc, kill: { worklet.terminate() }, timeout: 30)
        Task.detached { [weak self] in
            let code = await worklet.wait()
            stow.exited(code: code)
            await self?.markExited()
        }

        self.transport = WorkerRPCTransport(
            worklet: worklet,
            stow: stow,
            onEvent: { [weak self] name, payloadJson in
                Task { @MainActor [weak self] in
                    self?.handleWorkerEvent(name: name, payloadJson: payloadJson)
                }
            },
            onFatal: { [weak self] message in
                Task { @MainActor [weak self] in
                    self?.handleTransportDisconnect(message)
                }
            }
        )
    }

    func request(_ method: String, _ params: [String: Any] = [:]) async throws -> Any {
        guard !closed, let transport else {
            throw WorkerError(message: closeReason ?? "The P2P worker is closed.")
        }
        return try await transport.controlCall(method, params: params)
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

    /// `owner`: the vault's seal key when the person asked. The engine refuses the deletion when another account is open.
    @discardableResult
    func accountDelete(key: String, owner: String = "") async throws -> [String: Any] {
        let params = owner.isEmpty ? ["key": key] : ["key": key, "owner": owner]
        return try await request("accountDelete", params) as? [String: Any] ?? [:]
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
        storageDir: String,
        settings: [String: Any],
        vaultKey: String? = nil,
        masterSeed: String? = nil,
        replaceAccount: Bool = false
    ) async throws -> [String: Any] {
        var params: [String: Any] = [
            "storageDir": storageDir,
            "settings": settings
        ]
        if replaceAccount { params["replaceAccount"] = true }
        if let vaultKey, !vaultKey.isEmpty { params["vaultKey"] = vaultKey }
        if let masterSeed, !masterSeed.isEmpty { params["masterSeed"] = masterSeed }
        return try await request("start", params) as? [String: Any] ?? [:]
    }

    /// Fails with ACCOUNT_EXISTS when `storageDir` holds an account that somebody used, unless `replaceAccount` is set.
    func generateRecoveryPhrase(wordCount: Int = 12, storageDir: String, replaceAccount: Bool) async throws -> RecoveryPhraseDraft {
        let params: [String: Any] = ["wordCount": wordCount, "storageDir": storageDir, "replaceAccount": replaceAccount]
        let raw = try await request("generateRecoveryPhrase", params) as? [String: Any] ?? [:]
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

    private func sendHostEvent(_ message: [String: Any]) {
        guard !closed, let transport else { return }
        var payload = message
        let name = (payload.removeValue(forKey: "event") as? String) ?? ""
        guard !name.isEmpty else { return }
        transport.sendHostEvent(name, payload: payload)
    }

    private func handleWorkerEvent(name: String, payloadJson: String) {
        guard !closed else { return }
        var message: [String: Any] = [:]
        if !payloadJson.isEmpty,
           let data = payloadJson.data(using: .utf8),
           let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
            message = parsed
        }
        message["event"] = name
        if name == "bonjour" {
            bonjour.handle(message)
        } else if name == "fatal" {
            // worklet/worker.js sends recoverable background warnings as "fatal" events
            // while keeping the HRPC stream and node alive; forward without tearing down.
            onEvent?(["event": "fatal", "error": message["error"] as? String ?? "P2P runtime failed"])
        } else {
            onEvent?(message)
        }
    }

    private func markExited() { exited = true }

    /// Replaces the worklet of a closed worker and then calls `opened`. The old worklet must be gone first,
    /// because it can hold the storage lock until then. Of several callers, one replaces it.
    func reopen(_ opened: () -> Void) async throws {
        for tick in 0..<120 {
            if !isClosed { return }
            if closed && exited {
                try open()
                return opened()
            }
            // `BareStowHost` stops a worklet after 5 s, but not one that only closed its end of the transport.
            if tick == 60 { worklet?.terminate() }
            try await Task.sleep(for: .milliseconds(100))
        }
        throw WorkerError(message: "The previous P2P worker did not stop.")
    }

    private func handleTransportDisconnect(_ message: String) {
        guard !closed else { return }
        bonjour.close()
        closed = true
        closeMessage = message
        let active = transport
        transport = nil
        active?.close()
        onEvent?(["event": "fatal", "error": message])
    }

    func suspend() {
        guard !closed, !suspended else { return }
        suspended = true
        transport?.suspend(linger: 5000)
    }

    func resume() {
        guard !closed, suspended else { return }
        suspended = false
        transport?.resume()
    }

    func refreshDiscovery() {
        guard !closed else { return }
        bonjour.refreshBrowsers()
    }

    func close() { handleTransportDisconnect("The P2P worker was closed.") }
}
