// Saves that come from a page link: `ubit` asks the page for a fresh media link on every attempt.
import { createReadStream, mkdtempSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { downloadPage } from './identify.js'

// Queues a save to run again from its page. The first bytes of an expired link do not join the page's file, so
// their half-written core goes.
export function restartFromPage(node, job, attempts) {
  if (job.store) node.dropStore?.(job.store)?.catch?.(() => {})
  Object.assign(job, {
    status: 'queued',
    attempts,
    source: { url: job.pageUrl, headers: {}, page: true, audio: job.audio },
    store: null,
    hashState: null,
    hashBytes: 0,
    etag: null,
    lastModified: null,
    bytes: 0
  })
}

// Page links run through `ubit get` on every attempt so adaptive DASH/HLS tracks mux cleanly without expiring URLs.
export async function putFromPage({ node, job, workRoot, isClosed, ...download }) {
  const tmpDir = mkdtempSync(join(workRoot, 'ubit-dl-'))
  try {
    job.total = null
    job.bytes = 0
    const dl = await downloadPage(job.source.url, tmpDir, {
      ...download,
      audio: Boolean(job.source.audio),
      onProgress({ bytes, total }) {
        job.bytes = bytes
        if (total != null) job.total = total
      }
    })
    if (job.status === 'cancelled') throw new Error('Cancelled')
    if (isClosed()) throw new Error('Closed')
    const total = dl.size ?? statSync(dl.path).size
    job.total = total
    return await node.put(
      {
        id: job.id,
        title: job.title,
        expectedSize: total,
        private: Boolean(job.private),
        ...(job.music ? { music: job.music } : {})
      },
      createReadStream(dl.path),
      (bytes) => {
        job.bytes = bytes
      }
    )
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}
