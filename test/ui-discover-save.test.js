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
function discoverPlayer() {
  const button = {}
  const watch = { acquireId: 'yt:clip', title: 'Clip', inLibrary: false }
  const entry = { _discoverWatch: watch }
  const job = { jobId: 'first', id: watch.acquireId, status: 'queued' }
  const timers = []
  const entries = []
  const ctx = {
    playerEntry: entry,
    player: { entry },
    S: { entries: [], jobs: [] },
    discState: { pendingAcquire: new Set() },
    $: (id) => (id === 'pSavePtBtn' ? button : {}),
    document: {},
    api: async (path) => {
      if (path === '/v1/acquire') return { ...job }
      if (path === '/v1/jobs') return { jobs: [{ ...job }] }
      if (path === '/v1/entries') return { results: entries }
      throw new Error(path)
    },
    setTimeout: (fn) => timers.push(fn),
    srcActive: () => false,
    pressing: false,
    noticeJobs() {},
    renderMirrors() {},
    refresh() {},
    toast() {}
  }
  const open = vm.runInNewContext(
    [
      slice('async function act (', 'function copyText'),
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
