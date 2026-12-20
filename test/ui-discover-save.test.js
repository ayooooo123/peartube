import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { setImmediate } from 'node:timers/promises'
import { page } from '../src/ui.js'

function slice(from, to) {
  const start = page.indexOf(from)
  const end = page.indexOf(to, start)
  assert.ok(start > 0 && end > start, `expected ${from} in the player`)
  return page.slice(start, end)
}

// Fullscreen playback defers the full refresh. Drive the page's own jobs poll one tick at a time.
function discoverPlayer({ mini = false, post, list } = {}) {
  const button = {}
  const watch = { acquireId: 'yt:clip', title: 'Clip', inLibrary: false }
  const entry = { _discoverWatch: watch }
  const job = { jobId: 'first', id: watch.acquireId, status: 'queued' }
  const timers = []
  const entries = []
  const modal = { classList: { contains: () => mini } }
  let requests = 0
  const ctx = {
    playerEntry: entry,
    player: { entry },
    S: { entries: [], jobs: [] },
    discState: { pendingAcquire: new Set() },
    $: (id) => (id === 'pSavePtBtn' ? button : id === 'playerModal' ? modal : {}),
    document: {},
    api: async (path) => {
      if (path === '/v1/acquire') return post ? post.promise : { ...job }
      if (path === '/v1/jobs') {
        requests++
        if (list && requests === 1) return list.promise
        return { jobs: [{ ...job }] }
      }
      if (path === '/v1/entries') return { results: entries }
      if (['/v1/status', '/v1/sources', '/v1/plugins'].includes(path)) return {}
      throw new Error(path)
    },
    setTimeout: (fn) => timers.push(fn),
    srcActive: () => false,
    pressing: false,
    noticeJobs() {},
    renderMirrors() {},
    needsToken: false,
    refreshQueued: false,
    tab: 'discover',
    videoQueue: [],
    restoreMusic() {},
    paintBoot() {},
    renderDiscoverV2() {},
    render() {},
    toast() {}
  }
  const open = vm.runInNewContext(
    [
      slice('async function act (', 'function copyText'),
      slice('const playerBlocking', 'let settingsShown ='),
      slice('async function acquireDiscoverItem', 'let discoverWatchSeq'),
      slice('const DISC_ACTIVE_JOB', 'const DISC_THUMBS_MAX'),
      slice('function discLibraryEntry', 'function discErrorText'),
      slice('function discItemState', 'let discoverV2Shown'),
      slice('let slskPolling', 'function slskPortNote'),
      slice("if ($('extBrowseSeries')) $('extBrowseSeries').onclick", 'function renderSettings'),
      `;(entry => { ${slice("$('pCastBtn').hidden = (!S.cast", 'cancelVideoAutoAdvance()')} })`
    ].join('\n'),
    ctx
  )
  const reopen = () => open(entry)
  reopen()
  return {
    button,
    watch,
    reopen,
    job,
    card: () => ctx.acquireDiscoverItem(watch, false, {}),
    refresh: () => ctx.refresh(),
    requests: () => requests,
    async save() {
      button.onclick({ currentTarget: button })
      await setImmediate()
    },
    async finish(status, landed) {
      job.status = status
      if (landed) entries.push({ id: job.id })
      timers.shift()()
      await setImmediate()
    }
  }
}

test('Watch opened during a rejected Discover card save restores Save', async () => {
  const post = Promise.withResolvers()
  const view = discoverPlayer({ post })
  const saving = view.card()
  view.reopen()
  assert.equal(view.button.disabled, true)
  post.reject(new Error('Save refused'))
  await saving
  assert.equal(view.button.disabled, false)
  assert.equal(view.button.textContent, 'Save to PearTube')
})

test('a mini-player refresh during a pending save does not request jobs again', async () => {
  const post = Promise.withResolvers()
  const list = Promise.withResolvers()
  const view = discoverPlayer({ mini: true, post, list })
  const saving = view.card()
  const refreshing = view.refresh()
  list.resolve({ jobs: [] })
  await refreshing
  const requests = view.requests()
  post.reject(new Error('Save refused'))
  await saving
  assert.equal(requests, 1)
  assert.equal(view.button.disabled, false)
})

test('a refresh begun before Save cannot erase a newly accepted job', async () => {
  const list = Promise.withResolvers()
  const view = discoverPlayer({ mini: true, list })
  const stale = view.refresh()
  await view.save()
  list.resolve({ jobs: [] })
  await stale
  assert.equal(view.button.disabled, true)
  await view.finish('done', true)
  assert.equal(view.button.hidden, true)
})

test('fullscreen Save follows a requeued retry until it finishes', async () => {
  const view = discoverPlayer()
  await view.save()
  assert.equal(view.button.disabled, true)
  await view.finish('failed', false)
  assert.equal(view.button.disabled, false)
  view.job.status = 'queued'
  await view.refresh()
  assert.equal(view.button.disabled, true)
  await view.finish('retrying', false)
  assert.equal(view.button.disabled, true)
  await view.finish('done', true)
  assert.equal(view.button.hidden, true)
})

for (const [status, landed] of [
  ['failed', false],
  ['cancelled', false],
  ['done', false],
  ['done', true]
]) {
  test(`Discover save: ${status}, in library: ${landed}, while open and on reopen`, async () => {
    const view = discoverPlayer()
    await view.save()
    assert.equal(view.watch.inLibrary, false, 'accepting a job does not put it in the library')
    assert.equal(view.button.disabled, true)
    assert.match(view.button.textContent, /Saving/)
    view.reopen()
    assert.equal(view.button.disabled, true, 'the running job still blocks duplicate saves')
    await view.finish(status, landed)
    for (const phase of ['open', 'reopened']) {
      if (phase === 'reopened') view.reopen()
      assert.equal(view.button.hidden, landed, phase)
      if (!landed) {
        assert.equal(view.button.disabled, false, phase)
        assert.equal(view.button.textContent, 'Save to PearTube', phase)
      }
    }
  })
}
