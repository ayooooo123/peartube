import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import b4a from 'b4a'
import { createDiscover } from '../src/discover.js'
import { createDiscoverChannel } from '../src/discover-video-channel.js'
import {
  searchOdyseeCreators,
  searchPeertubeCreators,
  searchRumbleCreatorsViaUbit
} from '../src/discover-creators.js'
import { searchYoutubeInnerTube } from '../src/discover-channels.js'
import * as discoverStore from '../src/discover-store.js'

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

test('creator avatar normalizer rejects loopback and own-proxy URLs', () => {
  const normalize = discoverStore.normalizeCreatorAvatarUrl
  assert.equal(typeof normalize, 'function', 'discover-store exports normalizeCreatorAvatarUrl')
  assert.equal(
    normalize('https://img.example.test/avatar.jpg'),
    'https://img.example.test/avatar.jpg'
  )
  assert.equal(normalize('//img.example.test/avatar.jpg'), 'https://img.example.test/avatar.jpg')
  for (const raw of [
    '/v1/discover/thumb/0123456789abcdef0123',
    'http://127.0.0.1:8174/v1/discover/thumb/0123456789abcdef0123',
    'http://127.5.5.5/v1/discover/thumb/0123456789abcdef0123',
    'http://localhost:8174/v1/discover/thumb/0123456789abcdef0123',
    'http://[::1]:8174/v1/discover/thumb/0123456789abcdef0123',
    'http://[::ffff:127.0.0.1]/v1/discover/thumb/0123456789abcdef0123',
    'http://peartube.ipc/v1/discover/thumb/0123456789abcdef0123',
    'http://0.0.0.0/v1/discover/thumb/0123456789abcdef0123'
  ]) {
    assert.equal(normalize(raw), '', `loopback or local proxy URL is dropped: ${raw}`)
  }
})

test('following a resolved creator drops a loopback payload avatar and reads the page avatar', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peartube-creator-avatar-loopback-'))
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
    name: 'Synthetic Channel',
    avatarUrl: 'http://127.0.0.1:8174/v1/discover/thumb/0123456789abcdef0123'
  })
  assert.equal(followed.creator.avatarUrl, AVATAR_URL)
  assert.ok(
    requestedUrls.includes(`https://www.youtube.com/channel/${CHANNEL_ID}`),
    'rejected loopback avatar does not suppress channel-page resolution'
  )
})

test('following a resolved YouTube channel keeps the payload avatar and skips the page fetch', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peartube-creator-avatar-payload-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const payloadAvatar = 'https://yt3.googleusercontent.com/payload-avatar=s88'
  const requestedUrls = []
  const discover = createDiscover({
    storage: dir,
    fetchBytes: async (url) => {
      requestedUrls.push(String(url))
      throw new Error('channel page should not be fetched')
    }
  })
  const followed = await discover.followCreator({
    url: `https://www.youtube.com/channel/${CHANNEL_ID}`,
    name: 'Synthetic Channel',
    avatarUrl: payloadAvatar
  })
  assert.equal(followed.creator.avatarUrl, payloadAvatar)
  assert.deepEqual(requestedUrls, [])
})

test('following a resolved non-YouTube creator falls back to the payload avatar', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peartube-creator-avatar-fallback-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const payloadAvatar = 'https://cdn.example.test/rumble-payload.jpg'
  const discover = createDiscover({
    storage: dir,
    ubitInfo: async () => null,
    fetchBytes: async () => ({ status: 404, headers: {}, body: Buffer.alloc(0) })
  })
  const followed = await discover.followCreator({
    url: 'https://rumble.com/c/synthetic-channel',
    name: 'Synthetic Rumble',
    avatarUrl: payloadAvatar
  })
  assert.equal(followed.creator.avatarUrl, payloadAvatar)
})

test('following a YouTube handle fails when the channel page fetch errors', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peartube-creator-avatar-error-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const discover = createDiscover({
    storage: dir,
    fetchBytes: async () => {
      throw new Error('synthetic channel page failure')
    }
  })
  await assert.rejects(
    () => discover.followCreator({ url: 'https://www.youtube.com/@synthetic', name: 'Synthetic' }),
    /synthetic channel page failure/
  )
})

