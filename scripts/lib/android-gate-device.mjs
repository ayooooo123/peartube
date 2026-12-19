// Device helpers for scripts/e2e-device-gate.mjs: one pinned phone, UI dumps, taps, media-session state.
// Every adb call names the resolved device id; nothing here ever picks a device on its own.
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'

const ADB_TIMEOUT_MS = 30_000
const DRIVER_EXE = /(^|\/)(adb|node|bun|python[\d.]*|scrcpy)$/

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
export const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim()

function adbDevices() {
  return execFileSync('adb', ['devices'], { encoding: 'utf8', timeout: ADB_TIMEOUT_MS })
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter(([id, state]) => id && state === 'device')
    .map(([id]) => id)
}

// Finds the adb id of the phone whose ro.serialno is `serial` (USB id or its wireless mDNS id) and checks its codename.
// Refuses any other phone, so a wrong or missing serial never reaches a different device.
export function resolveDevice(serial, codename) {
  const ids = adbDevices().filter((id) => id === serial || id.includes(serial))
  for (const id of ids) {
    const props = execFileSync(
      'adb',
      [
        '-s',
        id,
        'shell',
        'getprop ro.serialno; getprop ro.product.device; getprop ro.product.model'
      ],
      { encoding: 'utf8', timeout: ADB_TIMEOUT_MS }
    )
    const [sn, device, model] = props.split('\n').map((s) => s.trim())
    if (sn !== serial) continue
    if (device !== codename) {
      throw new Error(`Refusing ${id}: serial ${sn} is a ${model} (${device}), not ${codename}.`)
    }
    return { id, serial: sn, device, model }
  }
  throw new Error(
    `No adb device with ro.serialno ${serial}. Connected: ${adbDevices().join(', ') || 'none'}.`
  )
}

// Lists other adb, node, python or scrcpy processes whose command line names this phone, so two drivers never
// share it. This process and its ancestors (the lockf wrapper, the shell that started the run) do not count.
export function otherDrivers(names) {
  const procs = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command }))
  const parent = new Map(procs.map((p) => [p.pid, p.ppid]))
  const mine = new Set()
  for (let pid = process.pid; pid > 1 && !mine.has(pid); pid = parent.get(pid) ?? 0) mine.add(pid)
  return procs
    .filter((p) => !mine.has(p.pid) && DRIVER_EXE.test(p.command.split(' ')[0]))
    .filter((p) => names.some((n) => p.command.includes(n)))
    .map((p) => `${p.pid} ${p.command}`)
}

function attr(tag, name) {
  const m = tag.match(new RegExp(` ${name}="([^"]*)"`))
  if (!m) return ''
  return m[1]
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, '&')
}

export function parseNodes(xml) {
  return [...xml.matchAll(/<node [^>]*>/g)].map(([tag]) => {
    const [l, t, r, b] = attr(tag, 'bounds').match(/\d+/g)?.map(Number) || [0, 0, 0, 0]
    return {
      text: attr(tag, 'text'),
      desc: attr(tag, 'content-desc'),
      res: attr(tag, 'resource-id'),
      cls: attr(tag, 'class'),
      pkg: attr(tag, 'package'),
      l,
      t,
      r,
      b,
      x: (l + r) >> 1,
      y: (t + b) >> 1
    }
  })
}

// `cmd connectivity get-package-networking-enabled` prints "<pkg>:allow" or "<pkg>:deny".
// Returns 'true' (allow), 'false' (deny), or null when the line for `pkg` says neither.
export function parseNetworking(out, pkg) {
  const line = out
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith(`${pkg}:`))
  const state = line?.slice(pkg.length + 1)
  if (state === 'allow' || state === 'true') return 'true'
  if (state === 'deny' || state === 'false') return 'false'
  return null
}

