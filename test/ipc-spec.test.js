import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import b4a from 'b4a'
import c from 'compact-encoding'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

function readText(relPath) {
  const full = join(ROOT, relPath)
  assert.ok(existsSync(full), `expected ${relPath} to exist`)
  return readFileSync(full, 'utf8')
}

test('JS and Swift generated IPC schema and HRPC specs are byte-identical', () => {
  assert.equal(
    readText('spec/ipc-schema/schema.json'),
    readText('ios/Packages/PearTubeIPC/Schema/schema.json'),
    'schema.json must match between spec/ipc-schema and ios/Packages/PearTubeIPC/Schema'
  )
  assert.equal(
    readText('spec/ipc-hrpc/hrpc.json'),
    readText('ios/Packages/PearTubeIPC/HRPC/hrpc.json'),
    'hrpc.json must match between spec/ipc-hrpc and ios/Packages/PearTubeIPC/HRPC'
  )
})

test('HRPC spec pins expected command IDs and raw wire-identical streaming responses', () => {
  const hrpc = JSON.parse(readText('spec/ipc-hrpc/hrpc.json'))
  const fixtures = JSON.parse(readText('spec/ipc-fixtures.json'))
  assert.equal(hrpc.schema.length, 8)

  const byName = new Map(hrpc.schema.map((entry) => [entry.name, entry]))
  for (const [name, expectedId] of Object.entries(fixtures.commands)) {
    const cmd = byName.get(name)
    assert.ok(cmd, `missing HRPC command ${name}`)
    assert.equal(cmd.id, expectedId, `command ID mismatch for ${name}`)
  }

  for (const streamCmd of ['@peartube-ipc/media-read', '@peartube-ipc/control-stream']) {
    const cmd = byName.get(streamCmd)
    assert.equal(cmd.response?.stream, true, `${streamCmd} response must be streaming`)
    assert.equal(
      cmd.response?.name,
      'raw',
      `${streamCmd} response must use raw encoding for JS/Swift/Rust/Kotlin wire parity`
    )
  }
})

test('all canonical cross-language vectors in spec/ipc-fixtures.json round-trip byte-identically', async () => {
  const schemaPath = join(ROOT, 'spec/ipc-schema/index.js')
  assert.ok(existsSync(schemaPath), 'expected spec/ipc-schema/index.js to exist')
  const { getEncoding } = await import(pathToFileURL(schemaPath).href)
  const fixtures = JSON.parse(readText('spec/ipc-fixtures.json'))
  assert.ok(fixtures.vectors.length >= 10)

  for (const vec of fixtures.vectors) {
    const enc = getEncoding(vec.type)
    const raw = b4a.from(vec.hex, 'hex')
    const decoded = c.decode(enc, raw)
    const reencoded = c.encode(enc, decoded)
    assert.equal(b4a.toString(reencoded, 'hex'), vec.hex, `round-trip mismatch for ${vec.type}`)
  }
})
