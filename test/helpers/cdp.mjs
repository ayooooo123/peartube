import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function waitForDevToolsPort(dir, maxTicks = 200, tickMs = 100) {
  const portFile = join(dir, 'DevToolsActivePort')
  for (let i = 0; i < maxTicks && !existsSync(portFile); i++) await sleep(tickMs)
  if (!existsSync(portFile)) return null
  return readFileSync(portFile, 'utf8').split('\n')[0]
}

export async function waitForPageTarget(port, targetId = null, maxTicks = 100, tickMs = 100) {
  for (let i = 0; i < maxTicks; i++) {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    const target = targetId
      ? list.find((t) => t.id === targetId)
      : list.find((t) => t.type === 'page')
    if (target) return target
    await sleep(tickMs)
  }
  return null
}

export async function connectCdpClient(
  wsUrl,
  { onEvent, consoleLevels = ['error', 'warning'], logLevels = ['error', 'warning'] } = {}
) {
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = reject
  })
  let seq = 0
  const pending = new Map()
  const issues = []
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id)
      pending.delete(m.id)
      if (m.error) reject(new Error(m.error.message))
      else resolve(m.result)
      return
    }
    if (onEvent && onEvent(m, { send, issues }) === true) return
    if (m.method === 'Runtime.consoleAPICalled' && consoleLevels.includes(m.params.type)) {
      const prefix = consoleLevels.length === 1 ? `console.${m.params.type}` : m.params.type
      issues.push(
        `${prefix}: ` + m.params.args.map((a) => a.value ?? a.description).join(' ')
      )
    }
    if (m.method === 'Runtime.exceptionThrown') {
      issues.push(
        'exception: ' +
          (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text)
      )
    }
    if (
      m.method === 'Log.entryAdded' &&
      logLevels.includes(m.params.entry.level) &&
      !/^\[\.WebGL-[^\]]*\]GL Driver Message/.test(m.params.entry.text)
    ) {
      const prefix = logLevels.length === 1 ? `log.${m.params.entry.level}` : m.params.entry.level
      issues.push(`${prefix}: ` + m.params.entry.text + ' ' + (m.params.entry.url || ''))
    }
  }
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    })
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    }
    return r.result.value
  }
  return { ws, send, evaluate, issues }
}

export async function stopBrowserProc(proc, dir, { detached = false } = {}) {
  if (detached) {
    const exited =
      proc.exitCode === null &&
      proc.signalCode === null &&
      new Promise((resolve) => proc.once('exit', resolve))
    try {
      process.kill(-proc.pid, 'SIGKILL')
    } catch (err) {
      if (err.code !== 'ESRCH') throw err
    }
    if (exited) await exited
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  } else {
    proc.kill('SIGKILL')
    await sleep(300)
    rmSync(dir, { recursive: true, force: true })
  }
}
