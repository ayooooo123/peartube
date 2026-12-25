import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { waitFor } from './assertions.mjs'

const BROWSER_CANDIDATES = [
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/brave-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser'
]

function resolveBrowserBinary(explicit) {
  const path = explicit || process.env.PUPPETEER_EXECUTABLE_PATH || ''
  if (path) {
    if (!existsSync(path)) throw new Error(`Browser executable not found: ${path}`)
    return path
  }
  const found = BROWSER_CANDIDATES.find((p) => existsSync(p))
  if (!found)
    throw new Error(`No Chromium/Brave browser binary found. Set PUPPETEER_EXECUTABLE_PATH.`)
  return found
}

function attachCdpSocket(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    let seq = 0
    let settledOpen = false
    const pending = new Map()
    const issues = []
    const requests = []
    const reqById = new Map()

    const failPending = (reason) => {
      const err =
        reason instanceof Error ? reason : new Error(String(reason || 'CDP WebSocket closed'))
      for (const entry of pending.values()) entry.reject(err)
      pending.clear()
      if (!settledOpen) {
        settledOpen = true
        reject(err)
      }
    }

    const send = (method, params = {}, sessionId = undefined) =>
      new Promise((res, rej) => {
        if (ws.readyState !== WebSocket.OPEN) {
          rej(new Error(`CDP WebSocket not open for ${method}`))
          return
        }
        const id = ++seq
        pending.set(id, { resolve: res, reject: rej })
        try {
          const msg = sessionId ? { id, method, params, sessionId } : { id, method, params }
          ws.send(JSON.stringify(msg))
        } catch (err) {
          pending.delete(id)
          rej(err)
        }
      })

    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data)
      if (m.id && pending.has(m.id)) {
        const { resolve: res, reject: rej } = pending.get(m.id)
        pending.delete(m.id)
        if (m.error) rej(new Error(m.error.message))
        else res(m.result)
        return
      }
      if (m.method === 'Target.attachedToTarget') {
        const sid = m.params?.sessionId
        if (sid) {
          send(
            'Network.enable',
            { maxTotalBufferSize: 1_000_000, maxResourceBufferSize: 100_000 },
            sid
          ).catch(() => {})
          if (m.params.waitingForDebugger) {
            send('Runtime.runIfWaitingForDebugger', {}, sid).catch(() => {})
          }
        }
      } else if (m.method === 'Runtime.consoleAPICalled') {
        if (m.params.type === 'error' || m.params.type === 'warning') {
          issues.push(
            `${m.params.type}: ${m.params.args.map((a) => a.value ?? a.description).join(' ')}`
          )
        }
      } else if (m.method === 'Runtime.exceptionThrown') {
        issues.push(
          `exception: ${m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text}`
        )
      } else if (m.method === 'Log.entryAdded') {
        const entry = m.params.entry
        const isGlHint = /^\[\.WebGL-[^\]]*\]GL Driver Message/.test(entry.text || '')
        if ((entry.level === 'error' || entry.level === 'warning') && !isGlHint) {
          issues.push(`${entry.level}: ${entry.text} ${entry.url || ''}`.trim())
        }
      } else if (m.method === 'Network.requestWillBeSent') {
        const key = `${m.sessionId || ''}:${m.params.requestId}`
        const rec = {
          url: m.params.request.url,
          method: m.params.request.method,
          status: null,
          failed: null
        }
        reqById.set(key, rec)
        requests.push(rec)
      } else if (m.method === 'Network.responseReceived') {
        const key = `${m.sessionId || ''}:${m.params.requestId}`
        if (reqById.has(key)) reqById.get(key).status = m.params.response.status
      } else if (m.method === 'Network.loadingFailed') {
        const key = `${m.sessionId || ''}:${m.params.requestId}`
        if (reqById.has(key))
          reqById.get(key).failed = m.params.canceled ? 'cancelled' : m.params.errorText
      }
    }

    ws.onopen = async () => {
      try {
        await send('Runtime.enable')
        await send('Log.enable')
        await send('Page.enable')
        await send('Network.enable', {
          maxTotalBufferSize: 1_000_000,
          maxResourceBufferSize: 100_000
        })
        await send('Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true
        })
        if (!settledOpen) {
          settledOpen = true
          resolve({ ws, send, issues, requests })
        }
      } catch (err) {
        if (!settledOpen) {
          settledOpen = true
          reject(err)
        }
      }
    }
    ws.onerror = (err) =>
      failPending(new Error(`CDP WebSocket error: ${err?.message || 'connection failed'}`))
    ws.onclose = (ev) =>
      failPending(new Error(`CDP WebSocket closed (code=${ev?.code ?? 'unknown'})`))
  })
}

