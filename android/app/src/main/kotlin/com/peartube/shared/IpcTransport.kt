package com.peartube.shared

import kotlinx.coroutines.CompletableDeferred
import to.holepunch.bare.kit.BareKitException
import to.holepunch.bare.kit.Worklet
import to.holepunch.bare.stow.host.Ipc as StowIpc
import to.holepunch.bare.stow.host.WorkerError as StowWorkerError

/** The JS engine: `worklet/worker.js` in a Bare worklet, speaking raw binary HRPC through `bare-stow-host`. */
class IpcTransport(
    private val ready: CompletableDeferred<StowIpc?>,
    private val worklet: () -> Worklet?,
) : EngineTransport {
    override val supportsBinaryRpc: Boolean = true
    override val supportsTitleArt: Boolean = true

    override suspend fun sendBytes(data: ByteArray) {
        val ipc = ready.await() ?: throw EngineClosedException()
        try {
            ipc.write(data)
        } catch (e: BareKitException.Closed) {
            throw EngineClosedException(e)
        } catch (e: StowWorkerError) {
            throw EngineClosedException(e)
        }
    }

    override suspend fun readBytes(onBytes: (ByteArray) -> Unit) {
        val ipc = ready.await() ?: throw EngineClosedException()
        ipc.data.collect { bytes ->
            if (bytes.isNotEmpty()) onBytes(bytes)
        }
    }

    override suspend fun readBytesSlices(onSlice: (ByteArray, Int, Int) -> Unit) {
        val ipc = ready.await() ?: throw EngineClosedException()
        ipc.collectUserSlices(onSlice)
    }

    override fun suspend() {
        worklet()?.suspend()
    }

    override fun resume() {
        worklet()?.resume()
    }
}
