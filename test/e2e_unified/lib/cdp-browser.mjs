import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  connectCdpClient,
  stopBrowserProc,
  waitForDevToolsPort,
  waitForPageTarget
} from '../../helpers/cdp.mjs'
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
    throw new Error('No Chromium/Brave browser binary found. Set PUPPETEER_EXECUTABLE_PATH.')
  return found
}

async function attachCdpSocket(wsUrl) {
  const requests = []
  const reqById = new Map()
  const client = await connectCdpClient(wsUrl, {
    onEvent(m, { send }) {
      if (m.method === 'Target.attachedToTarget') {
        const sid = m.params?.sessionId
        if (sid) {
          Promise.allSettled([
            send(
              'Network.enable',
              { maxTotalBufferSize: 1_000_000, maxResourceBufferSize: 100_000 },
              sid
            ),
            ...(m.params.waitingForDebugger
              ? [send('Runtime.runIfWaitingForDebugger', {}, sid)]
              : [])
          ])
        }
        return true
      }
      if (m.method === 'Network.requestWillBeSent') {
        const key = `${m.sessionId || ''}:${m.params.requestId}`
        const rec = {
          url: m.params.request.url,
          method: m.params.request.method,
          status: null,
          failed: null
        }
        reqById.set(key, rec)
        requests.push(rec)
        return true
      }
      if (m.method === 'Network.responseReceived') {
        const key = `${m.sessionId || ''}:${m.params.requestId}`
        if (reqById.has(key)) reqById.get(key).status = m.params.response.status
        return true
      }
      if (m.method === 'Network.loadingFailed') {
        const key = `${m.sessionId || ''}:${m.params.requestId}`
        if (reqById.has(key)) {
          reqById.get(key).failed = m.params.canceled ? 'cancelled' : m.params.errorText
        }
        return true
      }
      return false
    },
    async onOpen(send) {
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
    }
  })
  return { ...client, requests }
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
  const { send, evaluate: evalJs, issues, requests } = session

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
    getErrors: () => [...issues],
    getRequests: () => requests.map((r) => ({ ...r })),
    close: () => onClose()
  }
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
  const openSockets = new Set()

  const cleanupProc = async () => {
    for (const ws of [...openSockets]) ws.close()
    openSockets.clear()
    await stopBrowserProc(proc, userDataDir, { detached: process.platform !== 'win32' })
  }

  let debugPort = ''
  let firstTarget = null
  try {
    debugPort = await waitForDevToolsPort(userDataDir, 400, 50)
    if (!debugPort || !/^\d+$/.test(debugPort))
      throw new Error('Timed out waiting for DevToolsActivePort')
    firstTarget = await waitForPageTarget(debugPort, null, 200, 50)
    if (!firstTarget) throw new Error('Timed out waiting for initial browser page target')
  } catch (err) {
    await cleanupProc()
    throw err
  }

  let usedFirstTab = false
  return {
    async openPage(url = '') {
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
        session.ws.close()
        if (isSecondary && target.id) {
          await Promise.allSettled([
            fetch(`http://127.0.0.1:${debugPort}/json/close/${target.id}`, { method: 'GET' })
          ])
        }
      })
      const vp =
        opts.viewport === undefined ? { width: 1440, height: 900, mobile: false } : opts.viewport
      if (vp) await controller.setViewport(vp.width, vp.height, vp)
      if (url) await controller.goto(url)
      return controller
    },
    close: () => cleanupProc()
  }
}
