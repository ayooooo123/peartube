import BareRPC
import BareStowHost
import Foundation
import HRPC
import Schema

extension IPC: @retroactive BareStowHost.Transport {}

/// Pure helper classifying whether a `MediaEntry` should be opened directly over
/// PearTube HRPC `mediaOpen`/`mediaRead` instead of HTTP.
func isP2PEntry(_ entry: MediaEntry) -> Bool {
    guard !entry.locked else { return false }
    let key = entry.key.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !key.isEmpty else { return false }
    if key.hasPrefix("ext:") || key.hasPrefix("disc:") || key.hasPrefix("seed-") {
        return false
    }
    let stream = entry.streamURL.trimmingCharacters(in: .whitespacesAndNewlines)
    if stream.isEmpty { return true }
    if stream.contains("/v1/external/stream/") || stream.contains("/v1/discover/stream/") {
        return false
    }
    if stream.hasPrefix("/v1/blob") { return true }
    guard let url = URL(string: stream), let host = url.host?.lowercased() else {
        return false
    }
    return host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "peartube.ipc"
}

/// Parses a loopback/IPC artwork path into `(kind, id, provider)` for HRPC `artGet`.
func parseIpcArtRequest(url: URL) -> (kind: String, id: String, provider: String)? {
    guard let host = url.host?.lowercased(),
          host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "peartube.ipc" else {
        return nil
    }
    let path = url.path
    if path.hasPrefix("/v1/art/") {
        let hex = String(path.dropFirst("/v1/art/".count))
        guard !hex.isEmpty else { return nil }
        return ("p2p", hex.removingPercentEncoding ?? hex, "")
    }
    if path.hasPrefix("/v1/discover/thumb/") {
        let tok = String(path.dropFirst("/v1/discover/thumb/".count))
        guard !tok.isEmpty else { return nil }
        return ("discover-thumb", tok.removingPercentEncoding ?? tok, "")
    }
    if path.hasPrefix("/v1/providers/") {
        let rest = String(path.dropFirst("/v1/providers/".count))
        if let range = rest.range(of: "/thumb/") {
            let prov = String(rest[..<range.lowerBound])
            let tok = String(rest[range.upperBound...])
            guard !prov.isEmpty, !tok.isEmpty else { return nil }
            return (
                "provider-thumb",
                tok.removingPercentEncoding ?? tok,
                prov.removingPercentEncoding ?? prov
            )
        }
    }
    return nil
}

private final class RPCDelegateForwarder: RPCDelegate {
    weak var owner: WorkerRPCTransport?

    func rpc(_ rpc: RPC, send data: Data) {
        owner?.enqueueWrite(data)
    }

    func rpc(_ rpc: RPC, didFailWith error: Error) {
        owner?.handleFailure(error.localizedDescription)
    }
}

/// Non-`@MainActor` multiplexed HRPC transport over `BareStowHost.IPC`.
/// Keeping this off `@MainActor` guarantees background media read-ahead threads
/// (`peartube-source-readahead`) can never deadlock with UI teardown on `@MainActor`.
final class WorkerRPCTransport: @unchecked Sendable {
    private static let currentLock = NSLock()
    private static var _current: WorkerRPCTransport?

    static var current: WorkerRPCTransport? {
        currentLock.lock()
        defer { currentLock.unlock() }
        return _current
    }

    private let worklet: Worklet
    private let stow: BareStowHost.IPC
    private let forwarder: RPCDelegateForwarder
    private let hrpc: HRPC
    private let writeContinuation: AsyncStream<Data>.Continuation

    private let lock = NSLock()
    private var closed = false
    private var failure: String?
    /// Fails each call that waits for the worker. Whoever removes an entry finishes that call.
    private var pendingCalls: [UUID: (Error) -> Void] = [:]
    private var eventCallback: (@Sendable (String, String) -> Void)?
    private var fatalCallback: (@Sendable (String) -> Void)?