test('following a known YouTube channel tolerates a channel-page fetch error', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peartube-creator-avatar-known-error-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const requestedUrls = []
  const discover = createDiscover({
    storage: dir,
    fetchBytes: async (url) => {
      requestedUrls.push(String(url))
      throw new Error('synthetic channel page failure')
    }
  })
  const followed = await discover.followCreator({
    url: `https://www.youtube.com/channel/${CHANNEL_ID}`,
    name: 'Synthetic Channel'
  })
  assert.equal(followed.creator.channelId, CHANNEL_ID)
  assert.equal(followed.creator.avatarUrl, '')
  assert.ok(requestedUrls.some((url) => url.includes(`/channel/${CHANNEL_ID}`)))
})

test('YouTube channel search preserves the raw avatar URL', async () => {
  const rawAvatar = '//yt3.googleusercontent.com/synthetic-channel=s88'
  const fetchBytes = async (url) => {
    assert.match(String(url), /\/youtubei\/v1\/search\b/)
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: b4a.from(
        JSON.stringify({
          contents: {
            twoColumnSearchResultsRenderer: {
              primaryContents: {
                sectionListRenderer: {
                  contents: [
                    {
                      itemSectionRenderer: {
                        contents: [
                          {
                            channelRenderer: {
                              channelId: CHANNEL_ID,
                              title: { simpleText: 'Synthetic Channel' },
                              navigationEndpoint: {
                                browseEndpoint: { canonicalBaseUrl: '/@synthetic' }
                              },
                              thumbnail: { thumbnails: [{ url: rawAvatar }] }
                            }
                          }
                        ]
                      }
                    }
                  ]
                }
              }
            }
          }
        })
      )
    }
  }
  const result = await searchYoutubeInnerTube('synthetic', fetchBytes, (url) => `thumb:${url}`)
  assert.equal(result.creators.length, 1)
  assert.equal(
    result.creators[0].avatarUrl,
    'https://yt3.googleusercontent.com/synthetic-channel=s88'
  )
})

test('Rumble channel search preserves the raw avatar URL', async () => {
  const rawAvatar = '//cdn.example.test/rumble-channel.jpg'
  const creators = await searchRumbleCreatorsViaUbit({
    query: 'synthetic',
    siteOrigin: 'https://rumble.com',
    registerThumb: (url) => `thumb:${url}`,
    ubitInfo: async (url) => {
      if (String(url).includes('/search/channel')) {
        return {
          entries: [
            {
              id: 'c/synthetic',
              url: 'https://rumble.com/c/synthetic',
              author: 'Synthetic Rumble',
              title: 'Synthetic Rumble',
              thumbnail: rawAvatar
            }
          ]
        }
      }
      return null
    }
  })
  assert.equal(creators.length, 1)
  assert.equal(creators[0].avatarUrl, 'https://cdn.example.test/rumble-channel.jpg')
})

test('Rumble direct channel answers preserve the raw avatar URL', async () => {
  const creators = await searchRumbleCreatorsViaUbit({
    query: 'synthetic',
    siteOrigin: 'https://rumble.com',
    registerThumb: (url) => `thumb:${url}`,
    ubitInfo: async (url) => {
      if (String(url) === 'https://rumble.com/c/synthetic') {
        return {
          title: 'Synthetic Rumble',
          thumbnail: 'https://cdn.example.test/rumble-direct.jpg',
          entries: [{ author: 'Synthetic Rumble', url: 'https://rumble.com/v1.html' }]
        }
      }
      return null
    }
  })
  assert.equal(creators.length, 1)
  assert.equal(creators[0].id, 'rumble:c/synthetic')
  assert.equal(creators[0].avatarUrl, 'https://cdn.example.test/rumble-direct.jpg')
})

