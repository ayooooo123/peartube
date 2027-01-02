import assert from 'node:assert/strict'
import test from 'node:test'
import { createDiscoverArtMeta, primaryArtist } from '../src/discover-art-meta.js'
import { upsizeItunesArt } from '../src/discover-art-urls.js'
import { fetchYoutubeChannelPage } from '../src/discover-channels.js'
import { assembleMusicBuckets, parseItunesTrackRows } from '../src/discover-ytm-parse.js'

const reply = (data) => ({ status: 200, body: Buffer.from(JSON.stringify(data)) })
const thumb = 'https://is1-ssl.mzstatic.com/image/thumb'

test('extractsPrimaryArtistAndUpsizesArtwork', () => {
  assert.equal(primaryArtist('Miles Davis & John Coltrane'), 'Miles Davis')
  assert.equal(primaryArtist('Nujabes feat. Cise Starr'), 'Nujabes')
  assert.equal(primaryArtist('Frank Ocean, André 3000'), 'Frank Ocean')
  assert.equal(
    upsizeItunesArt('http://is1-ssl.mzstatic.com/image/thumb/a/100x100bb.jpg'),
    `${thumb}/a/600x600bb.jpg`
  )
})

function jazzDiscovery() {
  const album = {
    collectionName: 'Kind of Blue',
    releaseDate: '1959-08-17T07:00:00Z',
    artworkUrl100: `${thumb}/kob/100x100bb.jpg`
  }
  const first = {
    ...album,
    artistName: 'Miles Davis & John Coltrane',
    trackName: 'So What',
    trackTimeMillis: 562000
  }
  const second = {
    ...album,
    artistName: 'Miles Davis',
    trackName: 'Blue in Green',
    trackTimeMillis: 337000
  }
  const buckets = [
    parseItunesTrackRows({ results: [first, second] }),
    parseItunesTrackRows({ results: [first] })
  ]
  return assembleMusicBuckets('jazz', '', buckets, 'itunes')
}

test('music_discover_dedupes_primary_artists_and_upsizes_artwork', () => {
  const { artists } = jazzDiscovery()
  assert.deepEqual(
    artists.map((a) => a.name),
    ['Miles Davis']
  )
  assert.equal(artists[0].artUrl, `${thumb}/kob/600x600bb.jpg`)
})

test('parsesItunesDiscoveryIntoDeduplicatedArtistsSongsAndAlbums', () => {
  const { artists, songs, albums } = jazzDiscovery()
  assert.equal(artists.length, 1)
  assert.deepEqual(
    songs.map((s) => [s.title, s.durationSecs]),
    [
      ['So What', 562],
      ['Blue in Green', 337]
    ]
  )
  assert.deepEqual(
    albums.map((a) => [a.title, a.year, a.artUrl]),
    [['Kind of Blue', '1959', `${thumb}/kob/600x600bb.jpg`]]
  )
})

test('YouTube direct handle resolves to channel page metadata and deduplicates matching search hits', async () => {
  const channelId = 'UC1234567890123456789012'
  const metadataParts = [
    { text: { content: '@3blue1brown' } },
    { text: { content: '6.5M subscribers' } }
  ]
  const pageHeaderViewModel = {
    metadata: { contentMetadataViewModel: { metadataRows: [{ metadataParts }] } }
  }
  const channelMetadataRenderer = {
    title: '3Blue1Brown',
    avatar: { thumbnails: [{ url: 'https://yt3.googleusercontent.com/pic=s900' }] }
  }
  const hit = {
    channelRenderer: {
      channelId: 'UC9876543210987654321098',
      title: { simpleText: 'Veritasium' },
      subscriberCountText: { simpleText: '@veritasium' },
      videoCountText: { simpleText: '16M subscribers' },
      thumbnail: { thumbnails: [{ url: '//yt3.ggpht.com/avatar' }] }
    }
  }
  const match = {
    channelRenderer: {
      channelId,
      title: { simpleText: '3Blue1Brown' },
      subscriberCountText: { simpleText: '@3blue1brown' }
    }
  }
  const fetchBytes = async (url, { body }) => {
    const request = JSON.parse(body)
    if (
      url.includes('/navigation/resolve_url') &&
      request.url === 'https://www.youtube.com/@3blue1brown'
    ) {
      return reply({ endpoint: { browseEndpoint: { browseId: channelId } } })
    }
    if (url.includes('/browse') && request.browseId === channelId) {
      return reply({
        metadata: { channelMetadataRenderer },
        header: { pageHeaderRenderer: { content: { pageHeaderViewModel } } }
      })
    }
    if (url.includes('/search')) {
      const sectionListRenderer = {
        contents: [{ itemSectionRenderer: { contents: [hit, match, hit] } }]
      }
      return reply({
        contents: { twoColumnSearchResultsRenderer: { primaryContents: { sectionListRenderer } } }
      })
    }
    return { status: 404 }
  }
  const { creator } = await fetchYoutubeChannelPage('@3blue1brown', fetchBytes)
  assert.equal(creator.name, '3Blue1Brown')
  assert.equal(creator.handle, '@3blue1brown')
  assert.equal(creator.subscriberText, '6.5M subscribers')
  assert.equal(creator.url, `https://www.youtube.com/channel/${channelId}`)
  assert.equal(creator.avatarUrl, 'https://yt3.googleusercontent.com/pic=s900')
  const engine = createDiscoverArtMeta({ fetchBytes, registerThumb: (url) => url })
  const { results } = await engine.searchCreatorsTypeahead({ q: '@3blue1brown' })
  assert.deepEqual(
    results.map((c) => c.name),
    ['3Blue1Brown', 'Veritasium']
  )
  assert.equal(results[1].handle, '@veritasium')
  assert.equal(results[1].subscribers, '16M subscribers')
  assert.equal(results[1].avatarUrl, 'https://yt3.ggpht.com/avatar')
})