    init(
        worklet: Worklet,
        stow: BareStowHost.IPC,
        onEvent: @escaping @Sendable (String, String) -> Void,
        onFatal: @escaping @Sendable (String) -> Void
    ) {
        self.worklet = worklet
        self.stow = stow
        self.eventCallback = onEvent
        self.fatalCallback = onFatal

        let fwd = RPCDelegateForwarder()
        self.forwarder = fwd
        self.hrpc = HRPC(delegate: fwd)

        let (writeStream, writeCont) = AsyncStream<Data>.makeStream()
        self.writeContinuation = writeCont
        fwd.owner = self

        PearTubeArtURLProtocol.registerIfNeeded()

        Self.currentLock.lock()
        Self._current = self
        Self.currentLock.unlock()

        hrpc.onWorkerEvent { [weak self] msg in
            guard let self, let msg else { return }
            self.dispatchWorkerEvent(name: msg.name, payloadJson: msg.payloadJson)
        }

        // Ordered writer loop running off `@MainActor`.
        Task.detached(priority: .userInitiated) { [weak self] in
            do {
                try await stow.ready()
                for await frame in writeStream {
                    try await stow.write(frame)
                }
            } catch {
                self?.handleFailure(Self.reason(error))
            }
        }

        // Reader loop feeding incoming `bare-rpc` frames off `@MainActor`.
        Task.detached(priority: .userInitiated) { [weak self] in
            do {
                try await stow.ready()
                for try await data in stow {
                    guard let self, !self.isClosed else { return }
                    await self.hrpc.receive(data)
                }
                guard let self, !self.isClosed else { return }
                self.handleFailure("The embedded P2P worker closed its connection.")
            } catch {
                guard let self, !self.isClosed else { return }
                self.handleFailure(Self.reason(error))
            }
        }
    }

    /// `BareStowHost.WorkerError` has no localized text, so its message would be lost.
    private static func reason(_ error: Error) -> String {
        (error as? BareStowHost.WorkerError)?.message ?? error.localizedDescription
    }

    var isClosed: Bool {
        lock.lock()
        defer { lock.unlock() }
        return closed
    }

    /// Why the transport closed, or `nil` while it is open.
    var closeReason: String? {
        lock.lock()
        defer { lock.unlock() }
        return failure
    }

    fileprivate func enqueueWrite(_ data: Data) {
        guard !isClosed else { return }
        writeContinuation.yield(data)
    }

    private func dispatchWorkerEvent(name: String, payloadJson: String) {
        lock.lock()
        let cb = closed ? nil : eventCallback
        lock.unlock()
        cb?(name, payloadJson)
    }

    fileprivate func handleFailure(_ message: String) {
        lock.lock()
        let alreadyClosed = closed
        closed = true
        if !alreadyClosed { failure = message }
        let cb = fatalCallback
        fatalCallback = nil
        eventCallback = nil
        let calls = pendingCalls.values
        pendingCalls = [:]
        lock.unlock()

        for fail in calls { fail(WorkerError(message: message)) }

        if !alreadyClosed {
            Self.currentLock.lock()
            if Self._current === self { Self._current = nil }
            Self.currentLock.unlock()

            writeContinuation.finish()
            let rpc = self.hrpc
            // `BareRPC.RPC` has no public way to close. An oversized frame length makes it drop its own state,
            // unless part of a frame is buffered, so callers never depend on this.
            Task.detached {
                await rpc.receive(Data([0xFF, 0xFF, 0xFF, 0xFF]))
            }
            cb?(message)
        }
    }

    /// Runs one RPC call and fails it as soon as the transport closes.
    fileprivate func call<T>(_ body: @escaping (HRPC) async throws -> T) async throws -> T {
        let rpc = self.hrpc
        let id = UUID()
        do {
            return try await withCheckedThrowingContinuation { continuation in
                lock.lock()
                let open = !closed
                if open { pendingCalls[id] = { continuation.resume(throwing: $0) } }
                lock.unlock()
                guard open else {
                    return continuation.resume(throwing: WorkerError(message: "The P2P worker is closed."))
                }
                // Weak: `BareRPC.RPC` can keep this task waiting after the transport closed.
                Task { [weak self] in
                    let result: Result<T, Error>
                    do { result = .success(try await body(rpc)) } catch { result = .failure(error) }
                    if self?.takePendingCall(id) == true { continuation.resume(with: result) }
                }
            }
        } catch let err as RPCRemoteError {
            throw WorkerError(message: err.message)
        } catch {
            throw WorkerError(message: error.localizedDescription)
        }
    }

