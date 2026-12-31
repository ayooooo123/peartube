import BareRPC
import BareStowHost
import HRPC
import Schema
import XCTest
@testable import PearTube

/// The player's 512 KiB reads share the round trip to the peer, and still get the film's exact bytes.
final class MediaAheadTests: XCTestCase {
    private let step = 4096
    private let size: UInt64 = 40 * 4096 + 100

    func testReadsInOrderShareTheRoundTrip() async throws {
        let engine = FakeEngine(size: size, delay: .milliseconds(60))
        let ahead = MediaAhead(open: engine.open)
        var offset: UInt64 = 0
        while offset < size { offset += UInt64(try await read(ahead, offset)) }
        let past = try await read(ahead, offset)
        XCTAssertEqual(past, 0, "a read past the end")
        let (most, first) = await (engine.most, engine.asked.first)
        XCTAssertGreaterThanOrEqual(most, 4, "one read at a time costs a round trip for each")
        XCTAssertLessThanOrEqual(most, 9, "8 at a time, and one that the engine is just ending")
        XCTAssertEqual(first, FakeEngine.Asked(offset: 0, length: step), "the first read asks for no more than the player")
    }

    func testAFullConnectionGetsNoMoreReads() async throws {
        let engine = FakeEngine(size: size, delay: .milliseconds(150), oneByOne: true)
        let ahead = MediaAhead(open: engine.open)
        for i in 0..<24 {
            if i == 8 {
                let most = await engine.takeMost()
                XCTAssertLessThanOrEqual(most, 3, "reads waited for each other")
            }
            let n = try await read(ahead, UInt64(i * step))
            XCTAssertEqual(n, step)
        }
        let most = await engine.most
        XCTAssertEqual(most, 1, "it tried again at once")
    }

    /// The reads ahead never end by themselves here, so only a cancel can end them.
    func testASeekAndAStopEndTheReadsAhead() async throws {
        let engine = FakeEngine(size: size, delay: .milliseconds(60))
        await engine.hold(from: 8 * step)
        let ahead = MediaAhead(open: engine.open)
        for i in 0..<8 { _ = try await read(ahead, UInt64(i * step)) }
        try await waitUntil("a read ahead is held") { await engine.openReads > 0 }
        for offset in [2 * step + 7, 3 * step, 3 * step] {
            let n = try await read(ahead, UInt64(offset))
            XCTAssertEqual(n, step)
        }
        try await waitUntil("the seek ended the reads ahead") { await engine.openReads == 0 }

        for i in 4..<8 { _ = try await read(ahead, UInt64(i * step)) }
        try await waitUntil("a read ahead is held") { await engine.openReads > 0 }
        await ahead.stop()
        try await waitUntil("the stop ended the reads ahead") { await engine.openReads == 0 }
    }

    func testAStopEndsTheReadThatThePlayerWaitsFor() async throws {
        let engine = FakeEngine(size: size, delay: .zero)
        await engine.hold(from: 0)
        let ahead = MediaAhead(open: engine.open)
        let waiting = Task { try await ahead.read(offset: 0, length: step, size: size) }
        try await waitUntil("the read is held") { await engine.openReads == 1 }
        await ahead.stop()
        try await waitUntil("the stop ended the read") { await engine.openReads == 0 }
        let data = try? await waiting.value
        XCTAssertNil(data, "it ends as cancelled")
    }

    func testAnEngineThatWasSuspendedIsAskedAgain() async throws {
        let engine = FakeEngine(size: size, delay: .milliseconds(20))
        let ahead = MediaAhead(open: engine.open)
        for i in 0..<8 { _ = try await read(ahead, UInt64(i * step)) }
        await engine.endReads()
        try await Task.sleep(for: .milliseconds(100))
        for i in 8..<20 {
            let n = try await read(ahead, UInt64(i * step))
            XCTAssertEqual(n, step)
        }
    }

    func testAnEarlyReadThatFailsIsAskedOnceMore() async throws {
        let at = 3 * step
        for failures in [1, 2] {
            let engine = FakeEngine(size: size, delay: .milliseconds(60))
            await engine.fail(at: at, times: failures)
            let ahead = MediaAhead(open: engine.open)
            for i in 0..<3 { _ = try await read(ahead, UInt64(i * step)) }
            let early = await engine.asks(at: at)
            XCTAssertEqual(early, 1, "asked early")
            let first = try? await read(ahead, UInt64(at))
            let asks = await engine.asks(at: at)
            XCTAssertEqual(asks, 2)
            if failures == 2 {
                XCTAssertNil(first, "the second failure reaches the player")
                let retried = try await read(ahead, UInt64(at))
                XCTAssertEqual(retried, step)
            } else {
                XCTAssertEqual(first, step, "the first failure does not")
            }
            for i in 4..<12 {
                let n = try await read(ahead, UInt64(i * step))
                XCTAssertEqual(n, step)
            }
        }
    }