function itunesAlbums(results) {
  return createDiscoverArtMeta({
    fetchBytes: async (url) => reply(url.includes('entity=album') ? { results } : {})
  })
}

test('pick_best_itunes_album_art_prefers_studio_album_and_upsizes', async () => {
  const artist = 'System of a Down'
  const engine = itunesAlbums([
    {
      artistName: 'Tribute Band',
      collectionName: 'Toxicity (Karaoke Tribute)',
      artworkUrl100: `${thumb}/karaoke/100x100bb.jpg`
    },
    {
      artistName: artist,
      collectionName: 'Toxicity',
      artworkUrl100: `${thumb}/studio/100x100bb.jpg`
    },
    {
      artistName: artist,
      collectionName: 'Toxicity (Live)',
      artworkUrl100: `${thumb}/live/100x100bb.jpg`
    }
  ])
  const { artUrl } = await engine.resolveAlbumArt({ artist, album: 'Toxicity' })
  assert.equal(artUrl, `${thumb}/studio/600x600bb.jpg`)
  const wrong = await engine.resolveAlbumArt({ artist: 'Frank Ocean', album: 'Blonde' })
  assert.equal(wrong.artUrl, null)
})

test('pick_best_itunes_album_art_with_year_disambiguates_same_title_releases', async () => {
  const engine = itunesAlbums(
    [2022, 2001].map((year) => ({
      artistName: 'Daft Punk',
      collectionName: 'Discovery',
      releaseDate: `${year}-03-12T08:00:00Z`,
      artworkUrl100: `${thumb}/${year}/100x100bb.jpg`
    }))
  )
  for (const year of ['2001', '2022']) {
    const { artUrl } = await engine.resolveAlbumArt({
      artist: 'Daft Punk',
      album: 'Discovery',
      year
    })
    assert.equal(artUrl, `${thumb}/${year}/600x600bb.jpg`)
  }
})

test('pick_best_deezer_album_and_track_art_rejects_karaoke_and_matches_studio', async () => {
  const artist = 'System of a Down'
  const album = 'Toxicity'
  const studio = { title: album, cover_big: 'https://cdn-images.dzcdn.net/images/cover/studio.jpg' }
  const karaoke = {
    title: 'Toxicity (Karaoke Tribute)',
    cover_big: 'https://cdn-images.dzcdn.net/images/cover/karaoke.jpg'
  }
  for (const kind of ['album', 'track']) {
    const data = [karaoke, studio].map((row) => ({
      artist: { name: row === studio ? artist : 'Tribute Band' },
      ...(kind === 'album' ? row : { title: 'Chop Suey!', album: row })
    }))
    const engine = createDiscoverArtMeta({
      fetchBytes: async (url) => reply(url.includes(`/search/${kind}?`) ? { data } : {})
    })
    const { artUrl } = await engine.resolveAlbumArt({ artist, album })
    assert.equal(artUrl, studio.cover_big, kind)
    if (kind === 'track') {
      const meta = await engine.resolveTrackAlbumMeta({ artist, title: 'Chop Suey!' })
      assert.equal(meta.album, album)
      assert.equal(meta.artUrl, studio.cover_big)
    }
  }
})
