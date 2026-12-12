// Unified async sealed-box device pairing subsystem facade (peartube/pair/v2).
// Preserves all public Node/HTTP/HRPC/UI methods and status shapes (`pairStart`, `pairCancel`,
// `pairStatus`, `pairApprove`, `pairDeny`, `pairJoin`, `pairAccept`, `onPairChange`, `onPairEvent`).
import { createPairV2 } from './pair-v2.js'

export function createDevicePairing(ctx, opts = {}) {
  return createPairV2(ctx, opts)
}
