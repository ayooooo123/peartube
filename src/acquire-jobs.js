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
