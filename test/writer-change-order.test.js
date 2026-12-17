import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNode } from '../src/index.js'

const dirs = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

test('a renameWriter starts once the revokeWriter requested before it ended', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'peartube-writer-order-'))
  dirs.push(storage)
  const node = await createNode({ storage, bootstrap: [] })
  t.after(() => node.close())
  const writer = '12'.repeat(32)
  await node.grantWriter(writer, { role: 'writer', alias: 'Phone' })

  // Both are requested before either ends, as two calls outside `serial` are.
  const revoked = node.revokeWriter(writer)
  const renamed = node.renameWriter(writer, 'TV')
  await revoked
  await assert.rejects(renamed, /Device not found/, 'the rename found the revoked writer')

  const { writers } = await node.identity()
  assert.ok(
    !writers.some((listed) => listed.key === writer),
    'the revoked writer was admitted back'
  )
  const record = await node.accountGet(`device:${writer}`).catch(() => null)
  assert.equal(record?.value ?? null, null, 'the rename wrote back the revoked device record')
})
