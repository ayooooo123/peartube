import { spawn } from 'node:child_process'

// The one place a relay process may be started from a test.
//
// A relay is a real `bare bin/relay.js` child. A test that times out, throws, or is interrupted
// can exit before its own teardown runs, and a plain child outlives its parent on every platform
// (POSIX does not kill children when the parent dies). Every relay spawned here joins one process
// group, and one process-level safety net kills that group on the way out: on a normal exit, on a
// forced exit (`--test-force-exit` calls `process.exit`), and on SIGINT/SIGTERM/uncaughtException.
// The group kill also reaps the relay's own guard child. No relay can outlive the test process.
const live = new Set()
let installed = false

function killGroup(child, signal) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal)
    else child.kill(signal)
  } catch {
    // The group leader may already be gone: fall back to the direct pid.
    try {
      child.kill(signal)
    } catch {}
  }
}

function stopAll(signal) {
  for (const child of live) killGroup(child, signal)
}

function install() {
  if (installed) return
  installed = true
  // Runs synchronously on any exit, including the forced exit after a test timeout. This is what
  // makes teardown unconditional: the per-test hooks may be skipped, this never is.
  process.on('exit', () => stopAll('SIGKILL'))
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      stopAll('SIGKILL')
      // Drop our handler and let the signal end the process as it normally would.
      process.removeAllListeners(signal)
      try {
        process.kill(process.pid, signal)
      } catch {
        process.exit(1)
      }
    })
  }
  // A fatal uncaught exception / rejection also ends the process, but not always through the
  // 'exit' event (node can abort first), so kill here too. We then hand the error back to
  // whatever would have handled it — node:test, or node's default — by removing our listener and
  // re-raising on the next tick, so a real failure still fails and is never swallowed.
  function onUncaught(err) {
    stopAll('SIGKILL')
    process.removeListener('uncaughtException', onUncaught)
    process.nextTick(() => {
      throw err
    })
  }
  function onUnhandled(reason) {
    stopAll('SIGKILL')
    process.removeListener('unhandledRejection', onUnhandled)
    process.nextTick(() => {
      throw reason
    })
  }
  process.on('uncaughtException', onUncaught)
  process.on('unhandledRejection', onUnhandled)
}

// Spawns a relay in its own process group and returns the child. `stop(signal)` kills the group.
export function spawnRelayProcess(command, args, options = {}) {
  install()
  const child = spawn(command, args, {
    ...options,
    detached: process.platform !== 'win32'
  })
  live.add(child)
  child.once('exit', () => live.delete(child))
  child.stop = (signal = 'SIGKILL') => killGroup(child, signal)
  return child
}
