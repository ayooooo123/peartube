import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDiscover } from '../src/discover.js'
import { createSearchJobs } from '../src/external/search-job.js'

test('double creator follow and unfollow each persist and notify once', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'creator-unfollow-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  let changes = 0
  const discover = createDiscover({ storage, now: () => 123, onchange: () => changes++ })
  const payload = {
    source: 'youtube',
    channelId: 'fixture',
    url: 'https://www.youtube.com/channel/fixture'
  }
  const [first, second] = await Promise.all([
    discover.followCreator(payload),
    discover.followCreator(payload)
  ])
  const { creator } = first
  assert.deepEqual(second, first)
  assert.equal(changes, 1)
  assert.deepEqual(createDiscover({ storage }).listCreators().creators, [creator])
  await discover.followCreator({ ...payload, name: 'Renamed' })
  assert.equal(changes, 2)
  assert.equal(createDiscover({ storage }).listCreators().creators[0].name, 'Renamed')
  changes = 0
  const remove = () => discover.unfollowCreator(creator.id)
  const results = await Promise.all([
    Promise.resolve().then(remove),
    Promise.resolve().then(remove)
  ])
  assert.deepEqual(
    results.map((r) => r.removed),
    [true, false]
  )
  assert.equal(changes, 1)
  assert.deepEqual(createDiscover({ storage }).listCreators().creators, [])
})

test('late peer results stay with their original search across duplicate polls', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 })
  const late = Promise.withResolvers()
  const calls = []
  const node = {
    async searchGlobal({ query }) {
      calls.push(query)
      if (query === 'older') await late.promise
      return [{ title: query, id: `music:${query}` }]
    }
  }
  const { search } = createSearchJobs({
    sessions: {},
    options: () => ({ node, cfg: { indexers: [], homeRelay: {} } })
  })
  const older = search({ query: 'older', partial: true })
  const current = await search({ query: 'current', partial: true })
  late.resolve()
  const previous = await older
  assert.notEqual(previous.searchId, current.searchId)
  assert.equal(previous.peartube.global[0].title, 'older')
  const poll = { searchId: current.searchId, version: current.version }
  const answers = await Promise.all([search(poll), search(poll)])
  for (const answer of answers) {
    assert.equal(answer.searchId, current.searchId)
    assert.equal(answer.complete, true)
    assert.deepEqual(
      answer.peartube.global.map((hit) => hit.title),
      ['current']
    )
  }
  assert.deepEqual(calls, ['older', 'current'])
})