    private func takePendingCall(_ id: UUID) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return pendingCalls.removeValue(forKey: id) != nil
    }

    func controlCallRaw(_ method: String, params: [String: Any] = [:]) async throws -> Data {
        let paramsData = try JSONSerialization.data(withJSONObject: params)
        let paramsJson = String(decoding: paramsData, as: UTF8.self)
        let res = try await call { try await $0.controlCall(ControlReq(method: method, paramsJson: paramsJson)) }
        return Data(res.resultJson.utf8)
    }

    func controlCall(_ method: String, params: [String: Any] = [:]) async throws -> Any {
        let data = try await controlCallRaw(method, params: params)
        guard !data.isEmpty else { return NSNull() }
        return try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
    }

    func controlStream(_ method: String, params: [String: Any] = [:]) async throws -> IncomingStream {
        let paramsData = try JSONSerialization.data(withJSONObject: params)
        let paramsJson = String(decoding: paramsData, as: UTF8.self)
        return try await call { try await $0.controlStream(ControlReq(method: method, paramsJson: paramsJson)) }
    }

    func mediaOpen(
        kind: String,
        key: String,
        blobs: String = "",
        blobSpec: Data = Data(),
        purpose: String = "play"
    ) async throws -> MediaOpenRes {
        try await call {
            try await $0.mediaOpen(
                MediaOpenReq(kind: kind, key: key, blobs: blobs, blobSpec: blobSpec, purpose: purpose)
            )
        }
    }

    func mediaRead(handle: UInt, offset: UInt, length: UInt) async throws -> IncomingStream {
        try await call { try await $0.mediaRead(MediaReadReq(handle: handle, offset: offset, length: length)) }
    }

    func mediaClose(handle: UInt) async throws {
        guard !isClosed else { return }
        _ = try await call { try await $0.mediaClose(MediaCloseReq(handle: handle)) }
    }

    func artGet(kind: String, id: String, provider: String = "") async throws -> ArtGetRes {
        try await call { try await $0.artGet(ArtGetReq(kind: kind, id: id, provider: provider)) }
    }

    func sendHostEvent(_ name: String, payload: [String: Any]) {
        guard !isClosed else { return }
        guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return }
        let payloadJson = String(decoding: data, as: UTF8.self)
        let rpc = self.hrpc
        Task.detached(priority: .userInitiated) {
            try? await rpc.hostEvent(EventMsg(name: name, payloadJson: payloadJson))
        }
    }

    func suspend(linger: Int32 = 5000) {
        guard !isClosed else { return }
        worklet.suspend(linger: linger)
    }

    func resume() {
        guard !isClosed else { return }
        worklet.resume()
    }

    func close() {
        handleFailure("The P2P worker was closed.")
        let activeStow = self.stow
        let activeWorklet = self.worklet
        Task.detached {
            _ = await activeStow.terminate()
            _ = activeWorklet
        }
    }
}

// MARK: - C ByteSource Bridge for peartube-media

private final class ReadWaitState: @unchecked Sendable {
    private let lock = NSLock()
    private let sem = DispatchSemaphore(value: 0)
    private var signaled = false
    private var cancelled = false
    private var data: Data?

    /// `nil` when the read failed.
    func finish(_ data: Data?) {
        lock.lock()
        if signaled {
            lock.unlock()
            return
        }
        signaled = true
        self.data = data
        lock.unlock()
        sem.signal()
    }

    func cancel() {
        lock.lock()
        cancelled = true
        if signaled {
            lock.unlock()
            return
        }
        signaled = true
        lock.unlock()
        sem.signal()
    }

    func wait() -> (cancelled: Bool, data: Data?) {
        sem.wait()
        lock.lock()
        defer { lock.unlock() }
        return (cancelled, data)
    }
}

private final class OpenWaitState: @unchecked Sendable {
    private let lock = NSLock()
    private let sem = DispatchSemaphore(value: 0)
    private var signaled = false
    private var cancelled = false
    private var handle: UInt?
    private var error: String?

    func finish(handle: UInt?, error: String? = nil) {
        lock.lock()
        if signaled {
            lock.unlock()
            return
        }
        signaled = true
        self.handle = handle
        self.error = error
        lock.unlock()
        sem.signal()
    }

    func cancel() {
        lock.lock()
        cancelled = true
        if signaled {
            lock.unlock()
            return
        }
        signaled = true
        lock.unlock()
        sem.signal()
    }

    func wait() -> (cancelled: Bool, handle: UInt?, error: String?) {
        sem.wait()
        lock.lock()
        defer { lock.unlock() }
        return (cancelled, handle, error)
    }
}

