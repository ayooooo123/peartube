import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDiscover } from '../src/discover.js'

const PNG_HEADER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d
])

test('discover normalizes protocol-relative YouTube avatar URLs and serves thumb bytes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peartube-discover-thumb-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const requestedUrls = []
  const discover = createDiscover({
    storage: dir,
    fetchBytes: async (url) => {
      requestedUrls.push(url)
      return {
        status: 200,
        headers: { 'content-type': 'image/png' },
        body: PNG_HEADER
      }
    }
  })

  const { creator } = await discover.followCreator({
    source: 'youtube',
    channelId: 'UCabcdefghijklmnopqrstuv',
    url: 'https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv',
    name: 'Test Creator',
    avatarUrl: '//yt3.ggpht.com/ytc/avatar=s88-c-k-c0x00ffffff-no-rj'
  })

  assert.match(
    creator.avatar,
    /^\/v1\/discover\/thumb\/[a-f0-9]{20}$/,
    `expected proxied thumb path for protocol-relative avatar, got: ${creator.avatar}`
  )

  const token = creator.avatar.slice('/v1/discover/thumb/'.length)
  const pic = await discover.thumb(token)
  assert.ok(pic, 'expected thumb bytes to resolve')
  assert.equal(pic.type, 'image/png')
  assert.deepEqual(requestedUrls, ['https://yt3.ggpht.com/ytc/avatar=s88-c-k-c0x00ffffff-no-rj'])
})