// Media-session state of `pkg` from `dumpsys media_session`, or null when the app has no session.
export function parseMediaSession(dump, pkg) {
  const start = dump.indexOf(`package=${pkg}\n`)
  if (start < 0) return null
  const next = dump.indexOf('package=', start + 8)
  const block = dump.slice(start, next < 0 ? undefined : next)
  const st = block.match(
    /state=PlaybackState \{state=(\w+)\(\d+\), position=(-?\d+), buffered position=-?\d+, speed=([\d.]+), updated=(\d+)/
  )
  if (!st) return null
  const meta = block.match(/metadata: size=\d+, description=([^\n]*)/)
  return {
    state: st[1],
    position: Number(st[2]),
    speed: Number(st[3]),
    updated: Number(st[4]),
    description: meta ? meta[1].trim() : ''
  }
}

// One gate flow: every wait polls the phone and fails at the flow's own time limit (or the run deadline).
export class Flow {
  constructor(phone, name, limitS, deadline) {
    this.phone = phone
    this.name = name
    this.limitS = limitS
    this.end = Math.min(Date.now() + limitS * 1000, deadline)
  }

  async until(what, fn, pollMs = 600) {
    for (;;) {
      const got = fn()
      if (got) return got
      if (Date.now() > this.end) {
        const dump = this.phone.dumpError ? ` (last UI dump failed: ${this.phone.dumpError})` : ''
        throw new Error(`${what}: not seen within the ${this.limitS} s limit${dump}`)
      }
      await sleep(pollMs)
    }
  }

  wait(what, pred, pollMs = 500) {
    return this.until(
      what,
      () => {
        const ns = this.phone.nodes()
        return ns.length ? pred(ns) : null
      },
      pollMs
    )
  }

  async tap(what, pred) {
    const node = await this.wait(what, pred)
    this.phone.tap(node)
    return node
  }

  // Swipes the list up until `pred` matches, then keeps polling without swiping. Nodes in the bottom 14% of the
  // screen are left out: the room bar and the mini player float there and take taps meant for the list.
  async scrollFor(what, pred, swipes = 6) {
    const open = (ns) => {
      const cut = Math.max(...ns.map((n) => n.b)) * 0.86
      return pred(ns.filter((n) => n.b <= cut))
    }
    for (let i = 0; i < swipes; i++) {
      const ns = this.phone.nodes()
      const got = ns.length && open(ns)
      if (got) return got
      this.phone.shell('input swipe 540 1750 540 950 300')
      await sleep(500)
    }
    return this.wait(what, open)
  }

  // The app's media session must report PLAYING (for a title that starts with `hint`) while its position moves
  // at least `ms` forward. The position is the app's own report, so a stalled player fails this.
  playsFor(what, hint, ms = 3000) {
    let first = null
    return this.until(
      what,
      () => {
        const m = this.phone.media()
        // The description reads "<title>, <artist>, <album>"; the title must match whole.
        const title = m && `${norm(m.description)},`
        if (!m || m.state !== 'PLAYING' || (hint && !title.startsWith(`${hint},`))) {
          first = null
          return null
        }
        if (!first) first = m
        if (m.position - first.position < ms) return null
        return { fromMs: first.position, toMs: m.position, session: m.description }
      },
      1000
    )
  }
}

export class Phone {
  constructor(device, pkg) {
    this.id = device.id
    this.pkg = pkg
  }

  adb(args, opts = {}) {
    return execFileSync('adb', ['-s', this.id, ...args], {
      encoding: opts.encoding === undefined ? 'utf8' : opts.encoding,
      maxBuffer: 64 << 20,
      timeout: ADB_TIMEOUT_MS
    })
  }

  shell(cmd) {
    return this.adb(['shell', cmd])
  }

  // One UI dump: the current nodes, or [] when it fails (screen never idle, adb hiccup) and the caller polls again.
  // `dumpError` keeps why the last dump failed, else null.
  // A second uiautomator client on the phone ("UiAutomationService already registered") shows up here.
  nodes() {
    let out
    try {
      out = this.adb(['exec-out', 'uiautomator', 'dump', '/dev/tty'])
    } catch (err) {
      this.dumpError =
        err.message.split('\n').find((l) => /error|exception/i.test(l)) || err.message
      return []
    }
    const ns = parseNodes(out)
    this.dumpError = ns.length ? null : out.trim().slice(0, 160) || 'empty UI dump'
    return ns
  }

  tap(node) {
    this.shell(`input tap ${node.x} ${node.y}`)
  }

  key(code) {
    this.shell(`input keyevent ${code}`)
  }

  shot(file) {
    writeFileSync(file, this.adb(['exec-out', 'screencap', '-p'], { encoding: 'buffer' }))
    return file
  }

  launcherComponent() {
    const out = this.shell(
      `cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${this.pkg}`
    )
    const component = out.trim().split('\n').at(-1).trim()
    if (!component.startsWith(`${this.pkg}/`)) {
      throw new Error(`Launcher activity of ${this.pkg} resolved to ${JSON.stringify(component)}`)
    }
    return component
  }

  // Starts the app with `am start -n` (never monkey: it turns system auto-rotate back on).
  launch() {
    const out = this.shell(`am start -W -n ${this.launcherComponent()}`)
    if (/^Error/m.test(out)) throw new Error(`am start failed: ${out.trim()}`)
    const total = out.match(/TotalTime: (\d+)/)
    return total ? Number(total[1]) : null
  }

  // Package networking on or off (off also turns on the firewall chain that holds the rule), read back from the
  // system. The read-back is "<pkg>:allow" or "<pkg>:deny"; returns 'true' or 'false', or the raw text otherwise.
  setNetworking(enabled) {
    const out = this.shell(
      `${enabled ? '' : 'cmd connectivity set-chain3-enabled true; '}` +
        `cmd connectivity set-package-networking-enabled ${enabled} ${this.pkg}; ` +
        `cmd connectivity get-package-networking-enabled ${this.pkg}`
    ).trim()
    return parseNetworking(out, this.pkg) ?? out
  }

  chain3Enabled() {
    return /true/.test(this.shell('cmd connectivity get-chain3-enabled'))
  }

  disableChain3() {
    this.shell('cmd connectivity set-chain3-enabled false')
  }

  // The keyboard covers the lower screen, but the UI dump still lists the nodes under it; BACK closes it.
  async hideKeyboard() {
    if (!/mInputShown=true/.test(this.shell('dumpsys input_method'))) return
    this.key('KEYCODE_BACK')
    await sleep(400)
  }

  // The playback state the app reports to Android.
  media() {
    return parseMediaSession(this.shell('dumpsys media_session'), this.pkg)
  }
}