    /// A clean end before the film's size, with none of the bytes of a read and with a part of them.
    func testAnEndBeforeTheFilmsSizeIsAnError() async throws {
        for part in [0, 1000] {
            let cut = UInt64(8 * step + part)
            let engine = FakeEngine(size: size, delay: .milliseconds(5))
            await engine.cut(at: cut)
            let ahead = MediaAhead(open: engine.open)
            var offset: UInt64 = 0
            while offset < cut { offset += UInt64(try await read(ahead, offset)) }
            XCTAssertEqual(offset, cut)
            for _ in 0..<2 {
                let end = try? await read(ahead, cut)
                XCTAssertNil(end, "the player takes 0 bytes as the end of the film")
            }
            // Without the film's size, a clean end is all there is to go by.
            let unknown = try await ahead.read(offset: cut, length: step, size: nil)
            XCTAssertEqual(unknown.count, 0)
            await engine.cut(at: size)
            while offset < size { offset += UInt64(try await read(ahead, offset)) }
            let past = try await read(ahead, size)
            XCTAssertEqual(past, 0)
        }
    }

    /// The worker dies once the engine has opened the read that the player waits for, before its first byte and after
    /// a part of it. Other reads are open ahead of it.
    func testAWorkerThatDiesEndsThePlayersRead() async throws {
        for part in [0, 1000] {
            let engine = FakeEngine(size: size, delay: .milliseconds(60))
            await engine.hold(from: 8 * step, after: part)
            let worker = try FakeWorkerConnection(engine: engine)
            let box = IpcByteSourceBox(transport: worker.transport, entryKey: "film")
            for i in 0..<8 {
                let n = await playerRead(box, i * step)
                XCTAssertEqual(n, step)
            }
            let ended = expectation(description: "the player's read ended")
            let waiting = Task {
                let n = await playerRead(box, 8 * step)
                ended.fulfill()
                return n
            }
            try await waitUntil("the engine opened the read") { await engine.asks(at: 8 * self.step) == 1 }
            try await Task.sleep(for: .milliseconds(150))
            worker.die()
            await fulfillment(of: [ended], timeout: 5)
            // Lets a read that still waits return, with -2.
            box.release()
            let n = await waiting.value
            XCTAssertEqual(n, -1, "an error, which the player tries again")
        }
    }

    /// As the player reads: on a thread that waits.
    private func playerRead(_ box: IpcByteSourceBox, _ offset: Int) async -> Int {
        let step = self.step
        return await withCheckedContinuation { done in
            Thread.detachNewThread {
                let bytes = UnsafeMutablePointer<UInt8>.allocate(capacity: step)
                defer { bytes.deallocate() }
                let n = box.readAt(offset: UInt64(offset), outBuf: bytes, outLen: step)
                if n > 0 { XCTAssertEqual(Data(bytes: bytes, count: n), FakeEngine.bytes(UInt64(offset), n)) }
                done.resume(returning: n)
            }
        }
    }

    private func waitUntil(_ what: String, _ holds: () async -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(5)
        while await !holds() {
            guard ContinuousClock.now < deadline else { return XCTFail("never: \(what)") }
            try await Task.sleep(for: .milliseconds(5))
        }
    }

    private func read(_ ahead: MediaAhead, _ offset: UInt64) async throws -> Int {
        let data = try await ahead.read(offset: offset, length: step, size: size)
        XCTAssertEqual(data, FakeEngine.bytes(offset, data.count), "wrong bytes at \(offset)")
        return data.count
    }
}

