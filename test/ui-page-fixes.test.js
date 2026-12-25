// The relay page in a real browser: Settings waits for Save, dead downloads, and the episode question of the Add form.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { waitFor } from './e2e_unified/lib/assertions.mjs'
import { launchBrowser } from './e2e_unified/lib/cdp-browser.mjs'
import { startRelay } from './e2e_unified/lib/relay-harness.mjs'

const BROWSERS = [
  process.env.PUPPETEER_EXECUTABLE_PATH || '',
  '/usr/bin/brave-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium'
]
const skip = BROWSERS.some((p) => p && existsSync(p)) ? false : 'no browser installed'

async function openPage(t, hash) {
  const relay = await startRelay({ runtime: 'js' })
  t.after(() => relay.close())
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const page = await browser.openPage(`${relay.url}/${hash}`)
  await waitFor(() => page.evalJs('Boolean(S.settings)'), {
    timeoutMs: 15_000,
    label: 'page loaded'
  })
  const until = (expr, label) =>
    waitFor(() => page.evalJs(expr), { timeoutMs: 10_000, intervalMs: 50, label })
  return { relay, page, until }
}

// Answers the listed calls in the page itself and records every call it makes to them.
const stub = (page, replies) =>
  page.evalJs(`(() => {
    const replies = ${JSON.stringify(replies)}
    const real = window.fetch
    window.calls = []
    window.fetch = async (url, opts = {}) => {
      const path = String(url).split('?')[0]
      const key = Object.keys(replies).find(k => path === k || (k.endsWith('/') && path.startsWith(k)))
      if (!key) return real(url, opts)
      const method = opts.method || 'GET'
      window.calls.push({ method, url: String(url), body: opts.body ? JSON.parse(opts.body) : null })
      return new Response(JSON.stringify(replies[key]), { status: 200, headers: { 'content-type': 'application/json' } })
    }
  })()`)

test(
  'Settings: metadata and provider edits wait for Save, and Cancel or leaving drops them',
  {
    skip,
    timeout: 90_000
  },
  async (t) => {
    const { relay, page, until } = await openPage(t, '#settings')
    const p2pOnly = async () =>
      (await relay.apiJson('/v1/settings')).data.settings.p2pOnlyMetadata.value
    const indexers = async () => (await relay.apiJson('/v1/external/config')).data.indexers.length
    const channels = async () => (await relay.apiJson('/v1/meta/sources')).data.sources.length
    const flip = () => page.evalJs("document.querySelector('#sw-p2pOnlyMetadata').click()")
    const on = "document.querySelector('#sw-p2pOnlyMetadata').checked"
    const press = (card, name) =>
      page.evalJs(
        `[...document.querySelectorAll('#${card} button')].find(b => b.textContent === '${name}').click()`
      )
    const addIndexer = () =>
      page.evalJs(`(() => {
      const url = document.querySelector('#extIxUrl')
      url.value = 'http://127.0.0.1:9/addon'
      url.closest('form').requestSubmit()
    })()`)
    const listed =
      "document.querySelector('#extSettingsDyn').textContent.includes('127.0.0.1:9/addon')"
    const addChannel = () =>
      page.evalJs(`(() => {
      const link = document.querySelector('#metaSourceInput')
      link.value = '${'ab'.repeat(32)}'
      link.closest('form').requestSubmit()
    })()`)
    await until("Boolean(document.querySelector('#extTorrentForm'))", 'provider card drawn')

    await flip()
    await addIndexer()
    await addChannel()
    await until(listed, 'the new indexer shows in the list')
    await new Promise((resolve) => setTimeout(resolve, 700))
    assert.equal(await page.evalJs(on), true, 'the switch keeps the edit on screen')
    assert.deepEqual([await p2pOnly(), await indexers(), await channels()], [false, 0, 0])

    await press('metaSettingsCard', 'Cancel')
    await press('externalSettingsCard', 'Cancel')
    assert.equal(await page.evalJs(on), false, 'Cancel puts the switch back')
    assert.equal(await page.evalJs(listed), false, 'Cancel takes the indexer off the list')

    await flip()
    await addIndexer()
    await page.evalJs("location.hash = '#home'")
    await until("document.querySelector('[data-panel=settings]').hidden", 'left Settings')
    await page.evalJs("location.hash = '#settings'")
    await until("!document.querySelector('[data-panel=settings]').hidden", 'back on Settings')
    assert.equal(await page.evalJs(on), false, 'leaving drops the switch edit')
    assert.equal(await page.evalJs(listed), false, 'leaving drops the indexer')
    assert.deepEqual([await p2pOnly(), await indexers(), await channels()], [false, 0, 0])

    await flip()
    await addChannel()
    await press('metaSettingsCard', 'Save changes')
    await waitFor(async () => (await p2pOnly()) && (await channels()) === 1, {
      label: 'metadata card saved'
    })
    await addIndexer()
    await until(
      "document.querySelector('#toast').textContent === 'Saved'",
      'metadata card confirmed'
    )
    await page.evalJs("dismissToast(); document.querySelector('#toast').textContent = ''")
    await press('externalSettingsCard', 'Save changes')
    await waitFor(async () => (await indexers()) === 1, { label: 'provider card saved' })
    await until('!dirtyCards.size', 'provider card drawn again')
    // The refresh after a save draws the whole tab again: the confirmation must outlive it.
    await page.evalJs('renderSettings(true)')
    await until("document.querySelector('#toast').textContent === 'Saved'", 'save confirmed')
    await press('externalSettingsCard', 'Remove')
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(await indexers(), 1, 'Remove waits for Save too')
    await press('externalSettingsCard', 'Save changes')
    await waitFor(async () => (await indexers()) === 0, { label: 'removal saved' })

    // What Save would send, with private routing off and then on.
    const sends = (priv) =>
      page.evalJs(`(() => {
        const was = S.status.privateRouting
        S.status.privateRouting = ${priv}
        paintExternalSettings()
        const patch = torrentSettings()
        S.status.privateRouting = was
        paintExternalSettings()
        return ['dhtEnabled' in patch.torrent, 'shareMagnetIndex' in patch]
      })()`)
    assert.deepEqual(await sends(false), [true, true], 'Save sends both P2P switches')
    assert.deepEqual(await sends(true), [false, false], 'private routing keeps the saved values')
  }
)