/// Asks the engine for the player's next reads before the player wants them. One player read at a time.
///
/// The player reads a film 512 KiB at a time, and the engine fetches no further than the end of a read. One read at a
/// time therefore costs a round trip to the peer for each 512 KiB. Several reads in flight share that round trip.
///
/// A seek has to wait for what was asked before it: Hypercore does not take back a request. So no more reads are in
/// flight than fit the connection without slowing each other down, and a slow connection stays at one.
///
/// The Mac app has the same rule in `desktop/src/media_ahead.rs`.
actor MediaAhead {
    typealias Open = @Sendable (_ offset: UInt64, _ length: Int) async throws -> IncomingStream

    /// 4 MiB of the player's reads, which is also the most that is held here.
    private static let maxReads = 8
    /// A read that takes longer than this would hold up a seek too long.
    private static let slowRead = Duration.milliseconds(500)
    /// Player reads before one more read in flight is tried again after it slowed the others down.
    private static let holdReads = 32
    /// A player that stays away this long is full or paused. How long its reads took says nothing about the connection.
    private static let away = Duration.milliseconds(50)

    private struct Read {
        let stream: IncomingStream
        /// Bytes of a chunk that the player has not taken yet.
        var rest = Data()
        var left: Int
        let asked: ContinuousClock.Instant
        /// How many reads were in flight with this one, or `nil` when its time does not count.
        var depth: Int?
        /// Asked for before the player wanted it.
        var early: Bool
    }

    private let open: Open
    private var reads: [Read] = []
    /// The next byte the player wants if it reads on in order.
    private var next: UInt64 = 0
    /// The end of the last read in `reads`.
    private var end: UInt64 = 0
    /// How many reads may be in flight.
    private var depth = 1
    /// How long a read takes when it is the only one.
    private var alone = Duration.zero
    /// Reads to go before `depth` may grow again.
    private var hold = 0
    /// When the player got its last read.
    private var served = ContinuousClock.now
    private var stopped = false

    init(open: @escaping Open) {
        self.open = open
    }

    /// `length` bytes from `offset`, or fewer at the end of the film. Any other offset than the next one ends the reads
    /// that are in flight. `size` is the film's, or `nil` when the engine does not know it.
    func read(offset: UInt64, length: Int, size: UInt64?) async throws -> Data {
        if offset != next { await restart(at: offset) }
        let wasAway = ContinuousClock.now - served > Self.away
        for index in reads.indices {
            reads[index].early = true
            if wasAway { reads[index].depth = nil }
        }
        defer { served = ContinuousClock.now }
        var out = Data()
        out.reserveCapacity(length)
        while out.count < length, !stopped {
            do {
                try await ask(step: length, want: length - out.count, size: size)
                if stopped { break }
                if reads[0].rest.isEmpty {
                    let chunk = try await reads[0].stream.makeAsyncIterator().next()
                    if stopped { break }
                    guard let chunk else {
                        let early = reads[0].early
                        await restart(at: next)
                        if early { continue }
                        // The player takes 0 bytes as the end of the film and asks no more.
                        if out.isEmpty, let size, next < size {
                            throw WorkerError(message: "The read ended before the film's end.")
                        }
                        break
                    }
                    reads[0].rest = chunk
                }
            } catch {
                // An engine that was suspended or closed the film meanwhile ended the early reads. What it says now
                // counts, so ask once more, as if nothing had been asked early. The player hears only of a second
                // failure.
                let early = reads.first?.early == true
                await restart(at: next)
                if early { continue }
                if out.isEmpty { throw error }
                break
            }
            let take = min(reads[0].rest.count, reads[0].left, length - out.count)
            out.append(reads[0].rest.prefix(take))
            reads[0].rest = reads[0].rest.dropFirst(take)
            reads[0].left -= take
            next += UInt64(take)
            if reads[0].left == 0 {
                let done = reads.removeFirst()
                if let depth = done.depth { pace(ContinuousClock.now - done.asked, depth: depth) }
                await done.stream.destroy()
            }
        }
        return out
    }

    /// Ends every read for good. A `read` that waits returns at once.
    func stop() async {
        stopped = true
        await restart(at: next)
    }

    private func restart(at offset: UInt64) async {
        let old = reads
        reads = []
        next = offset
        end = offset
        depth = 1
        alone = .zero
        hold = 0
        for read in old { await Self.cancel(read.stream) }
    }

    /// The engine ends a read only when the cancel carries an error; without one it reads on until the film is closed.
    private static func cancel(_ stream: IncomingStream) async {
        await stream.destroy(error: RPCRemoteError(message: "The player no longer wants this read.", code: "CANCELLED"))
    }

    /// Asks for reads until `depth` are in flight: the first for the `want` bytes the player waits for, the others for
    /// the player's `step`, up to the end of the film.
    private func ask(step: Int, want: Int, size: UInt64?) async throws {
        while reads.count < depth, !stopped {
            let early = !reads.isEmpty
            var length = want
            if early {
                guard let size, size > end else { return }
                length = Int(min(UInt64(step), size - end))
            }
            let asked = ContinuousClock.now
            let stream: IncomingStream
            do {
                stream = try await open(end, length)
            } catch {
                if early { return }
                throw error
            }
            if stopped { return await Self.cancel(stream) }
            reads.append(Read(stream: stream, left: length, asked: asked, depth: reads.count + 1, early: early))
            end += UInt64(length)
        }
    }

    /// One more read in flight while they do not slow each other down, one fewer once they do.
    private func pace(_ took: Duration, depth asked: Int) {
        // Asked for before the last step down.
        if asked > depth { return }
        if depth == 1 {
            // Another connection, or the end of what was on the device: what was learned no longer holds.
            if took > alone * 3 / 2 { hold = 0 }
            alone = took
        }
        if took > Self.slowRead || took > alone * 3 / 2 {
            if depth > 1 {
                depth -= 1
                hold = Self.holdReads
            }
        } else if hold > 0 {
            hold -= 1
        } else if took <= alone * 5 / 4 {
            depth = min(Self.maxReads, depth + 1)
        }
    }
}

