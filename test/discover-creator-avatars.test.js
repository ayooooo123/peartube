import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDiscover } from '../src/discover.js'

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d
])
const CHANNEL_ID = 'UCsyntheticChannel123456'
const AVATAR_URL = 'https://yt3.googleusercontent.com/synthetic-avatar=s88-c-k-c0x00ffffff-no-rj'

function createFixtureDiscover(dir, requestedUrls, html) {
  return createDiscover({
    storage: dir,
    fetchBytes: async (url) => {
      requestedUrls.push(url)
      if (url === AVATAR_URL) {
        return { status: 200, headers: { 'content-type': 'image/png' }, body: PNG_BYTES }
      }
      if (url === `https://www.youtube.com/channel/${CHANNEL_ID}`) {
        return { status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(html) }
      }
      return { status: 404, headers: {}, body: Buffer.alloc(0) }
    }
  })
}

test('following a YouTube channel URL resolves and persists its avatar', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peartube-creator-avatar-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const requestedUrls = []
  const html = `<!doctype html><html><head>
<link rel="canonical" href="https://www.youtube.com/channel/${CHANNEL_ID}">
<meta property="og:title" content="Synthetic Channel">
<meta property="og:image" content="${AVATAR_URL}">
</head></html>`
  const discover = createFixtureDiscover(dir, requestedUrls, html)

  const followed = await discover.followCreator({
    url: `https://www.youtube.com/channel/${CHANNEL_ID}`,
    name: 'Synthetic Channel'
  })
  assert.match(followed.creator.avatar, /^\/v1\/discover\/thumb\/[0-9a-f]{20}$/)
  assert.equal(followed.creator.avatarUrl, AVATAR_URL)

  const token = followed.creator.avatar.slice('/v1/discover/thumb/'.length)
  const pic = await discover.thumb(token)
  assert.ok(pic, 'expected the avatar token to serve image bytes')
  assert.equal(pic.type, 'image/png')
  assert.ok(requestedUrls.includes(AVATAR_URL))

  const reloaded = createFixtureDiscover(dir, [], html)
  const listed = reloaded.listCreators().creators
  assert.equal(listed.length, 1)
  assert.equal(listed[0].avatarUrl, AVATAR_URL)
  assert.match(listed[0].avatar, /^\/v1\/discover\/thumb\/[0-9a-f]{20}$/)
})

test('an explicit follow payload keeps its avatar URL and normalizes protocol-relative URLs', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peartube-creator-avatar-payload-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const requestedUrls = []
  const discover = createFixtureDiscover(dir, requestedUrls, '')
  const avatar = '//yt3.googleusercontent.com/synthetic-avatar=s88-c-k-c0x00ffffff-no-rj'

  const followed = await discover.followCreator({
    source: 'youtube',
    channelId: CHANNEL_ID,
    url: `https://www.youtube.com/channel/${CHANNEL_ID}`,
    name: 'Synthetic Channel',
    avatarUrl: avatar
  })
  assert.equal(followed.creator.avatarUrl, AVATAR_URL)
  assert.equal(followed.creators[0].avatarUrl, AVATAR_URL)
  assert.match(followed.creator.avatar, /^\/v1\/discover\/thumb\/[0-9a-f]{20}$/)
})

test('a channel without any avatar keeps the monogram fallback empty', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peartube-creator-avatar-none-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const requestedUrls = []
  const html = `<!doctype html><html><head>
<link rel="canonical" href="https://www.youtube.com/channel/${CHANNEL_ID}">
<meta property="og:title" content="Synthetic Channel">
</head></html>`
  const discover = createFixtureDiscover(dir, requestedUrls, html)

  const followed = await discover.followCreator({
    url: `https://www.youtube.com/channel/${CHANNEL_ID}`,
    name: 'Synthetic Channel'
  })
  assert.equal(followed.creator.avatar, '')
  assert.equal(followed.creator.avatarUrl, '')
})
