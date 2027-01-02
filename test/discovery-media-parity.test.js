import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createCatalogService } from '../src/external/catalog.js'
import { searchYoutubeInnerTube } from '../src/discover-channels.js'
import { createDiscoverMusic } from '../src/discover-ytm.js'
import { parseYtmAlbumPage, parseYtmRadioNext, parseYtmSearch } from '../src/discover-ytm-parse.js'

test('Cinemeta maps Dune browse and detail fields and the first year and episode of Breaking Bad', async (t) => {
  const dune = {
    id: 'tt15239678',
    name: 'Dune: Part Two',
    releaseInfo: '2024',
    imdbRating: '8.5',
    runtime: '166 min',
    genres: ['Sci-Fi', 'Adventure'],
    cast: ['Timothée Chalamet', 'Zendaya'],
    description: 'Paul Atreides unites with Chani and the Fremen.',
    poster: 'https://images.metahub.space/poster/medium/tt15239678/img',
    background: 'https://images.metahub.space/background/medium/tt15239678/img'
  }
  const series = {
    id: 'tt0903747',
    name: 'Breaking Bad',
    releaseInfo: '2008–2013',
    imdbRating: '9.5',
    runtime: '49 min',
    genres: ['Crime', 'Drama'],
    cast: ['Bryan Cranston', 'Aaron Paul'],
    description: 'A chemistry teacher diagnosed with cancer turns to cooking meth.',
    videos: [
      { season: 1, episode: 1, name: 'Pilot', overview: 'Walter White begins his transformation.' }
    ]
  }
  const responses = {
    '/catalog/movie/top.json': { metas: [dune] },
    '/meta/movie/tt15239678.json': { meta: dune },
    '/meta/series/tt0903747.json': { meta: series }
  }
  const server = createServer((req, res) => {
    res.writeHead(responses[req.url] ? 200 : 404, { 'content-type': 'application/json' })
    res.end(JSON.stringify(responses[req.url]))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const catalog = createCatalogService({
    getNode: () => null,
    getCinemetaUrl: () => `http://127.0.0.1:${server.address().port}`,
    allowPrivate: true
  })
  const { items } = await catalog.browse({ type: 'movie' })
  assert.deepEqual(
    items.map((m) => [m.imdbId, m.title, m.year, m.rating, m.runtime]),
    [['tt15239678', 'Dune: Part Two', 2024, '8.5', '166 min']]
  )
  assert.deepEqual(items[0].genres, ['Sci-Fi', 'Adventure'])
  assert.equal(items[0].backdrop, dune.background)
  const movie = await catalog.titleDetail(items[0].imdbId)
  assert.deepEqual(movie.cast, ['Timothée Chalamet', 'Zendaya'])
  const show = await catalog.titleDetail('tt0903747', { type: 'series' })
  assert.equal(show.year, 2008)
  assert.equal(show.rating, '9.5')
  assert.equal(show.runtime, '49 min')
  assert.deepEqual(
    show.episodes.map((e) => [e.season, e.episode, e.title, e.overview]),
    [[1, 1, 'Pilot', 'Walter White begins his transformation.']]
  )
})

const reply = (data) => ({ status: 200, body: JSON.stringify(data) })
const text = (value) => ({ runs: [{ text: value }] })
const browse = (browseId, params) => ({ browseEndpoint: { browseId, params } })
const column = (value) => ({ musicResponsiveListItemFlexColumnRenderer: { text: value } })
const row = (title, subtitle, endpoint) => ({
  musicResponsiveListItemRenderer: {
    ...endpoint,
    flexColumns: [column(text(title)), column(text(subtitle))]
  }
})
const song = (videoId, title, subtitle) => row(title, subtitle, { playlistItemData: { videoId } })
const page = (id, title, subtitle) => row(title, subtitle, { navigationEndpoint: browse(id) })

test('YTM search separates GNX from its artist and song and carries linked browse IDs', () => {
  const artistId = 'UCprAFmT0C6O4X0ToEXpeFTQ'
  const artist = page(artistId, 'Kendrick Lamar', 'Artist • 147M monthly audience')
  const album = page('MPREb_wCND3crJyDP', 'GNX', 'Album • Kendrick Lamar • 2024')
  const hit = song('phLb_SoPBlA', 'Not Like Us', 'Song • Kendrick Lamar • 4:35')
  const linked = {
    musicResponsiveListItemRenderer: {
      playlistItemData: { videoId: 'AuikIJZpt_8' },
      flexColumns: [
        column(text('m.A.A.d city')),
        column({
          runs: [
            { text: 'Song • ' },
            { text: 'Kendrick Lamar', navigationEndpoint: browse(artistId) },
            { text: ' • ' },
            { text: 'good kid, m.A.A.d city', navigationEndpoint: browse('MPREb_6OR990vuECL') },
            { text: ' • 5:50' }
          ]
        })
      ]
    }
  }
  const { artists, songs, albums } = parseYtmSearch(
    { contents: [artist, hit, album, linked, album, hit, artist] },
    'Kendrick Lamar'
  )
  assert.deepEqual(
    artists.map((a) => [a.browseId, a.name]),
    [[artistId, 'Kendrick Lamar']]
  )
  assert.deepEqual(
    albums.map((a) => [a.browseId, a.title, a.artist, a.year]),
    [['MPREb_wCND3crJyDP', 'GNX', 'Kendrick Lamar', '2024']]
  )
  assert.deepEqual(
    songs.map((s) => [s.videoId, s.title, s.artist, s.durationText]),
    [
      ['phLb_SoPBlA', 'Not Like Us', 'Kendrick Lamar', '4:35'],
      ['AuikIJZpt_8', 'm.A.A.d city', 'Kendrick Lamar', '5:50']
    ]
  )
  assert.equal(songs[1].artistBrowseId, artistId)
  assert.equal(songs[1].albumBrowseId, 'MPREb_6OR990vuECL')
})

test('YTM album tracks inherit GNX and its artist from the two-column header', () => {
  const header = {
    musicResponsiveHeaderRenderer: {
      title: text('GNX'),
      subtitle: text('Album • 2024'),
      straplineTextOne: text('Kendrick Lamar')
    }
  }
  const album = parseYtmAlbumPage(
    {
      contents: {
        twoColumnBrowseResultsRenderer: {
          tabs: [{ tabRenderer: { content: { sectionListRenderer: { contents: [header] } } } }],
          secondaryContents: {
            musicShelfRenderer: { contents: [song('YwUQ_5iV9pY', 'wacced out murals', '5:18')] }
          }
        }
      }
    },
    'MPREb_wCND3crJyDP'
  )
  assert.equal(album.year, '2024')
  assert.deepEqual(
    album.tracks.map((t) => [
      t.videoId,
      t.title,
      t.artist,
      t.album,
      t.albumBrowseId,
      t.durationText,
      t.durationSecs
    ]),
    [
      [
        'YwUQ_5iV9pY',
        'wacced out murals',
        'Kendrick Lamar',
        'GNX',
        'MPREb_wCND3crJyDP',
        '5:18',
        318
      ]
    ]
  )
})

test('YTM filtered hits lead songs, trail top artists and merge overlapping IDs once', async () => {
  const artist = page('UCA2FXEWJelEn11VtIVlpnJA', 'Delete', 'Artist • 2.31K subscribers')
  const vip = page('UCdeleteVip000000000001', 'Delete VIP', 'Artist • 1.2K subscribers')
  const payback = song('atvSong0001', 'Payback', 'Song • Delete • 4:02')
  const formula = song('atvSong0002', 'Formula', 'Song • Delete • 3:48')
  const { discoverMusic } = createDiscoverMusic({
    fetchBytes: async (_, { body }) => {
      const { params } = JSON.parse(body)
      if (params === 'EgWKAQIIAWoMEAMQBBAJEAoQBRAV') return reply({ contents: [formula] })
      if (params === 'EgWKAQIgAWoMEAMQBBAJEAoQBRAV') return reply({ contents: [vip, artist] })
      return reply({ contents: [artist, payback, formula, song('invalid', 'Intro', '0:15')] })
    }
  })
  const result = await discoverMusic({ query: 'delete' })
  assert.deepEqual(
    result.artists.map((a) => a.browseId),
    ['UCA2FXEWJelEn11VtIVlpnJA', 'UCdeleteVip000000000001']
  )
  assert.deepEqual(
    result.songs.map((s) => s.videoId),
    ['atvSong0002', 'atvSong0001']
  )
})

test('YTM artist browse endpoints open Delete songs and singles with the supplied params', async () => {
  const songs = browse('VLOLAK5uy_allDeleteSongs', 'ggMCCAI%3D')
  const singles = browse('MPADUCA2FXEWJelEn11VtIVlpnJA', 'ggMHegUIAhoBAg%3D%3D')
  const { musicArtist } = createDiscoverMusic({
    fetchBytes: async (_, { body }) => {
      const { browseId, params } = JSON.parse(body)
      if (browseId === songs.browseEndpoint.browseId && params === songs.browseEndpoint.params) {
        return reply({ contents: [song('xEI6RXTj1Lc', 'Disco Weapon', 'Delete • 3:40')] })
      }
      if (
        browseId === singles.browseEndpoint.browseId &&
        params === singles.browseEndpoint.params
      ) {
        return reply({
          items: [
            {
              musicTwoRowItemRenderer: {
                title: text('Shut The Mind Up'),
                subtitle: text('Single • 2020'),
                navigationEndpoint: browse('MPREb_shutTheMindUp')
              }
            }
          ]
        })
      }
      return reply({
        header: {
          musicImmersiveHeaderRenderer: {
            title: text('Delete'),
            startRadioButton: {
              buttonRenderer: {
                navigationEndpoint: {
                  watchEndpoint: {
                    videoId: 'xEI6RXTj1Lc',
                    playlistId: 'RDEMpzh2RtUJWCF1EvTbxYyw7g',
                    params: 'wAEB'
                  }
                }
              }
            }
          }
        },
        contents: [
          { musicShelfRenderer: { title: text('Top songs'), bottomEndpoint: songs } },
          {
            musicCarouselShelfRenderer: {
              header: {
                musicCarouselShelfBasicHeaderRenderer: {
                  title: text('Singles & EPs'),
                  moreContentButton: { buttonRenderer: { navigationEndpoint: singles } }
                }
              }
            }
          }
        ]
      })
    }
  })
  const artist = await musicArtist({ browseId: 'UCA2FXEWJelEn11VtIVlpnJA' })
  assert.equal(artist.radioVideoId, 'xEI6RXTj1Lc')
  assert.equal(artist.radioPlaylistId, 'RDEMpzh2RtUJWCF1EvTbxYyw7g')
  assert.equal(artist.radioParams, 'wAEB')
  const list = await musicArtist({
    section: 'songs',
    browseId: artist.songsBrowseId,
    params: artist.songsBrowseParams
  })
  assert.deepEqual(
    list.songs.map((s) => [s.videoId, s.title, s.durationText]),
    [['xEI6RXTj1Lc', 'Disco Weapon', '3:40']]
  )
  const releases = await musicArtist({
    section: 'releases',
    name: artist.name,
    browseId: artist.singlesBrowseId,
    params: artist.singlesBrowseParams
  })
  assert.deepEqual(
    releases.releases.map((r) => [r.browseId, r.title, r.artist, r.year]),
    [['MPREb_shutTheMindUp', 'Shut The Mind Up', 'Delete', '2020']]
  )
})

test('YTM radio skips the seed, short bumpers and repeats and resolves linked bylines', () => {
  const track = (videoId, title, artist, duration) => ({
    playlistPanelVideoRenderer: {
      videoId,
      title: text(title),
      shortBylineText: text(artist),
      lengthText: text(duration)
    }
  })
  const blues = track('-488UORrfJ0', 'All Blues (Official Audio)', 'Miles Davis', '11:34')
  blues.playlistPanelVideoRenderer.thumbnail = {
    thumbnails: [{ url: 'https://lh3.googleusercontent.com/def=w120-h120-l90-rj' }]
  }
  const pink = track('9cHbvRUALrc', 'Pink + White', '', '3:04')
  pink.playlistPanelVideoRenderer.longBylineText = {
    runs: [
      { text: 'Frank Ocean', navigationEndpoint: browse('UCETYiBLjt2v-pcKSgf8pe6g') },
      { text: ' • ' },
      { text: 'Blonde', navigationEndpoint: browse('MPREb_or9GipYFiAw') },
      { text: ' • 2016' }
    ]
  }
  const tracks = parseYtmRadioNext(
    {
      contents: [
        track('ylXk1LBvIqU', 'So What (Official Audio)', 'Miles Davis - Topic', '9:24'),
        blues,
        track('shortBumper', 'Intro', 'Artist', '0:15'),
        blues,
        pink
      ]
    },
    ['ylXk1LBvIqU']
  )
  assert.deepEqual(
    tracks.map((t) => [t.videoId, t.artist, t.durationSecs]),
    [
      ['-488UORrfJ0', 'Miles Davis', 694],
      ['9cHbvRUALrc', 'Frank Ocean', 184]
    ]
  )
  assert.equal(tracks[0].artUrl, 'https://lh3.googleusercontent.com/def=w544-h544-l90-rj')
  assert.equal(tracks[1].title, 'Pink + White')
  assert.equal(tracks[1].album, 'Blonde')
})

test('YouTube video search flags live rows and keeps the first copy with channel and watch links', async () => {
  const video = (videoId, title, owner, duration, { age = '', endpoint } = {}) => ({
    videoRenderer: {
      videoId,
      title: text(title),
      ownerText: { runs: [{ text: owner, navigationEndpoint: endpoint }] },
      lengthText: text(duration),
      publishedTimeText: text(age)
    }
  })
  const live = video('live1234567', '24/7 Lofi Live', 'Lofi Girl', '')
  live.videoRenderer.badges = [{ metadataBadgeRenderer: { style: 'BADGE_STYLE_TYPE_LIVE_NOW' } }]
  const contents = [
    live,
    video('dQw4w9WgXcQ', 'Why Cinematography Changed', 'Nerdwriter1', '17:03', {
      age: '3 weeks ago',
      endpoint: { browseEndpoint: { canonicalBaseUrl: '/@Nerdwriter1' } }
    }),
    video('dQw4w9WgXcQ', 'Duplicate Entry', 'Nerdwriter1', '17:03'),
    video('abc98765432', 'Inside Quantum Computers', 'Veritasium', '24:18', {
      age: '2 months ago',
      endpoint: browse('UCHnyfMqiRRG1u-2MsSQLbXA')
    })
  ]
  const { items } = await searchYoutubeInnerTube(
    'cinematography',
    async () =>
      reply({
        contents: {
          twoColumnSearchResultsRenderer: {
            primaryContents: {
              sectionListRenderer: {
                contents: [{ itemSectionRenderer: { contents } }]
              }
            }
          }
        }
      }),
    (url) => url
  )
  assert.deepEqual(
    items.map((i) => [i.itemId, i.isLive]),
    [
      ['live1234567', true],
      ['dQw4w9WgXcQ', false],
      ['abc98765432', false]
    ]
  )
  assert.equal(items[1].title, 'Why Cinematography Changed')
  assert.equal(items[1].creatorName, 'Nerdwriter1')
  assert.equal(items[1].duration, 1023)
  assert.equal(items[1].publishedText, '3 weeks ago')
  assert.equal(items[1].thumbnail, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg')
  assert.equal(items[1].url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ')
  assert.equal(items[2].title, 'Inside Quantum Computers')
  assert.equal(items[2].creatorName, 'Veritasium')
  assert.equal(items[2].creatorUrl, 'https://www.youtube.com/channel/UCHnyfMqiRRG1u-2MsSQLbXA')
  assert.equal(items[2].duration, 1458)
})
