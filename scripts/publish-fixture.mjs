#!/usr/bin/env node
// Publishes one synthetic test title, for device checks, demos and tests. Use this instead of a plain createNode:
// the node runs with `fixture: true`, so every entry it writes is marked synthetic and a normal peer never lists it,
// and it joins only a test swarm. Its storage is a temp folder that is removed when it exits.
//
//   node scripts/publish-fixture.mjs --bootstrap <host:port,...|none> [--id imdb:tt9300001] [--title "Pin Test Film"]
//        [--mb 24] [--once]
//
// Prints one JSON line with the channel key and the published entry; then serves it until Ctrl-C (or exits: --once).
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { parseArgs } from 'node:util'
import { createNode } from '../src/index.js'

const { values: opts } = parseArgs({
  options: {
    bootstrap: { type: 'string' },
    id: { type: 'string', default: 'imdb:tt9300001' },
    title: { type: 'string', default: 'Pin Test Film' },
    mb: { type: 'string', default: '1' },
    once: { type: 'boolean', default: false }
  }
})
if (!opts.bootstrap)
  throw new Error(
    '--bootstrap is required: a test swarm (host:port,...) or "none"; never the public DHT.'
  )
const bootstrap = opts.bootstrap === 'none' ? [] : opts.bootstrap.split(',').map((s) => s.trim())

const storage = mkdtempSync(join(tmpdir(), 'peartube-fixture-'))
const node = await createNode({ storage, bootstrap, fixture: true, streamServer: false })
const stop = async () => {
  await node.close()
  rmSync(storage, { recursive: true, force: true })
}
try {
  const bytes = randomBytes(Math.round(Number(opts.mb) * 1024 * 1024))
  await node.publish({ id: opts.id, title: opts.title }, Readable.from([bytes]))
  const entry = (await node.publicEntries()).find((e) => e.id === opts.id)
  console.log(JSON.stringify({ channel: node.status().channel, entry }))
} catch (err) {
  await stop()
  throw err
}
if (opts.once) await stop()
else process.once('SIGINT', () => stop().then(() => process.exit(130)))
