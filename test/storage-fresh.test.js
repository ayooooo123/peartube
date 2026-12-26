import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStorage } from '../src/node/storage.js'
import { openCorestore } from '../src/node/corestore-open.js'

// The freshness answer may only ever move the result toward keeping. A delete needs positive, provable evidence that
// nothing references the data, and "I created this directory" is provable: mkdir is atomic and returns EEXIST. A flag
// read from a check that ran before the open is not, because a second opener can create the store in between.
function ctxFor(dir) {
  return {
    opts: { storage: dir, worklet: true, suspendable: true },
    undo: [],
    life: { closing: false }
  }
}

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'peartube-fresh-'))
}

test('a fresh store is this opener’s own creation before the store is opened', async () => {
  const root = tempRoot()
  const dir = join(root, 'storage')
  try {
    let existsAtOpen = null
    const opened = await createStorage(ctxFor(dir), {
      open: async (csDir, opts, o) => {
        existsAtOpen = existsSync(csDir)
        return openCorestore(csDir, opts, o)
      }
    })
    assert.equal(opened.isNew, true, 'a store this opener created reads as fresh')
    assert.equal(existsAtOpen, true, 'the creation happens before the open, not after it')
    await opened.store.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a store that already exists is never fresh, whoever created it', async () => {
  const root = tempRoot()
  const dir = join(root, 'storage')
  try {
    const first = await createStorage(ctxFor(dir))
    await first.store.close()
    const second = await createStorage(ctxFor(dir))
    assert.equal(second.isNew, false, 'a store another opener created is not fresh')
    await second.store.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
