// Bare runtime logger backed by native OS logging (os_log, Logcat, syslog, TraceLogging), teed into diagnostics.
import SystemLog from 'bare-system-logger'
import { withDiagnostics } from './diagnostics.js'

export const logger = withDiagnostics(new SystemLog())