/// Non-`@MainActor` `ByteSource` adapter owned by `peartube_player_open_source`.
/// All reads happen synchronously on `peartube-media`'s background read-ahead thread,
/// one at a time; `MediaAhead` asks the engine for the next ones meanwhile.
final class IpcByteSourceBox: @unchecked Sendable {
    private let transport: WorkerRPCTransport
    private let entryKey: String
    private let lock = NSLock()
    private var cancelled = false
    private var released = false
    private var handle: UInt?
    private var activeOpen: OpenWaitState?
    private var activeRead: ReadWaitState?
    private var ahead: MediaAhead?
    private var size: UInt64?

    init(transport: WorkerRPCTransport, entryKey: String) {
        self.transport = transport
        self.entryKey = entryKey
    }

    deinit {
        release()
    }

    private func ensureHandle() -> (handle: UInt?, cancelled: Bool) {
        lock.lock()
        if cancelled {
            lock.unlock()
            return (nil, true)
        }
        if let existing = handle {
            lock.unlock()
            return (existing, false)
        }
        let waiter = OpenWaitState()
        activeOpen = waiter
        lock.unlock()

        let transport = self.transport
        let key = self.entryKey
        Task.detached(priority: .userInitiated) { [weak self] in
            do {
                let opened = try await transport.mediaOpen(kind: "p2p", key: key, purpose: "play")
                guard let self else {
                    try? await transport.mediaClose(handle: opened.handle)
                    waiter.finish(handle: nil, error: "Source released")
                    return
                }
                self.lock.lock()
                let wasCancelled = self.cancelled || self.released
                if !wasCancelled {
                    self.handle = opened.handle
                    self.size = UInt64(exactly: opened.size)
                }
                self.lock.unlock()
                if wasCancelled {
                    try? await transport.mediaClose(handle: opened.handle)
                    waiter.finish(handle: nil, error: "Cancelled")
                } else {
                    waiter.finish(handle: opened.handle)
                }
            } catch {
                waiter.finish(handle: nil, error: error.localizedDescription)
            }
        }

        let res = waiter.wait()
        lock.lock()
        if activeOpen === waiter { activeOpen = nil }
        let nowCancelled = cancelled || res.cancelled
        lock.unlock()
        if nowCancelled { return (nil, true) }
        return (res.handle, false)
    }

    func readAt(offset: UInt64, outBuf: UnsafeMutablePointer<UInt8>, outLen: Int) -> Int {
        guard outLen > 0 else { return 0 }
        let opened = ensureHandle()
        if opened.cancelled { return -2 }
        guard let h = opened.handle else { return -1 }

        lock.lock()
        if cancelled {
            lock.unlock()
            return -2
        }
        let waiter = ReadWaitState()
        activeRead = waiter
        let transport = self.transport
        let ahead = self.ahead ?? MediaAhead { offset, length in
            try await transport.mediaRead(handle: h, offset: UInt(offset), length: UInt(length))
        }
        self.ahead = ahead
        let size = self.size
        lock.unlock()

        Task.detached(priority: .userInitiated) {
            // As a call, because a worker that dies never ends its open streams, not even with an error.
            waiter.finish(
                try? await transport.call { _ in try await ahead.read(offset: offset, length: outLen, size: size) }
            )
        }

        let res = waiter.wait()
        lock.lock()
        if activeRead === waiter { activeRead = nil }
        let wasCancelled = cancelled || res.cancelled
        lock.unlock()

        if wasCancelled { return -2 }
        guard let data = res.data else { return -1 }
        data.copyBytes(to: outBuf, count: data.count)
        return data.count
    }