/// An engine on the other end of a real bare-rpc session. Each read answers after `delay`; `oneByOne` lets no two
/// reads share it, like a slow connection.
private actor FakeEngine {
    struct Asked: Equatable { let offset: UInt64, length: Int }

    private(set) var asked: [Asked] = []
    private(set) var openReads = 0
    private(set) var most = 0
    /// Reads that were asked before this count of `endReads` calls end early.
    private var ends = 0
    /// Reads from this offset on send `heldAfter` bytes and then nothing, until they are cancelled.
    private var heldFrom = Int.max
    private var heldAfter = 0
    /// How many more reads of an offset fail.
    private var failures: [Int: Int] = [:]
    /// Every read ends cleanly at this byte.
    private var filmEnd: UInt64
    private var free = ContinuousClock.now
    private let size: UInt64
    private let delay: Duration
    private let oneByOne: Bool
    nonisolated let open: MediaAhead.Open

    init(size: UInt64, delay: Duration, oneByOne: Bool = false) {
        self.size = size
        self.delay = delay
        self.oneByOne = oneByOne
        filmEnd = size
        let appWire = Wire(), engineWire = Wire()
        let app = HRPC(delegate: appWire), engine = HRPC(delegate: engineWire)
        appWire.deliver(to: engine)
        engineWire.deliver(to: app)
        open = { try await app.mediaRead(MediaReadReq(handle: 1, offset: UInt($0), length: UInt($1))) }
        answer(engine)
    }

    nonisolated func answer(_ hrpc: HRPC) {
        hrpc.onMediaRead { [weak self] req, out in
            guard let self, let req else { return }
            await self.serve(req, out)
        }
        let size = Int(self.size)
        hrpc.onMediaOpen { _ in MediaOpenRes(handle: 1, size: size, mime: "", ext: "", suggestedFilename: "") }
    }

    static func bytes(_ offset: UInt64, _ count: Int) -> Data {
        Data((0..<count).map { UInt8(truncatingIfNeeded: ((offset + UInt64($0)) &* 0x9e37_79b1) >> 13) })
    }

    func takeMost() -> Int {
        defer { most = 0 }
        return most
    }

    func endReads() { ends += 1 }

    func hold(from offset: Int, after bytes: Int = 0) { (heldFrom, heldAfter) = (offset, bytes) }

    func fail(at offset: Int, times: Int) { failures[offset] = times }

    func cut(at end: UInt64) { filmEnd = end }

    func asks(at offset: Int) -> Int { asked.filter { $0.offset == UInt64(offset) }.count }

    private func serve(_ req: MediaReadReq, _ out: OutgoingStream) async {
        asked.append(Asked(offset: UInt64(req.offset), length: Int(req.length)))
        openReads += 1
        most = max(most, openReads)
        defer { openReads -= 1 }
        let started = ends
        let from = oneByOne ? max(free, .now) : .now
        free = from + delay
        let due = free
        while ContinuousClock.now < due {
            try? await Task.sleep(for: .milliseconds(2))
            if await out.ended { return }
            if ends != started { return await out.end() }
        }
        if let left = failures[Int(req.offset)], left > 0 {
            failures[Int(req.offset)] = left - 1
            return await out.destroy(error: RPCRemoteError(message: "broken", code: "BROKEN"))
        }
        var count = Int(min(UInt64(req.length), filmEnd - min(filmEnd, UInt64(req.offset))))
        let held = req.offset >= heldFrom
        if held { count = min(count, heldAfter) }
        let data = Self.bytes(UInt64(req.offset), count)
        for at in stride(from: 0, to: data.count, by: 1000) {
            await out.write(data[at..<min(at + 1000, data.count)])
        }
        // Up to 30 s, so that a test whose cancel does nothing still ends.
        let limit = ContinuousClock.now + .seconds(30)
        while held, await !out.ended, ContinuousClock.now < limit { try? await Task.sleep(for: .milliseconds(2)) }
        await out.end()
    }
}

/// The app's real transport, connected to `engine` in place of a worker.
private final class FakeWorkerConnection {
    let transport: WorkerRPCTransport
    private let stow: BareStowHost.IPC
    private let pipe: Pipe

    init(engine: FakeEngine) throws {
        let pipe = Pipe()
        self.pipe = pipe
        stow = BareStowHost.IPC(pipe, kill: {})
        transport = WorkerRPCTransport(worklet: try Worklet(), stow: stow, onEvent: { _, _ in }, onFatal: { _ in })
        let hrpc = HRPC(delegate: pipe)
        engine.answer(hrpc)
        pipe.toApp.yield(Frame.encode(Frame.control, Data(#"{"type":"ready"}"#.utf8)))
        Task {
            var decoder = FrameDecoder()
            for await data in pipe.fromApp {
                for frame in decoder.feed(data) where frame.tag == Frame.user { await hrpc.receive(frame.payload) }
            }
        }
    }

    func die() {
        pipe.toApp.finish()
        stow.exited(code: 7)
    }

    /// The bytes between the app and its worker, and the worker's side of the RPC session.
    private final class Pipe: BareStowHost.Transport, RPCDelegate, @unchecked Sendable {
        typealias Element = Data
        private let (frames, toAppContinuation) = AsyncStream<Data>.makeStream()
        let (fromApp, fromAppContinuation) = AsyncStream<Data>.makeStream()
        var toApp: AsyncStream<Data>.Continuation { toAppContinuation }

        func makeAsyncIterator() -> AsyncStream<Data>.AsyncIterator { frames.makeAsyncIterator() }

        func write(_ data: Data) async throws { fromAppContinuation.yield(data) }

        func rpc(_ rpc: RPC, send data: Data) { toApp.yield(Frame.encode(Frame.user, data)) }
    }
}

/// Carries one side's frames to the other in order.
private final class Wire: RPCDelegate, @unchecked Sendable {
    private let (frames, sent) = AsyncStream<Data>.makeStream()

    func rpc(_ rpc: RPC, send data: Data) { sent.yield(data) }

    func deliver(to other: HRPC) {
        let frames = self.frames
        Task { for await frame in frames { await other.receive(frame) } }
    }
}
