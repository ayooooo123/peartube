import BareRPC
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

    func testASeekAndAStopEndTheReadsAhead() async throws {
        let engine = FakeEngine(size: size, delay: .milliseconds(20))
        let ahead = MediaAhead(open: engine.open)
        for i in 0..<8 { _ = try await read(ahead, UInt64(i * step)) }
        for offset in [30 * step + 7, 3 * step, 3 * step] {
            let n = try await read(ahead, UInt64(offset))
            XCTAssertEqual(n, step)
        }
        for i in 4..<12 { _ = try await read(ahead, UInt64(i * step)) }
        await ahead.stop()
        try await Task.sleep(for: .milliseconds(100))
        let open = await engine.openReads
        XCTAssertEqual(open, 0, "reads left open in the engine")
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
    private var free = ContinuousClock.now
    private let size: UInt64
    private let delay: Duration
    private let oneByOne: Bool
    nonisolated let open: MediaAhead.Open

    init(size: UInt64, delay: Duration, oneByOne: Bool = false) {
        self.size = size
        self.delay = delay
        self.oneByOne = oneByOne
        let appWire = Wire(), engineWire = Wire()
        let app = HRPC(delegate: appWire), engine = HRPC(delegate: engineWire)
        appWire.deliver(to: engine)
        engineWire.deliver(to: app)
        open = { try await app.mediaRead(MediaReadReq(handle: 1, offset: UInt($0), length: UInt($1))) }
        engine.onMediaRead { [weak self] req, out in
            guard let self, let req else { return }
            await self.serve(req, out)
        }
    }

    static func bytes(_ offset: UInt64, _ count: Int) -> Data {
        Data((0..<count).map { UInt8(truncatingIfNeeded: ((offset + UInt64($0)) &* 0x9e37_79b1) >> 13) })
    }

    func takeMost() -> Int {
        defer { most = 0 }
        return most
    }

    func endReads() { ends += 1 }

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
        let data = Self.bytes(UInt64(req.offset), Int(min(UInt64(req.length), size - min(size, UInt64(req.offset)))))
        for at in stride(from: 0, to: data.count, by: 1000) {
            await out.write(data[at..<min(at + 1000, data.count)])
        }
        await out.end()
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