function keyMeta(key) {
  const map = {
    Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
    Escape: { code: 'Escape', windowsVirtualKeyCode: 27 },
    Tab: { code: 'Tab', windowsVirtualKeyCode: 9 },
    Backspace: { code: 'Backspace', windowsVirtualKeyCode: 8 }
  }
  return map[key] || { code: key, windowsVirtualKeyCode: key.charCodeAt(0) }
}

function createPageController(session, onClose) {
  const { send, issues, requests } = session

  const evalJs = async (expr) => {
    const res = await send('Runtime.evaluate', {
      expression: expr,
      awaitPromise: true,
      returnByValue: true
    })
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text)
    }
    return res.result?.value
  }

  const goto = async (url) => {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 })
    await send('Page.navigate', { url })
    await waitFor(
      () => evalJs(`document.readyState === 'complete' && location.href !== 'about:blank'`),
      { timeoutMs: 15_000, intervalMs: 50, label: `page load ${url}` }
    )
  }

  const waitForSelector = async (sel, opts = {}) => {
    const { timeoutMs = 15_000, visible = false } = opts
    return waitFor(
      () =>
        evalJs(`(() => {
        const el = document.querySelector(${JSON.stringify(sel)})
        if (!el) return false
        if (!${visible ? 'true' : 'false'}) return true
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'
      })()`),
      { timeoutMs, intervalMs: 50, label: `selector ${sel}` }
    )
  }

  const click = async (sel) => {
    await waitForSelector(sel, { visible: true })
    const box = await evalJs(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)})
      if (!el) return null
      el.scrollIntoView({ block: 'center' })
      const r = el.getBoundingClientRect()
      return r.width > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null
    })()`)
    if (!box) throw new Error(`Element not clickable: ${sel}`)
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y })
    await send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: box.x,
      y: box.y,
      button: 'left',
      clickCount: 1
    })
    await send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: box.x,
      y: box.y,
      button: 'left',
      clickCount: 1
    })
  }

  const type = async (sel, text, opts = {}) => {
    await waitForSelector(sel, { visible: true })
    await evalJs(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)})
      el.scrollIntoView({ block: 'center' })
      el.focus()
      if (${opts.clear ? 'true' : 'false'}) {
        el.value = ''
        el.dispatchEvent(new Event('input', { bubbles: true }))
      } else {
        el.select?.()
      }
    })()`)
    await send('Input.insertText', { text })
  }

  const press = async (key) => {
    const k = keyMeta(key)
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key, ...k })
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: k.code,
      windowsVirtualKeyCode: k.windowsVirtualKeyCode
    })
  }

  const setViewport = async (width, height, viewOpts = {}) => {
    await send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: viewOpts.deviceScaleFactor ?? 1,
      mobile: Boolean(viewOpts.mobile)
    })
  }

  return {
    goto,
    evalJs,
    waitForSelector,
    click,
    type,
    press,
    setViewport,
    getErrors() {
      return [...issues]
    },
    getRequests() {
      return requests.map((r) => ({ ...r }))
    },
    async close() {
      await onClose()
    }
  }
}

