import { localSha256, waitAbortable } from './acquire-http.js'
import { logger } from '#logger'

// A feed item another followed channel already publishes (same sha256 and size): take that core from peers instead
// of downloading the file again, so every holder seeds one swarm, and keep it out of the cache ceiling.
export async function copyExistingFromPeers({
  node,
  job,
  controller,
  copyStall,
  save,
  releaseKeptCopy
}) {
  const src = job.existing
  if (!src?.blobs || !src?.blob) return null
  const { blockOffset: start, blockLength } = src.blob
  const op = {
    type: 'announce',
    id: job.id,
    title: job.title,
    size: src.size,
    sha256: src.sha256,
    blobs: src.blobs,
    blob: src.blob,
    ...(job.music ? { music: job.music } : {})
  }
  Object.assign(job, { status: 'copying', total: src.size, bytes: 0 })
  save()
  await node.keepCopy(src.blobs)
  await node.warm(op)
  let core = null
  let range = null
  let have = -1
  let progressAt = Date.now()
  try {
    while (true) {
      if (controller.aborted) throw new Error('Cancelled')
      if (!core || core.closed) {
        range?.destroy()
        core = await node.blobCore(src.blobs)
        range = core.download({ start, end: start + blockLength })
      }
      const now = await core.count(start, start + blockLength)
      if (now > have) {
        have = now
        progressAt = Date.now()
      }
      job.bytes = Math.min(src.size, Math.round((src.size * have) / blockLength))
      if (have >= blockLength) break
      if (Date.now() - progressAt > copyStall) return null
      await waitAbortable(1000, controller)
    }
  } finally {
    range?.destroy()
  }
  if (src.blob.byteLength === src.size && (await localSha256(core, src.blob)) === src.sha256) {
    return op
  }
  await releaseKeptCopy(src.blobs)
  if (src.key) {
    await node.clearCache(src.key).catch((err) => {
      logger.debug('acquire copyExisting clearCache failed:', err?.message || err)
    })
  }
  return null
}