test(
  'Failed downloads that cannot run again say so, and one action clears only those',
  {
    skip,
    timeout: 60_000
  },
  async (t) => {
    const { page, until } = await openPage(t, '#add')
    const job = (jobId, status, more) => ({
      jobId,
      status,
      title: jobId,
      plugin: 'http-acquire',
      created: Date.now(),
      ...more
    })
    await stub(page, {
      '/v1/jobs': {
        jobs: [
          job('waits', 'failed', { error: 'Source timed out', attempts: 3 }),
          job('busy', 'failed', { error: 'Source answered 503', attempts: 1 }),
          job('gone', 'failed', { error: 'Source answered 404', attempts: 1 }),
          job('spent', 'failed', { error: 'Source timed out', attempts: 4 }),
          job('song', 'failed', { error: 'Unavailable', plugin: 'youtube' }),
          job('album', 'failed', { error: 'Peer went away', plugin: 'soulseek', retryable: true }),
          job('kept', 'done')
        ]
      },
      '/v1/jobs/': { status: 'removed' }
    })
    await page.evalJs('refresh()')
    await until("document.querySelectorAll('#jobs .item.job').length === 5", 'rows drawn')
    const dead = await page.evalJs(`[...document.querySelectorAll('#jobs .item.job')]
    .filter(r => r.textContent.includes('cannot run again'))
    .map(r => r.querySelector('.name').textContent)`)
    assert.deepEqual(dead, ['gone', 'spent'])

    await page.evalJs(
      "[...document.querySelectorAll('#jobsWrap button')].find(b => b.textContent === 'Clear all 3').click()"
    )
    const sent = () =>
      page.evalJs("calls.filter(c => c.method !== 'GET').map(c => c.method + ' ' + c.url)")
    await waitFor(async () => (await sent()).length === 3, { label: 'clear sent' })
    assert.deepEqual(await sent(), [
      'DELETE /v1/jobs/gone',
      'DELETE /v1/jobs/spent',
      'DELETE /v1/jobs/song'
    ])
  }
)

test(
  'Add: a file with no episode in its name takes a show, season and episode before the upload',
  {
    skip,
    timeout: 60_000
  },
  async (t) => {
    const { page, until } = await openPage(t, '#add')
    const identified = (season) => ({
      link: { kind: 'file', name: 'Harbor.Lights.mkv', size: 1000 },
      parsed: { title: 'Harbor Lights', season, episode: season, resolution: '' },
      candidates: [
        { id: 'imdb:tt9900001', title: 'Harbor Lights 1999', type: 'movie', poster: null }
      ],
      match: 'imdb:tt9900001',
      plain: { id: 'clip:0011223344556677', title: 'Harbor Lights' }
    })
    await stub(page, {
      '/v1/catalog/browse': {
        items: [
          { imdbId: 'tt9900002', title: 'Harbor Lights', year: 2011, poster: '' },
          { imdbId: 'tt9900003', title: 'Harbor Nights', year: 2015, poster: '' }
        ]
      },
      '/v1/acquire': { jobId: 'x', status: 'queued' }
    })
    await page.evalJs(
      `renderPreview('http://127.0.0.1:9/Harbor.S01E01.mkv', ${JSON.stringify(identified(1))})`
    )
    assert.equal(await page.evalJs("Boolean(document.querySelector('#addEpisode'))"), false)

    await page.evalJs(
      `renderPreview('http://127.0.0.1:9/Harbor.Lights.mkv', ${JSON.stringify(identified(null))})`
    )
    assert.equal(
      await page.evalJs("Boolean(document.querySelector('#addEpisode'))"),
      true,
      'the form offers to name the episode'
    )
    await page.evalJs("document.querySelector('#addEpisode').click()")
    await until(
      "document.querySelectorAll('#epFields input[type=radio]').length === 3",
      'shows listed'
    )
    await page.evalJs("document.querySelector('#confirmAdd').click()")
    const acquired = () =>
      page.evalJs("calls.filter(c => c.url === '/v1/acquire').map(c => c.body)")
    assert.deepEqual(await acquired(), [], 'nothing starts before season and episode are set')

    await page.type('#epSeason', '2')
    await page.type('#epNumber', '7')
    assert.equal(
      await page.evalJs("document.querySelector('#addTitle').value"),
      'Harbor Lights S02E07'
    )
    await page.evalJs("document.querySelector('#confirmAdd').click()")
    await until("calls.some(c => c.url === '/v1/acquire')", 'upload started')
    const [body] = await acquired()
    assert.deepEqual([body.id, body.title], ['imdb:tt9900002:s02e07', 'Harbor Lights S02E07'])
    assert.doesNotMatch(await page.evalJs("document.querySelector('#preview').textContent"), /null/)
  }
)