    func cancel() {
        lock.lock()
        cancelled = true
        let openWaiter = activeOpen
        let readWaiter = activeRead
        let ahead = self.ahead
        lock.unlock()

        openWaiter?.cancel()
        readWaiter?.cancel()
        if let ahead {
            Task.detached(priority: .userInitiated) {
                await ahead.stop()
            }
        }
    }

    func release() {
        lock.lock()
        if released {
            lock.unlock()
            return
        }
        released = true
        let h = handle
        handle = nil
        lock.unlock()

        cancel()
        if let h {
            let transport = self.transport
            Task.detached(priority: .utility) {
                try? await transport.mediaClose(handle: h)
            }
        }
    }
}

func ipcSourceRead(
    _ userdata: UnsafeMutableRawPointer?,
    _ offset: UInt64,
    _ outBuf: UnsafeMutablePointer<UInt8>?,
    _ outLen: Int
) -> Int64 {
    guard let userdata, let outBuf else { return -1 }
    let box = Unmanaged<IpcByteSourceBox>.fromOpaque(userdata).takeUnretainedValue()
    return Int64(box.readAt(offset: offset, outBuf: outBuf, outLen: outLen))
}

func ipcSourceCancel(_ userdata: UnsafeMutableRawPointer?) {
    guard let userdata else { return }
    let box = Unmanaged<IpcByteSourceBox>.fromOpaque(userdata).takeUnretainedValue()
    box.cancel()
}

func ipcSourceRelease(_ userdata: UnsafeMutableRawPointer?) {
    guard let userdata else { return }
    let box = Unmanaged<IpcByteSourceBox>.fromOpaque(userdata).takeRetainedValue()
    box.release()
}

// MARK: - URLProtocol for AsyncImage Artwork Over HRPC

/// Intercepts `URLSession.shared` requests for `/v1/art/*`, `/v1/discover/thumb/*`,
/// and `/v1/providers/*/thumb/*` on local peer URLs and serves them over HRPC `artGet`.
final class PearTubeArtURLProtocol: URLProtocol {
    private static let registerOnce: Void = {
        URLProtocol.registerClass(PearTubeArtURLProtocol.self)
    }()

    static func registerIfNeeded() {
        _ = registerOnce
    }

    private var loadTask: Task<Void, Never>?

    override class func canInit(with request: URLRequest) -> Bool {
        guard WorkerRPCTransport.current != nil,
              let url = request.url,
              parseIpcArtRequest(url: url) != nil else {
            return false
        }
        return true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        guard let url = request.url,
              let parsed = parseIpcArtRequest(url: url),
              let transport = WorkerRPCTransport.current else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }

        loadTask = Task.detached(priority: .userInitiated) { [weak self] in
            guard let self else { return }
            do {
                let res = try await transport.artGet(
                    kind: parsed.kind,
                    id: parsed.id,
                    provider: parsed.provider
                )
                guard !Task.isCancelled else { return }
                let status = res.found && !res.bytes.isEmpty ? 200 : 204
                var headers: [String: String] = ["Cache-Control": "private, max-age=86400"]
                if !res.mime.isEmpty { headers["Content-Type"] = res.mime }
                if !res.etag.isEmpty { headers["ETag"] = res.etag }
                if status == 200 { headers["Content-Length"] = String(res.bytes.count) }
                if let response = HTTPURLResponse(
                    url: url,
                    statusCode: status,
                    httpVersion: "HTTP/1.1",
                    headerFields: headers
                ) {
                    self.client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .allowedInMemoryOnly)
                }
                if status == 200 {
                    self.client?.urlProtocol(self, didLoad: res.bytes)
                }
                self.client?.urlProtocolDidFinishLoading(self)
            } catch {
                guard !Task.isCancelled else { return }
                self.client?.urlProtocol(self, didFailWithError: error)
            }
        }
    }

    override func stopLoading() {
        loadTask?.cancel()
        loadTask = nil
    }
}
