import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { handleLegacyArtRequest } from '../src/meta-http.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const POSTER_HASH = '1'.repeat(64)
const LOGO_HASH = '3'.repeat(64)

function mockRes () {
  return {
    status: 0,
    headers: {},
    body: null,
    writeHead (status, headers = {}) {
      this.status = status
      this.headers = headers
    },
    end (body = null) {
      this.body = body
    }
  }
}

test('GET /v1/logo/:tt redirects to clearnet ClearLogo URL when available', async () => {
  const res = mockRes()
  const handled = await handleLegacyArtRequest(
    { method: 'GET' },
    res,
    new URL('http://127.0.0.1:8174/v1/logo/tt0133093'),
    {
      node: null,
      logoUrl: async tt => `https://images.metahub.space/logo/medium/${tt}/img`,
      p2pOnlyMetadata: () => false
    },
    { 'access-control-allow-origin': '*' }
  )
  assert.equal(handled, true)
  assert.equal(res.status, 302)
  assert.equal(res.headers.location, 'https://images.metahub.space/logo/medium/tt0133093/img')
})

test('GET /v1/logo/:tt never falls back to posterHash when logo is absent', async () => {
  const res = mockRes()
  const handled = await handleLegacyArtRequest(
    { method: 'GET' },
    res,
    new URL('http://127.0.0.1:8174/v1/logo/tt0133093'),
    {
      node: {
        privateRouting: false,
        meta: {
          async getCard () {
            return { id: 'imdb:tt0133093', posterHash: POSTER_HASH, backdropHash: '' }
          }
        }
      },
      logoUrl: async () => null,
      p2pOnlyMetadata: () => false
    },
    {}
  )
  assert.equal(handled, true)
  assert.equal(res.status, 404)
  assert.equal(res.headers.location, undefined)
})

test('GET /v1/logo/:tt serves the P2P logo bytes when the metadata card has a logoHash', async () => {
  const logoBytes = Buffer.from('logo-webp')
  const res = mockRes()
  const handled = await handleLegacyArtRequest(
    { method: 'GET' },
    res,
    new URL('http://127.0.0.1:8174/v1/logo/tt0133093'),
    {
      node: {
        privateRouting: true,
        meta: {
          async getCard () {
            return { id: 'imdb:tt0133093', posterHash: POSTER_HASH, logoHash: LOGO_HASH }
          },
          async getArt (hash) {
            return hash === LOGO_HASH ? { bytes: logoBytes, mime: 'image/webp' } : null
          }
        }
      },
      logoUrl: async () => 'https://images.metahub.space/logo/medium/tt0133093/img',
      p2pOnlyMetadata: () => true
    },
    {}
  )
  assert.equal(handled, true)
  assert.equal(res.status, 200)
  assert.equal(res.headers.etag, `"${LOGO_HASH}"`)
  assert.deepEqual(res.body, logoBytes)
})

test('GET /v1/logo/:tt returns 404 when privateRouting or p2pOnlyMetadata blocks clearnet', async () => {
  for (const state of [
    { node: { privateRouting: true }, logoUrl: async () => 'https://images.metahub.space/logo/medium/tt0133093/img' },
    { node: { privateRouting: false }, p2pOnlyMetadata: () => true, logoUrl: async () => 'https://images.metahub.space/logo/medium/tt0133093/img' }
  ]) {
    const res = mockRes()
    const handled = await handleLegacyArtRequest(
      { method: 'GET' },
      res,
      new URL('http://127.0.0.1:8174/v1/logo/tt0133093'),
      state,
      {}
    )
    assert.equal(handled, true)
    assert.equal(res.status, 404)
  }
})

test('shared design tokens and UI contract stay synced across all surfaces', () => {
  const scriptPath = join(ROOT, 'scripts/gen-tokens.mjs')
  assert.equal(existsSync(scriptPath), true, 'scripts/gen-tokens.mjs must exist')
  const out = execFileSync(process.execPath, [scriptPath, '--check'], {
    cwd: ROOT,
    encoding: 'utf8'
  })
  assert.match(out, /tokens:check ok/)
})
