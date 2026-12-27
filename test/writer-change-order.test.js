import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNode } from '../src/index.js'
import * as devices from '../src/node/devices.js'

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
  // A removal that is not finished stays listed, only with the role `removed`.
  assert.ok(
    writers.every((listed) => listed.key !== writer || listed.role === 'removed'),
    'the revoked writer was admitted back'
  )
  const record = await node.accountGet(`device:${writer}`).catch(() => null)
  assert.equal(record?.value ?? null, null, 'the rename wrote back the revoked device record')
})

// A rename sent while a grant of the same writer is still landing reads the role after it. Outside
// the writer order, the rename read the owner role before a grant downgraded it and granted it back
// after, so the downgrade was lost. The channel here lands each grant once the test lets it.
test('a renameWriter sent after a grantWriter keeps the role it granted', async () => {
  const writer = '34'.repeat(32)
  let role = 'owner'
  const gate = () => {
    let open
    const opened = new Promise((resolve) => {
      open = resolve
    })
    return { opened, open }
  }
  const grantEntered = gate()
  const grantGo = gate()
  const renameGo = gate()
  let grants = 0
  const ctx = {
    account: null,
    identity: { idVault: null, isVaultConfigured: () => false, isVaultLocked: () => false },
    channel: {
      listWriters: async () => [{ key: writer, role, alias: 'Phone', indexer: false }],
      grantWriter: async (key, opts) => {
        if (grants++ === 0) {
          grantEntered.open()
          await grantGo.opened
        } else {
          await renameGo.opened
        }
        role = opts.role
        return { granted: true, writer: key, role: opts.role, alias: opts.alias }
      }
    },
    update: () => {}
  }
  // Before the writer order, a grant went straight to the channel and a rename to renameDevice.
  const changes = devices.createWriterChanges?.(ctx) ?? {
    grantWriter: (key, opts) => ctx.channel.grantWriter(key, opts),
    renameWriter: (key, name) => devices.renameDevice(ctx, key, name)
  }

  const downgraded = changes.grantWriter(writer, { role: 'writer', alias: 'Phone' })
  await grantEntered.opened
  const renamed = changes.renameWriter(writer, 'TV')
  // A rename that does not wait reads the role here.
  await new Promise((resolve) => setTimeout(resolve, 100))
  grantGo.open()
  await downgraded
  renameGo.open()
  await renamed
  assert.equal(role, 'writer', 'the rename granted back the role the grant took away')
})
