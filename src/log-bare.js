// Bare runtime logger backed by native OS logging (os_log, Logcat, syslog, TraceLogging).
import SystemLog from 'bare-system-logger'

const sys = new SystemLog()

export const logger = {
  debug: (...args) => sys.debug(...args),
  info: (...args) => sys.info(...args),
  warn: (...args) => sys.warn(...args),
  error: (...args) => sys.error(...args)
}
