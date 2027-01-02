import assert from 'node:assert/strict'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function toBuf(value, name) {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array)
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  if (value instanceof ArrayBuffer) return Buffer.from(value)
  throw new TypeError(`${name} must be a Buffer, Uint8Array, or ArrayBuffer`)
}

export async function waitFor(fn, opts = {}) {
  const { timeoutMs = 15_000, intervalMs = 100, label = 'condition' } = opts
  const deadline = Date.now() + timeoutMs
  let lastErr = null

  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
      lastErr = null
    } catch (err) {
      lastErr = err
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await delay(Math.min(intervalMs, remaining))
  }

  const suffix = lastErr ? `: ${lastErr.message || String(lastErr)}` : ''
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${suffix}`)
}

export function verifyByteSlices(actualBuf, expectedBuf, startOffset) {
  const actual = toBuf(actualBuf, 'actualBuf')
  const expected = toBuf(expectedBuf, 'expectedBuf')

  assert.ok(
    Number.isInteger(startOffset) && startOffset >= 0,
    `Invalid startOffset: ${startOffset}`
  )
  assert.ok(actual.length > 0, 'actualBuf must not be empty')
  assert.ok(
    startOffset + actual.length <= expected.length,
    `Slice [${startOffset}, ${startOffset + actual.length}) exceeds expectedBuf length ${expected.length}`
  )

  const slice = expected.subarray(startOffset, startOffset + actual.length)
  if (Buffer.compare(actual, slice) === 0) return

  for (let i = 0; i < actual.length; i++) {
    if (actual[i] !== slice[i]) {
      throw new assert.AssertionError({
        message: `Byte mismatch at offset ${startOffset + i} (slice index ${i}): expected 0x${slice[i].toString(16).padStart(2, '0')}, got 0x${actual[i].toString(16).padStart(2, '0')}`,
        actual: actual[i],
        expected: slice[i]
      })
    }
  }
}

export async function measureTiming(fn) {
  const start = performance.now()
  const result = await fn()
  const elapsedMs = performance.now() - start
  return { result, elapsedMs }
}

export function assertNever(value, message = '') {
  let formatted = ''
  try {
    formatted = JSON.stringify(value)
  } catch {
    formatted = String(value)
  }
  throw new assert.AssertionError({
    message: message || `Unexpected unreachable value: ${formatted}`,
    actual: value,
    expected: 'never'
  })
}
