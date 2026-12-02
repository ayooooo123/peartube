import Foundation

/// The host end of the IPC of a worklet, exposed as `Bare.IPC` in the worklet.
///
/// Iterating an IPC yields the data the worklet writes to `Bare.IPC` until the
/// worklet ends its end or the IPC is closed. Data is only read from the
/// worklet while iterating, so a worklet that writes faster than the host
/// iterates waits for room. Only one iterator may wait for data at a time;
/// iteration ends early for an iterator that waits while another one already
/// does, or whose task is cancelled while it waits.
public final class IPC: AsyncSequence, @unchecked Sendable {
  public typealias Element = Data

  private let handle: OpaquePointer
  private let poll: OpaquePointer
  private let channel: Channel

  /// Opens the IPC of `worklet`.
  ///
  /// - Throws: ``BareKitError/failed(_:)`` if the worklet already has an IPC or
  ///   has been terminated.
  public init(worklet: Worklet) throws {
    var handle: OpaquePointer?

    var status = bare_ipc_create(worklet.handle, &handle)

    guard status == 0, let handle else { throw BareKitError.failed(status) }

    var poll: OpaquePointer?

    status = bare_ipc_poll_create(handle, &poll)

    guard status == 0, let poll else {
      bare_ipc_destroy(handle)

      throw BareKitError.failed(status)
    }

    self.handle = handle
    self.poll = poll

    channel = Channel(handle, poll)

    bare_ipc_poll_set_data(poll, Unmanaged.passUnretained(channel).toOpaque())

    channel.update()
  }

  deinit {
    channel.finish()

    bare_ipc_poll_destroy(poll)
    bare_ipc_destroy(handle)
  }

  /// Iterates the data the worklet writes to `Bare.IPC`.
  public struct AsyncIterator: AsyncIteratorProtocol {
    private let channel: Channel

    fileprivate init(_ channel: Channel) {
      self.channel = channel
    }

    public func next() async -> Data? {
      await channel.read()
    }
  }

  public func makeAsyncIterator() -> AsyncIterator {
    AsyncIterator(channel)
  }

  /// Writes `data` to `Bare.IPC` of the worklet, waiting for room as needed.
  ///
  /// - Throws: ``BareKitError/closed`` if the IPC is ended or closed before all
  ///   of the data is written, or ``BareKitError/peerClosed`` if the worklet
  ///   closes its end before then.
  public func write(_ data: Data) async throws {
    try await withCheckedThrowingContinuation { continuation in
      channel.write(data, continuation)
    }
  }

  /// Ends the data written to `Bare.IPC` once the pending writes complete,
  /// after which the worklet reads end-of-stream while iteration continues.
  /// Writes fail afterwards. Ending twice, or after closing, is a no-op.
  public func end() {
    channel.end()
  }

  /// Closes the IPC, after which iteration ends and writes fail. Closing twice
  /// is a no-op.
  public func close() {
    channel.close()
  }
}

// Polls call back on a thread owned by the ipc, while reads and writes may come
// from any thread, so the pending read and writes are guarded by the lock.
private final class Channel: @unchecked Sendable {
  private let handle: OpaquePointer
  private let poll: OpaquePointer
  private let lock = NSLock()

  private var buffer = [UInt8](repeating: 0, count: Int(BARE_IPC_READ_BUFFER_SIZE))
  private var reading = true
  private var ending = false
  private var closed = false
  private var reads = 0
  private var pending: (id: Int, continuation: CheckedContinuation<Data?, Never>)?
  private var writes: [(data: Data, continuation: CheckedContinuation<Void, Error>)] = []

  init(_ handle: OpaquePointer, _ poll: OpaquePointer) {
    self.handle = handle
    self.poll = poll
  }

  func read() async -> Data? {
    let id = lock.withLock {
      reads += 1

      return reads
    }

    return await withTaskCancellationHandler {
      await withCheckedContinuation { continuation in
        lock.withLock {
          if !reading || pending != nil || Task.isCancelled {
            return continuation.resume(returning: nil)
          }

          pending = (id, continuation)

          drain()
          update()
        }
      }
    } onCancel: {
      lock.withLock {
        guard let read = pending, read.id == id else { return }

        pending = nil

        read.continuation.resume(returning: nil)

        update()
      }
    }
  }

  func write(_ data: Data, _ continuation: CheckedContinuation<Void, Error>) {
    lock.withLock {
      if ending { return continuation.resume(throwing: BareKitError.closed) }

      writes.append((data, continuation))

      flush()
      update()
    }
  }

  func end() {
    lock.withLock {
      if ending { return }

      ending = true

      if writes.isEmpty { bare_ipc_end(handle) }
    }
  }

  func close() {
    lock.withLock {
      closed = true

      stop()
      update()
    }

    bare_ipc_close(handle)
  }

  func finish() {
    lock.withLock { stop() }
  }

  func update() {
    var events: Int32 = 0

    if pending != nil { events |= Int32(bare_ipc_readable) }
    if !writes.isEmpty { events |= Int32(bare_ipc_writable) }

    if events == 0 {
      bare_ipc_poll_stop(poll)
    } else {
      bare_ipc_poll_start(poll, events) { poll, events in
        Unmanaged<Channel>.fromOpaque(bare_ipc_poll_get_data(poll)!).takeUnretainedValue()
          .onpoll(events)
      }
    }
  }

  private func onpoll(_ events: Int32) {
    lock.withLock {
      if events & Int32(bare_ipc_readable) != 0 { drain() }
      if events & Int32(bare_ipc_writable) != 0 { flush() }

      update()
    }
  }

  private func drain() {
    guard let continuation = pending?.continuation else { return }

    let read = buffer.withUnsafeMutableBytes { bare_ipc_read(handle, $0.baseAddress, $0.count) }

    if read > 0 {
      pending = nil

      continuation.resume(returning: Data(buffer[0..<Int(read)]))
    } else if read == 0 {
      stop()
    }
  }

  private func stop() {
    reading = false

    pending?.continuation.resume(returning: nil)
    pending = nil
  }

  private func flush() {
    while let write = writes.first {
      let data = write.data

      let written =
        data.isEmpty
        ? 0 : Int(data.withUnsafeBytes { bare_ipc_write(handle, $0.baseAddress, $0.count) })

      if written == bare_ipc_error {
        let error: BareKitError = closed ? .closed : .peerClosed

        for write in writes { write.continuation.resume(throwing: error) }

        writes.removeAll()
      } else if written == bare_ipc_would_block {
        return
      } else if written < data.count {
        writes[0].data = data.subdata(in: written..<data.count)
      } else {
        writes.removeFirst()

        write.continuation.resume()
      }
    }

    if ending { bare_ipc_end(handle) }
  }
}
