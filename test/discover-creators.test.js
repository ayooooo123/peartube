import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { searchRumbleCreatorsViaUbit } from '../src/discover-creators.js'
import { createChromecastController } from '../src/cast-chromecast.js'
import { openPeerApi } from '../src/peer-api.js'

test('searchRumbleCreatorsViaUbit surfaces official Rumble creator via sort=views when channel search fails and default video search returns clippers', async () => {
  const seenUrls = []
  const ubitInfo = async url => {
    seenUrls.push(url)
    if (url.includes('/search/channel')) {
      throw new Error('Rumble search returned no videos for this query.')
    }
    if (url.endsWith('/c/nickfuentes')) {
      throw new Error('HTTP 410 fetching https://rumble.com/c/nickfuentes')
    }
    if (url.includes('/search/video') && url.includes('sort=views')) {
      return {
        entries: [
          { author: 'Steven Crowder', url: 'https://rumble.com/v1-crowder.html', thumbnail: 'https://cdn.example/1.jpg' },
          { author: 'FreshandFit', url: 'https://rumble.com/v2-fnf.html', thumbnail: 'https://cdn.example/2.jpg' },
          { author: 'Nicholas J. Fuentes', url: 'https://rumble.com/v3-nick.html', thumbnail: 'https://cdn.example/3.jpg' }
        ]
      }
    }
    if (url.includes('/search/video')) {
      return {
        entries: [
          { author: 'Nick Fuentes Updates', url: 'https://rumble.com/v4-updates.html', thumbnail: 'https://cdn.example/4.jpg' },
          { author: 'Colion Noir', url: 'https://rumble.com/v5-colion.html', thumbnail: 'https://cdn.example/5.jpg' },
          { author: 'TRUMP TV', url: 'https://rumble.com/v6-trump.html', thumbnail: 'https://cdn.example/6.jpg' }
        ]
      }
    }
    return null
  }

  const oembedMap = {
    'https://rumble.com/v1-crowder.html': { author_name: 'Steven Crowder', author_url: 'https://rumble.com/c/StevenCrowder' },
    'https://rumble.com/v2-fnf.html': { author_name: 'FreshandFit', author_url: 'https://rumble.com/c/freshandfit' },
    'https://rumble.com/v3-nick.html': { author_name: 'Nicholas J. Fuentes', author_url: 'https://rumble.com/c/nickjfuentes' },
    'https://rumble.com/v4-updates.html': { author_name: 'Nick Fuentes Updates', author_url: 'https://rumble.com/c/NickFuentesUpdates' },
    'https://rumble.com/v5-colion.html': { author_name: 'Colion Noir', author_url: 'https://rumble.com/c/ColionNoir' },
    'https://rumble.com/v6-trump.html': { author_name: 'TRUMP TV', author_url: 'https://rumble.com/c/c-7959538' }
  }

  const fetchBytes = async url => {
    const target = new URL(url).searchParams.get('url')
    const payload = oembedMap[target]
    if (!payload) return { status: 404, body: Buffer.from('') }
    return { status: 200, body: Buffer.from(JSON.stringify(payload)) }
  }

  const creators = await searchRumbleCreatorsViaUbit({
    query: 'nick fuentes',
    ubitInfo,
    fetchBytes,
    registerThumb: t => t
  })

  assert.ok(seenUrls.some(u => u.includes('sort=views')), 'should query Rumble most-viewed search')
  assert.ok(creators.length >= 1, 'should resolve at least one creator')
  assert.equal(creators[0].url, 'https://rumble.com/c/nickjfuentes')
  assert.equal(creators[0].name, 'Nicholas J. Fuentes')
  assert.equal(creators[0].handle, '@nickjfuentes')
})

test('createChromecastController.discover forwards explicit LAN hosts array from native NSD discovery', async () => {
  let receivedHosts = null
  const ctrl = createChromecastController({
    discoverFn: async ({ hosts = [] } = {}) => {
      receivedHosts = hosts
      return hosts.map(h => ({
        id: `cast-${h}`,
        name: 'Living Room TV',
        host: h,
        port: 8009,
        model: 'Chromecast',
        profile: { id: 'chromecast-2nd-gen', name: 'Chromecast (2nd gen)', maxHeight: 1080 },
        online: true
      }))
    }
  })
  const devs = await ctrl.discover({ timeoutMs: 500, hosts: ['192.168.1.50'] })
  assert.deepEqual(receivedHosts, ['192.168.1.50'])
  assert.equal(devs.length, 1)
  assert.equal(devs[0].name, 'Living Room TV')
  await ctrl.close()
})

test('openPeerApi mounts /v1/chromecast/devices so mobile and desktop worklets expose Chromecast discovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-peer-cc-'))
  const fakeNode = {
    status: () => ({ id: 'test', peers: 0 }),
    search: () => [],
    listSources: () => [],
    vaultStatus: () => ({ configured: false })
  }
  const peer = await openPeerApi({ node: fakeNode, storage: dir, preferredPort: 0 })
  try {
    assert.ok(peer.url, 'openPeerApi should bind loopback url')
    const res = await fetch(`${peer.url}/v1/chromecast/devices`)
    assert.equal(res.status, 200, 'embedded peer-api must mount /v1/chromecast/devices instead of 404')
    const json = await res.json()
    assert.ok(Array.isArray(json.devices), 'response must include devices array')
  } finally {
    await peer.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
