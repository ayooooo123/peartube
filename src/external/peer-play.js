// Play from the relays of the global search (src/search.js), for one press of Play.
import { formatPlayResponse } from './search-request.js'

const LATE_MS = 3000 // how long Play waits for a late relay once nothing else plays the title
const POLL_MS = 50
const lookedAgain = new WeakSet() // the searches that had their one extra lookup

export function createPeerPlay({ node, id, title, background, cancelled }) {
  let run = null
  const search = (cached) =>
    node.searchGlobal({ id, query: title, background, cached }).catch(() => [])
  const exact = (rows) => rows.find((h) => h.id === id && h.magnetUrl)

  async function play(rows) {
    const hit = exact(rows)
    const opened = hit && (await node.openUri(hit.magnetUrl).catch(() => null))
    if (!opened?.entry) return null
    return formatPlayResponse({
      mode: 'peartube',
      source: 'global',
      entry: opened.entry,
      streamUrl: opened.entry.streamUrl,
      canSaveToPearTube: false,
      candidates: []
    })
  }

  function first() {
    const rows = search(false)
    run = node.searchRun.current()
    return rows.then(play)
  }

  // Goes on with the search of `first()`: it still takes late answers and asks each relay that connects. This only
  // reads it, after one more lookup. A newer search, a suspend and a close replace that search, which ends the wait.
  async function late() {
    const until = Date.now() + LATE_MS
    let waits = false
    try {
      for (;;) {
        const rows = await search(true)
        if (cancelled() || !run || node.searchRun.current() !== run) return null
        if (exact(rows) || Date.now() >= until) return play(rows)
        if (!waits) {
          waits = true
          run.late++
          node.searchRun.askMore(run, !lookedAgain.has(run))
          lookedAgain.add(run)
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS))
      }
    } finally {
      if (waits) run.late--
    }
  }

  return { first, late }
}