test('Rumble oEmbed creator resolution preserves the raw avatar URL', async () => {
  const video = { author: 'Synthetic Oembed', url: 'https://rumble.com/v-synthetic.html' }
  const creators = await searchRumbleCreatorsViaUbit({
    query: 'synthetic',
    siteOrigin: 'https://rumble.com',
    registerThumb: (url) => `thumb:${url}`,
    ubitInfo: async (url) => {
      if (String(url).includes('/search/video') && String(url).includes('sort=views')) {
        return { entries: [video] }
      }
      return null
    },
    fetchBytes: async (url) => {
      if (String(url).includes('/api/Media/oembed.json')) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: b4a.from(
            JSON.stringify({
              author_url: 'https://rumble.com/c/synthetic-oembed',
              author_name: 'Synthetic Oembed',
              thumbnail_url: 'https://cdn.example.test/rumble-oembed.jpg'
            })
          )
        }
      }
      return { status: 404, headers: {}, body: b4a.from('') }
    }
  })
  assert.equal(creators.length, 1)
  assert.equal(creators[0].id, 'rumble:c/synthetic-oembed')
  assert.equal(creators[0].avatarUrl, 'https://cdn.example.test/rumble-oembed.jpg')
})

test('Rumble ubit probe preserves the raw avatar URL', async () => {
  const video = {
    author: 'Probe Author',
    url: 'https://rumble.com/v-probe.html',
    thumbnail: 'https://cdn.example.test/rumble-video.jpg'
  }
  const creators = await searchRumbleCreatorsViaUbit({
    query: 'probe',
    siteOrigin: 'https://rumble.com',
    registerThumb: (url) => `thumb:${url}`,
    ubitInfo: async (url) => {
      if (String(url).includes('/search/video') && String(url).includes('sort=views')) {
        return { entries: [video] }
      }
      if (String(url) === 'https://rumble.com/c/ProbeAuthor') {
        return {
          thumbnail: 'https://cdn.example.test/rumble-probe.jpg',
          entries: [{ author: 'Probe Author' }]
        }
      }
      return null
    },
    fetchBytes: async () => ({ status: 404, headers: {}, body: b4a.from('') })
  })
  assert.equal(creators.length, 1)
  assert.equal(creators[0].id, 'rumble:c/probeauthor')
  assert.equal(creators[0].avatarUrl, 'https://cdn.example.test/rumble-probe.jpg')
})

test('Odysee channel search preserves the raw avatar URL', async () => {
  const fetchBytes = async (url, opts = {}) => {
    if (String(url).includes('/search')) {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: b4a.from(JSON.stringify([{ name: 'synthetic', claimId: 'abc123' }]))
      }
    }
    assert.equal(opts.method, 'POST')
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: b4a.from(
        JSON.stringify({
          result: {
            'lbry://synthetic#abc123': {
              claim_id: 'abc123',
              name: 'synthetic',
              value: {
                title: 'Synthetic Odysee',
                thumbnail: { url: 'https://cdn.example.test/odysee.jpg' }
              }
            }
          }
        })
      )
    }
  }
  const creators = await searchOdyseeCreators('synthetic', fetchBytes, (url) => `thumb:${url}`)
  assert.equal(creators.length, 1)
  assert.equal(creators[0].avatarUrl, 'https://cdn.example.test/odysee.jpg')
})

test('PeerTube channel search preserves the raw avatar URL', async () => {
  const fetchBytes = async () => ({
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: b4a.from(
      JSON.stringify({
        data: [
          {
            name: 'synthetic',
            host: 'video.example.test',
            url: 'https://video.example.test/c/synthetic',
            displayName: 'Synthetic PeerTube',
            avatar: { url: 'https://cdn.example.test/peertube.jpg' },
            followersCount: 12
          },
          {
            name: 'synthetic2',
            host: 'video.example.test',
            url: 'https://video.example.test/c/synthetic2',
            displayName: 'Synthetic PeerTube 2',
            avatars: [{ url: 'https://cdn.example.test/peertube2.jpg' }]
          }
        ]
      })
    )
  })
  const creators = await searchPeertubeCreators('synthetic', fetchBytes, (url) => `thumb:${url}`)
  assert.equal(creators.length, 2)
  assert.equal(creators[0].avatarUrl, 'https://cdn.example.test/peertube.jpg')
  assert.equal(creators[1].avatarUrl, 'https://cdn.example.test/peertube2.jpg')
})

