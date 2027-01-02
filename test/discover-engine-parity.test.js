import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import b4a from 'b4a'
import { createDiscover } from '../src/discover.js'
import { isAllowedImageUrl } from '../src/discover-art-urls.js'
import {
  isSpellingCorrection,
  normalizeMbUuid,
  primaryArtist,
  stripAlbumEditionTags
} from '../src/discover-art-meta.js'
import { createApi } from '../src/http.js'
import { createPeerCommands } from '../src/peer-commands.js'
import { closeHttpServer, listenHttp } from './helpers/common.mjs'

async function reqJson(port, method, path, body = null) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    ...(body ? { body: JSON.stringify(body) } : {})
  })
  const text = await res.text()
  return { status: res.status, data: text ? JSON.parse(text) : null }
}

const jsonReply = (obj, status = 200) => ({
  status,
  headers: { 'content-type': 'application/json' },
  body: b4a.from(JSON.stringify(obj))
})

test('pure discovery helpers normalize artists, edition tags, MB UUIDs, spelling, and image hosts', () => {
  assert.equal(primaryArtist('Daft Punk feat. Pharrell Williams'), 'Daft Punk')
  assert.equal(stripAlbumEditionTags('OK Computer (Deluxe Edition) [Remastered]'), 'OK Computer')
  const mb = normalizeMbUuid('mb:0123456789abcdef0123456789abcdef')
  assert.deepEqual(mb, {
    hex32: '0123456789abcdef0123456789abcdef',
    hyphenated: '01234567-89ab-cdef-0123-456789abcdef'
  })
  assert.equal(isSpellingCorrection('radiohed', 'radiohead'), true)
  assert.equal(isSpellingCorrection('radiohead', 'radiohead live'), false)
  assert.equal(isAllowedImageUrl('https://is1-ssl.mzstatic.com/image/thumb/a.jpg'), true)
  assert.equal(isAllowedImageUrl('https://evil.example.com/a.jpg'), false)
})

