// Dedicated RocksDB column family on the shared HypercoreStorage instance for local node indexes.
import b4a from 'b4a'
import ScopeLock from 'scope-lock'
import { logger } from '#logger'

export const LOCAL_DB_CF = 'peartube/local-db'
const DEFAULT_WAL_PIN_INTERVAL_MS = 15_000

function toBuf(input) {
  if (b4a.isBuffer(input)) return input
  if (ArrayBuffer.isView(input)) {
    return b4a.from(input.buffer, input.byteOffset, input.byteLength)
  }
  return b4a.from(String(input))
}

function prefixEnd(buf) {
  if (!buf || buf.byteLength === 0) return null
  const copy = b4a.from(buf)
  for (let i = copy.byteLength - 1; i >= 0; i--) {
    if (copy[i] < 0xff) {
      copy[i] += 1
      return copy.subarray(0, i + 1)
    }
  }
  return null
}

function applyBatchOps(batch, ops) {
  for (const op of ops) {
    if (op.type === 'put') {
      batch.tryPut(toBuf(op.key), toBuf(op.value))
    } else if (op.type === 'del') {
      batch.tryDelete(toBuf(op.key))
    } else {
      throw new Error(`Unsupported local-db batch op: ${op.type}`)
    }
  }
}

export function createLocalDb(ctx, { walPinIntervalMs = DEFAULT_WAL_PIN_INTERVAL_MS } = {}) {
  const rocks = ctx.storage?.coreStorage?.rocks
  if (!rocks) throw new Error('local-db requires ctx.storage.coreStorage.rocks')

  const cf = rocks.columnFamily(LOCAL_DB_CF)
  const writeLock = new ScopeLock()
  let closing = false
  let closed = false
  let suspended = false
  let walChecking = null
  let walTimer = null
  let closePromise = null

  function clearWalTimer() {
    if (!walTimer) return
    clearInterval(walTimer)
    walTimer = null
  }

  function startWalTimer() {
    if (walTimer || closing || closed || suspended || walPinIntervalMs <= 0) return
    walTimer = setInterval(() => {
      if (
        walChecking ||
        closing ||
        closed ||
        suspended ||
        ctx.life?.closing ||
        ctx.life?.suspended
      ) {
        return
      }
      walChecking = checkWalPin()
        .catch((err) => {
          logger.debug('local-db WAL pin check failed:', err?.message || err)
        })
        .finally(() => {
          walChecking = null
        })
    }, walPinIntervalMs)
    walTimer.unref?.()
  }

  async function ready() {
    await cf.ready()
  }

  async function get(key) {
    if (closed) return null
    return cf.get(toBuf(key))
  }

  async function put(key, bufOrStr) {
    const acquired = await writeLock.lock()
    if (!acquired) return
    try {
      if (closed) return
      await cf.put(toBuf(key), toBuf(bufOrStr))
    } finally {
      writeLock.unlock()
    }
  }

  async function del(key) {
    const acquired = await writeLock.lock()
    if (!acquired) return
    try {
      if (closed) return
      await cf.delete(toBuf(key))
    } finally {
      writeLock.unlock()
    }
  }

  async function batch(ops) {
    if (!Array.isArray(ops) || ops.length === 0) return
    const acquired = await writeLock.lock()
    if (!acquired) return
    try {
      if (closed) return
      const wb = cf.write({ autoDestroy: true, capacity: Math.max(8, ops.length) })
      try {
        applyBatchOps(wb, ops)
      } catch (err) {
        wb.destroy()
        throw err
      }
      await wb.flush()
    } finally {
      writeLock.unlock()
    }
  }

  async function scanPrefix(prefix) {
    if (closed) return []
    const gte = toBuf(prefix)
    const lt = prefixEnd(gte)
    const keyAsString = typeof prefix === 'string'
    const range = lt ? { gte, lt } : { gte }
    const rows = []
    for await (const entry of cf.iterator(range)) {
      rows.push({
        key: keyAsString ? b4a.toString(entry.key) : entry.key,
        value: entry.value
      })
    }
    return rows
  }

  async function flush() {
    const acquired = await writeLock.lock()
    if (!acquired) return
    try {
      if (closed || suspended) return
      await cf.flush()
    } finally {
      writeLock.unlock()
    }
  }

  async function checkWalPin() {
    if (closed || closing || suspended || ctx.life?.closing || ctx.life?.suspended) return false
    const minLog = Number(await rocks.getProperty('rocksdb.min-log-number-to-keep'))
    const wal = await rocks.currentWalFile()
    const walNumber = Number(wal?.number)
    if (!Number.isFinite(minLog) || !Number.isFinite(walNumber) || minLog === walNumber) {
      return false
    }
    if (closed || closing || suspended || ctx.life?.closing || ctx.life?.suspended) return false
    await flush()
    return true
  }

  async function suspend() {
    suspended = true
    clearWalTimer()
    await walChecking
    await writeLock.flush()
    await cf.flush()
  }

  function resume() {
    if (closing || closed) return
    suspended = false
    startWalTimer()
  }

  function close() {
    if (closePromise) return closePromise
    closing = true
    clearWalTimer()
    closePromise = (async () => {
      await walChecking
      const acquired = await writeLock.lock()
      if (acquired) {
        closed = true
        writeLock.destroy()
        writeLock.unlock()
      } else {
        closed = true
      }
      if (!cf.closed) await cf.close()
    })()
    return closePromise
  }

  startWalTimer()

  return {
    columnFamilyName: LOCAL_DB_CF,
    ready,
    get,
    put,
    del,
    batch,
    scanPrefix,
    flush,
    checkWalPin,
    suspend,
    resume,
    close,
    get closed() {
      return closed
    }
  }
}