test('channel response carries the raw avatar URL', async () => {
  const channel = createDiscoverChannel({
    fetchBytes: async () => ({ status: 404, headers: {}, body: b4a.from('') }),
    registerThumb: (url) => `thumb:${url}`,
    getEntries: () => [],
    getFollowedCreators: () => [],
    fetchCreatorItems: async () => [],
    resolveYoutubeCreator: async () => ({
      id: `youtube:${CHANNEL_ID}`,
      source: 'youtube',
      handle: '@synthetic',
      name: 'Synthetic Channel',
      url: `https://www.youtube.com/channel/${CHANNEL_ID}`,
      channelId: CHANNEL_ID,
      avatarUrl: AVATAR_URL
    }),
    resolveRumbleCreator: async () => {
      throw new Error('unused')
    },
    resolveSoundcloudCreator: async () => {
      throw new Error('unused')
    },
    youtubeApiBase: 'https://www.youtube.com',
    odyseeApiBase: 'https://api.na-backend.odysee.com/api/v1/proxy',
    rumbleSiteOrigin: 'https://rumble.com',
    isFollowed: () => false
  })
  const result = await channel.channel({
    url: `https://www.youtube.com/channel/${CHANNEL_ID}`,
    source: 'youtube'
  })
  assert.equal(result.creator.avatarUrl, AVATAR_URL)
  assert.equal(result.creator.avatar, `thumb:${AVATAR_URL}`)
})

test('YouTube watch creator normalizes the next metadata avatar URL', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peartube-creator-avatar-watch-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const videoId = 'SynthVid123'
  let avatar = 'https://yt3.googleusercontent.com/synthetic-watch-avatar=s88'
  const fetchBytes = async (url) => {
    if (String(url).includes('/youtubei/v1/player')) {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: b4a.from(
          JSON.stringify({
            playabilityStatus: { status: 'OK' },
            videoDetails: {
              videoId,
              title: 'Synthetic watch video',
              author: 'Synthetic Creator',
              channelId: CHANNEL_ID,
              lengthSeconds: '60'
            },
            streamingData: {
              formats: [
                {
                  itag: 18,
                  height: 360,
                  url: 'https://cdn.example.test/v.mp4',
                  contentLength: '100',
                  mimeType: 'video/mp4'
                }
              ]
            }
          })
        )
      }
    }
    if (String(url).includes('/youtubei/v1/next')) {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: b4a.from(
          JSON.stringify({
            contents: {
              twoColumnWatchNextResults: {
                results: {
                  results: {
                    contents: [
                      {
                        videoSecondaryInfoRenderer: {
                          owner: {
                            videoOwnerRenderer: {
                              thumbnail: { thumbnails: [{ url: avatar }] },
                              subscriberCountText: { simpleText: '12 subscribers' }
                            }
                          }
                        }
                      }
                    ]
                  }
                },
                secondaryResults: { secondaryResults: { results: [] } }
              }
            }
          })
        )
      }
    }
    return { status: 404, headers: {}, body: b4a.from('') }
  }
  const discover = createDiscover({ storage: dir, fetchBytes, allowPrivateUrls: true })
  const watched = await discover.watch({ url: `https://www.youtube.com/watch?v=${videoId}` })
  assert.equal(watched.creator.avatarUrl, avatar)
  avatar = 'http://127.0.0.1:8174/v1/discover/thumb/0123456789abcdef0123'
  const loopback = await discover.watch({ url: `https://www.youtube.com/watch?v=${videoId}` })
  assert.equal(loopback.creator.avatarUrl, '')
  assert.equal(loopback.creator.avatar, '')
})