test('HTTP and HRPC Priority 1 discovery/art/music/YTM/audio endpoints enforce P2P-first and privacy fail-closed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-discover-parity-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const outbound = []
  const fetchBytes = async (url, opts = {}) => {
    outbound.push({ url, method: opts.method || 'GET', body: opts.body || null })
    if (url.includes('itunes.apple.com/search')) {
      if (url.includes('entity=album')) {
        return jsonReply({
          results: [
            {
              artistName: 'Radiohead',
              collectionName: 'In Rainbows',
              releaseDate: '2007-10-10T07:00:00Z',
              artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/100x100bb.jpg'
            }
          ]
        })
      }
      return jsonReply({
        results: [
          {
            trackId: 101,
            trackName: 'Weird Fishes/Arpeggi',
            artistName: 'Radiohead',
            collectionName: 'In Rainbows',
            primaryGenreName: 'Alternative',
            releaseDate: '2007-10-10T07:00:00Z',
            trackTimeMillis: 318000,
            trackNumber: 4,
            artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/100x100bb.jpg',
            previewUrl: 'https://audio-ssl.itunes.apple.com/p.m4a'
          }
        ]
      })
    }
    if (url.includes('api.deezer.com/album/999')) {
      return jsonReply({
        id: 999,
        cover_big: 'https://e-cdns-images.dzcdn.net/images/cover/abc/500x500.jpg'
      })
    }
    if (url.includes('api.deezer.com/search/track')) {
      return jsonReply({
        data: [
          {
            id: 555,
            title: 'Everything In Its Right Place',
            duration: 251,
            artist: { name: 'Radiohead' },
            album: {
              id: 888,
              title: 'Kid A',
              cover_big: 'https://e-cdns-images.dzcdn.net/images/cover/kida/500x500.jpg'
            }
          }
        ]
      })
    }
    if (url.includes('suggestqueries.google.com/complete/search')) {
      return jsonReply(['radiohed', ['radiohead', 'radiohead creep']])
    }
    if (url.includes('en.wikipedia.org/api/rest_v1/page/summary/Keanu_Reeves')) {
      return jsonReply({
        title: 'Keanu Reeves',
        thumbnail: { source: 'https://upload.wikimedia.org/wikipedia/commons/keanu.jpg' }
      })
    }
    if (url.includes('en.wikipedia.org/api/rest_v1/page/summary/Untrusted_Host')) {
      return jsonReply({
        title: 'Untrusted',
        thumbnail: { source: 'https://evil.example.com/bad.jpg' }
      })
    }
    if (url.includes('www.youtube.com/youtubei/v1/search')) {
      return jsonReply({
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
                            channelId: 'UC1234567890123456789012',
                            title: { simpleText: 'Veritasium' },
                            subscriberCountText: { simpleText: '16M subscribers' },
                            navigationEndpoint: {
                              browseEndpoint: { canonicalBaseUrl: '/@veritasium' }
                            },
                            thumbnail: { thumbnails: [{ url: 'https://yt3.ggpht.com/avatar.jpg' }] }
                          }
                        },
                        {
                          videoRenderer: {
                            videoId: 'dQw4w9WgXcQ',
                            title: { simpleText: 'Radiohead - Weird Fishes Official Audio' },
                            lengthText: { simpleText: '5:18' },
                            ownerText: { runs: [{ text: 'Radiohead' }] },
                            thumbnail: {
                              thumbnails: [
                                { url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' }
                              ]
                            }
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
    }
    if (url.includes('www.youtube.com/youtubei/v1/navigation/resolve_url')) {
      return jsonReply({ endpoint: { browseEndpoint: { browseId: 'UC1234567890123456789012' } } })
    }
    if (url.includes('music.youtube.com/youtubei/v1/search')) {
      return jsonReply({
        contents: {
          musicResponsiveListItemRenderer: {
            navigationEndpoint: { browseEndpoint: { browseId: 'UCartist1234567890123456' } },
            flexColumns: [
              {
                musicResponsiveListItemFlexColumnRenderer: {
                  text: { runs: [{ text: 'Radiohead' }] }
                }
              },
              {
                musicResponsiveListItemFlexColumnRenderer: {
                  text: { runs: [{ text: '4.1M subscribers' }] }
                }
              }
            ],
            thumbnail: {
              musicThumbnailRenderer: {
                thumbnail: { thumbnails: [{ url: 'https://lh3.googleusercontent.com/a=w60-h60' }] }
              }
            }
          },
          extra: [
            {
              musicResponsiveListItemRenderer: {
                playlistItemData: { videoId: 'AbCdEf12345' },
                flexColumns: [
                  {
                    musicResponsiveListItemFlexColumnRenderer: {
                      text: { runs: [{ text: 'Nude' }] }
                    }
                  },
                  {
                    musicResponsiveListItemFlexColumnRenderer: {
                      text: {
                        runs: [
                          {
                            text: 'Radiohead',
                            navigationEndpoint: {
                              browseEndpoint: { browseId: 'UCartist1234567890123456' }
                            }
                          },
                          { text: ' • ' },
                          {
                            text: 'In Rainbows',
                            navigationEndpoint: { browseEndpoint: { browseId: 'MPREb_inrainbows' } }
                          },
                          { text: ' • ' },
                          { text: '4:15' }
                        ]
                      }
                    }
                  }
                ],
                thumbnail: {
                  musicThumbnailRenderer: {
                    thumbnail: {
                      thumbnails: [{ url: 'https://lh3.googleusercontent.com/s=w60-h60' }]
                    }
                  }
                }
              }
            },
            {
              musicResponsiveListItemRenderer: {
                navigationEndpoint: { browseEndpoint: { browseId: 'MPREb_inrainbows' } },
                flexColumns: [
                  {
                    musicResponsiveListItemFlexColumnRenderer: {
                      text: { runs: [{ text: 'In Rainbows' }] }
                    }
                  },
                  {
                    musicResponsiveListItemFlexColumnRenderer: {
                      text: { runs: [{ text: 'Album • Radiohead • 2007' }] }
                    }
                  }
                ],
                thumbnail: {
                  musicThumbnailRenderer: {
                    thumbnail: {
                      thumbnails: [{ url: 'https://lh3.googleusercontent.com/al=w60-h60' }]
                    }
                  }
                }
              }
            }
          ]
        }
      })
    }
    if (url.includes('music.youtube.com/youtubei/v1/browse')) {
      const parsedBody = JSON.parse(opts.body || '{}')
      if (parsedBody.browseId === 'MPREb_inrainbows') {
        return jsonReply({
          header: {
            musicDetailHeaderRenderer: {
              title: { runs: [{ text: 'In Rainbows' }] },
              straplineTextOne: {
                runs: [
                  {
                    text: 'Radiohead',
                    navigationEndpoint: { browseEndpoint: { browseId: 'UCartist1234567890123456' } }
                  }
                ]
              },
              subtitle: { runs: [{ text: 'Album • 2007' }] },
              thumbnail: {
                musicThumbnailRenderer: {
                  thumbnail: {
                    thumbnails: [{ url: 'https://lh3.googleusercontent.com/al=w60-h60' }]
                  }
                }
              }
            }
          },
          tracks: [
            {
              musicResponsiveListItemRenderer: {
                playlistItemData: { videoId: 'AbCdEf12345' },
                flexColumns: [
                  {
                    musicResponsiveListItemFlexColumnRenderer: {
                      text: { runs: [{ text: 'Nude' }] }
                    }
                  },
                  {
                    musicResponsiveListItemFlexColumnRenderer: {
                      text: { runs: [{ text: '4:15' }] }
                    }
                  }
                ]
              }
            }
          ]
        })
      }
      return jsonReply({
        header: {
          musicImmersiveHeaderRenderer: {
            title: { runs: [{ text: 'Radiohead' }] },
            description: { runs: [{ text: 'English rock band' }] },
            monthlyListenerCount: { runs: [{ text: '28M monthly listeners' }] },
            startRadioButton: {
              buttonRenderer: {
                navigationEndpoint: {
                  watchEndpoint: { playlistId: 'RDEM123', videoId: 'AbCdEf12345' }
                }
              }
            },
            thumbnail: {
              musicThumbnailRenderer: {
                thumbnail: { thumbnails: [{ url: 'https://lh3.googleusercontent.com/a=w60-h60' }] }
              }
            }
          }
        },
        songs: [
          {
            musicResponsiveListItemRenderer: {
              playlistItemData: { videoId: 'AbCdEf12345' },
              flexColumns: [
                {
                  musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Nude' }] } }
                },
                {
                  musicResponsiveListItemFlexColumnRenderer: {
                    text: { runs: [{ text: 'Radiohead • 4:15' }] }
                  }
                }
              ]
            }
          }
        ]
      })
    }
    if (url.includes('music.youtube.com/youtubei/v1/next')) {
      return jsonReply({
        items: [
          {
            playlistPanelVideoRenderer: {
              videoId: 'ZyXwVu98765',
              title: { runs: [{ text: 'Reckoner' }] },
              lengthText: { runs: [{ text: '4:50' }] },
              shortBylineText: { runs: [{ text: 'Radiohead' }] },
              longBylineText: {
                runs: [
                  {
                    text: 'Radiohead',
                    navigationEndpoint: { browseEndpoint: { browseId: 'UCartist1234567890123456' } }
                  },
                  { text: ' • ' },
                  {
                    text: 'In Rainbows',
                    navigationEndpoint: { browseEndpoint: { browseId: 'MPREb_inrainbows' } }
                  }
                ]
              },
              thumbnail: { thumbnails: [{ url: 'https://lh3.googleusercontent.com/r=w60-h60' }] }
            }
          }
        ]
      })
    }
    return jsonReply({}, 404)
  }

  let p2pOnly = false
  const p2pHash = 'c'.repeat(64)
  const meta = {
    isP2pOnly: () => p2pOnly,
    getCard: async (id) =>
      id === 'mb:0123456789abcdef0123456789abcdef'
        ? { id, title: 'P2P Album', posterHash: p2pHash, thumbHash: b4a.from([1, 2, 3]) }
        : null,
    searchIndex: async (kind, q) =>
      kind === 'album' && q.toLowerCase().includes('p2p')
        ? [
            {
              id: 'mb:p2p1',
              title: 'P2P Only Album',
              subtitle: 'Mesh Artist',
              year: 2025,
              posterHash: p2pHash
            }
          ]
        : [],
    getList: async () => null
  }
  const discover = createDiscover({ storage: dir, fetchBytes, allowPrivateUrls: true })
  const state = { node: { privateRouting: false, meta }, discover }
  const api = createApi(state)
  const { port } = await listenHttp(api)
  t.after(() => closeHttpServer(api))
  const commands = createPeerCommands(() => state)

  // 1. Album art: P2P card wins with zero clearnet hits; clearnet iTunes + Deezer ID work
  const beforeP2p = outbound.length
  const p2pArt = await commands.dispatchControl('discover.albumArt', {
    artist: 'Mesh',
    album: 'Test',
    mbid: '0123456789abcdef0123456789abcdef'
  })
  assert.equal(outbound.length, beforeP2p, 'P2P card hit must make zero clearnet calls')
  assert.equal(p2pArt.source, 'p2p')
  assert.equal(p2pArt.artUrl, `/v1/art/${p2pHash}`)

  const httpArt = await reqJson(
    port,
    'GET',
    '/v1/discover/album-art?artist=Radiohead&album=In%20Rainbows&year=2007'
  )
  assert.equal(httpArt.status, 200)
  assert.equal(httpArt.data.artUrl, 'https://is1-ssl.mzstatic.com/image/thumb/600x600bb.jpg')

  const dzArt = await reqJson(port, 'POST', '/v1/discover/album-art', { dzAlbum: '999' })
  assert.equal(dzArt.status, 200)
  assert.equal(dzArt.data.artUrl, 'https://e-cdns-images.dzcdn.net/images/cover/abc/500x500.jpg')

  // 2. Music discover (YTM search + mood iTunes)
  const ytmSearch = await reqJson(port, 'POST', '/v1/discover/music', {
    query: 'Radiohead',
    skipLocalMeta: true
  })
  assert.equal(ytmSearch.status, 200)
  assert.equal(ytmSearch.data.source, 'ytm')
  assert.equal(ytmSearch.data.songs[0].videoId, 'AbCdEf12345')
  assert.equal(ytmSearch.data.artists[0].browseId, 'UCartist1234567890123456')

  const moodRes = await commands.dispatchControl('discover.music', { mood: 'indie' })
  assert.equal(moodRes.source, 'itunes')
  assert.ok(moodRes.songs.length > 0 && moodRes.artists.length > 0)

  // 3. Creator typeahead
  const creators = await reqJson(port, 'GET', '/v1/discover/creators/search?q=@veritasium&limit=4')
  assert.equal(creators.status, 200)
  assert.equal(creators.data.results[0].name, 'Veritasium')
  assert.equal(creators.data.results[0].handle, '@veritasium')

  // 4. Spelling correction
  const spell = await reqJson(port, 'GET', '/v1/discover/spelling?q=radiohed')
  assert.equal(spell.status, 200)
  assert.equal(spell.data.corrected, 'radiohead')

  // 5. Actor headshot (valid Wikimedia allowed, untrusted host rejected)
  const headshotOk = await reqJson(port, 'GET', '/v1/discover/actor-headshot?name=Keanu%20Reeves')
  assert.equal(headshotOk.data.url, 'https://upload.wikimedia.org/wikipedia/commons/keanu.jpg')
  const headshotBad = await commands.dispatchControl('discover.actorHeadshot', {
    name: 'Untrusted Host'
  })
  assert.equal(headshotBad.url, null)

  // 6. YTM Artist, Album, Radio, Track-Meta
  const artistPage = await reqJson(
    port,
    'GET',
    '/v1/discover/music/artist?browseId=UCartist1234567890123456'
  )
  assert.equal(artistPage.status, 200)
  assert.equal(artistPage.data.name, 'Radiohead')
  assert.equal(artistPage.data.radioPlaylistId, 'RDEM123')
  assert.equal(artistPage.data.topSongs[0].videoId, 'AbCdEf12345')

  const albumPage = await reqJson(port, 'GET', '/v1/discover/music/album?browseId=MPREb_inrainbows')
  assert.equal(albumPage.status, 200)
  assert.equal(albumPage.data.title, 'In Rainbows')
  assert.equal(albumPage.data.tracks[0].videoId, 'AbCdEf12345')

  const radio = await reqJson(port, 'POST', '/v1/discover/music/radio', {
    seedVideoId: 'AbCdEf12345',
    limit: 5
  })
  assert.equal(radio.status, 200)
  assert.equal(radio.data.tracks[0].videoId, 'ZyXwVu98765')
  assert.equal(radio.data.tracks[0].album, 'In Rainbows')

  const trackMeta = await reqJson(
    port,
    'GET',
    '/v1/discover/music/track-meta?artist=Radiohead&title=Everything%20In%20Its%20Right%20Place'
  )
  assert.equal(trackMeta.status, 200)
  assert.equal(trackMeta.data.album, 'Kid A')
  assert.equal(trackMeta.data.dzAlbum, '888')

  // 7. Privacy fail-closed across ALL new routes (zero clearnet calls)
  p2pOnly = true
  const beforeBlocked = outbound.length
  const bArt = await commands.dispatchControl('discover.albumArt', {
    artist: 'Radiohead',
    album: 'OK Computer'
  })
  assert.equal(bArt.source, 'p2p-only')
  assert.deepEqual(bArt.coverUrls, [])
  const bMusic = await commands.dispatchControl('discover.music', { mood: 'rock' })
  assert.equal(bMusic.source, 'p2p-only')
  assert.deepEqual(bMusic.songs, [])
  const bCreators = await commands.dispatchControl('discover.creators.search', { q: 'veritasium' })
  assert.deepEqual(bCreators.results, [])
  const bSpell = await commands.dispatchControl('discover.spelling', { q: 'radiohed' })
  assert.equal(bSpell.corrected, null)
  const bHead = await commands.dispatchControl('discover.actorHeadshot', { name: 'Keanu Reeves' })
  assert.equal(bHead.url, null)
  const bRadio = await commands.dispatchControl('discover.music.radio', {
    seedVideoId: 'AbCdEf12345'
  })
  assert.deepEqual(bRadio.tracks, [])
  const bAudio = await commands.dispatchControl('discover.audio', { videoId: 'AbCdEf12345' })
  assert.equal(bAudio.source, 'p2p-only')
  assert.equal(bAudio.streamUrl, '')
  assert.equal(
    outbound.length,
    beforeBlocked,
    'zero outbound clearnet calls when p2pOnly is enabled'
  )
})
