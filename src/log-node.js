// Node.js logger fallback matching src/log-bare.js.
import { withDiagnostics } from './diagnostics.js'

export const logger = withDiagnostics(console)
