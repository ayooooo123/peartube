// Keep source secrets, internal announce payloads and per-video keys private.
export const publicJob = ({
  source,
  announce,
  existing,
  storeKey,
  etag,
  lastModified,
  hashState,
  hashBytes,
  ...job
}) => job

const isValidJobRecord = (job) => job !== null && typeof job === 'object' && !Array.isArray(job)

export const validateJobList = (val) => Array.isArray(val) && val.every(isValidJobRecord)

export const INTERNAL_STREAM_PREFIX = 'http://peartube.internal/external/stream/'

// An unfinished save whose file comes through this app's own player stream, such as a torrent.
export const readsAppStream = (job) =>
  job.status !== 'done' &&
  job.status !== 'cancelled' &&
  String(job.source?.url || '').startsWith(INTERNAL_STREAM_PREFIX)