function waitForExit(proc, timeoutMs) {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      proc.removeListener('exit', onExit)
      resolve(false)
    }, timeoutMs)
    function onExit() {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(true)
    }
    proc.once('exit', onExit)
  })
}

export async function launchBrowser(opts = {}) {
  const exe = resolveBrowserBinary(opts.executablePath)
  const userDataDir = mkdtempSync(join(tmpdir(), 'peartube-e2e-cdp-'))
  const flags = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--enable-unsafe-swiftshader',
    '--disable-extensions',
    '--use-mock-keychain',
    '--password-store=basic',
    '--disable-sync',
    '--disable-features=BraveWallet,BraveRewards,BraveNews',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--window-size=1440,900',
    'about:blank'
  ]
  const proc = spawn(exe, flags, { detached: process.platform !== 'win32', stdio: 'ignore' })
  const portFile = join(userDataDir, 'DevToolsActivePort')
  const openSockets = new Set()

  const killGroup = (sig) => {
    if (process.platform !== 'win32' && proc.pid) {
      try {
        process.kill(-proc.pid, sig)
        return
      } catch {
        // Fall back to direct PID kill.
      }
    }
    try {
      proc.kill(sig)
    } catch {}
  }

  const cleanupProc = async () => {
    for (const ws of [...openSockets]) {
      try {
        ws.close()
      } catch {}
    }
    openSockets.clear()
    if (proc.exitCode === null && proc.signalCode === null) {
      killGroup('SIGTERM')
      const done = await waitForExit(proc, 3_000)
      if (!done && proc.exitCode === null && proc.signalCode === null) {
        killGroup('SIGKILL')
        await waitForExit(proc, 2_000)
      }
    } else {
      killGroup('SIGKILL')
    }
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
  }

  let debugPort = ''
  let firstTarget = null
  try {
    debugPort = await waitFor(
      () => {
        if (!existsSync(portFile)) return ''
        const firstLine = readFileSync(portFile, 'utf8').split('\n')[0].trim()
        return /^\d+$/.test(firstLine) ? firstLine : ''
      },
      { timeoutMs: 20_000, intervalMs: 50, label: 'DevToolsActivePort' }
    )

    firstTarget = await waitFor(
      async () => {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`)
        if (!res.ok) return null
        const targets = await res.json()
        return targets.find((t) => t.type === 'page') || null
      },
      { timeoutMs: 10_000, intervalMs: 50, label: 'initial browser page target' }
    )
  } catch (err) {
    await cleanupProc()
    throw err
  }

  let usedFirstTab = false
  return {
    // `token`: the page starts signed in to a relay with that token.
    async openPage(url = '', { token = '' } = {}) {
      let target = firstTarget
      let isSecondary = false
      if (usedFirstTab) {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, {
          method: 'PUT'
        })
        target = await res.json()
        isSecondary = true
      } else {
        usedFirstTab = true
      }
      const session = await attachCdpSocket(target.webSocketDebuggerUrl)
      openSockets.add(session.ws)
      const controller = createPageController(session, async () => {
        openSockets.delete(session.ws)
        try {
          session.ws.close()
        } catch {}
        if (isSecondary && target.id) {
          await fetch(`http://127.0.0.1:${debugPort}/json/close/${target.id}`, {
            method: 'GET'
          }).catch(() => {})
        }
      })
      const vp =
        opts.viewport === undefined ? { width: 1440, height: 900, mobile: false } : opts.viewport
      if (vp) await controller.setViewport(vp.width, vp.height, vp)
      if (token) {
        await session.send('Page.addScriptToEvaluateOnNewDocument', {
          source: `if (location.protocol.startsWith('http')) localStorage.setItem('peartube.token', ${JSON.stringify(token)})`
        })
      }
      if (url) await controller.goto(url)
      return controller
    },
    async close() {
      await cleanupProc()
    }
  }
}
