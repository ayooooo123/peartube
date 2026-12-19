import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const UI_SRC = readFileSync(new URL('../src/ui.js', import.meta.url), 'utf8')

// The web Library's job row, rendered to its text. `h` builds plain nodes, so the row's text is everything a user reads.
function jobRowText(job) {
  const start = UI_SRC.indexOf('const JOB_TEXT')
  const end = UI_SRC.indexOf('function renderJobs', start)
  assert.ok(start > 0 && end > start, 'expected the job row in src/ui.js')
  const ctx = {
    h: (tag, attrs, ...kids) => ({ kids }),
    size: (n) => `${n} B`,
    act: () => {},
    api: async () => {},
    refresh: () => {}
  }
  const jobItem = vm.runInNewContext(`${UI_SRC.slice(start, end)}\njobItem`, ctx)
  const text = (node) =>
    node == null || node === false
      ? ''
      : typeof node === 'object'
        ? node.kids.map(text).join(' ')
        : String(node)
  return text(jobItem(job))
}

test('Web Library offers guidance without job actions or private details for a recovery notice', () => {
  const failed = {
    plugin: 'soulseek',
    status: 'failed',
    title: 'Private song',
    error: 'Private reason'
  }
  const row = jobRowText({ ...failed, jobId: 'soulseek-recovery' })
  assert.match(row, /original account/)
  assert.doesNotMatch(row, /Private|Retry|Dismiss|Cancel/)
  assert.match(jobRowText({ ...failed, jobId: 'real' }), /Dismiss/)
})

// A device the channel has not admitted keeps its job publishing and retrying (src/acquire.js). The web row said only
// "Publishing", so the user never saw why it did not finish or that relinking the device fixes it.
test('Web Library shows why a publishing job does not finish', () => {
  const reason =
    'This device cannot add to this channel: it is not a writer, no claim of it was accepted, and no grant has arrived. Link the device to the channel again.'
  const row = jobRowText({ jobId: 'j1', title: 'Song', status: 'announcing', error: reason })
  assert.match(row, /Publishing/)
  assert.ok(row.includes(reason), `the row reads: ${row}`)
})
