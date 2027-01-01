// Network visualizations (Globe, Swarm, Flow) & P2P statistics v1 ("Connections, not locations").

export function createNetworkViz (deps) {
  const { $, h, getStatus, getEntries, getPlaceArg, plural, rate, size, keptBytes, keptText } = deps
  const NET_ROUTES = [
    ['lan', 'Home network', '--ok', 'LAN'],
    ['public', 'Internet', '--brand-hover', 'Public'],
    ['private', 'Private route', '--warn', 'Private']
  ]
  const NET_VIEWS = [['globe', 'Globe'], ['swarm', 'Swarm'], ['flow', 'Flow']]
  const P2P_HIST_MAX = 75
  const P2P_GAP_MS = 15_000
  const netHist = { down: [], up: [] }
  const p2pHist = { down: [], up: [], ts: [] }
  let netMode = 'globe'
  let netActive = null

  function normRoutes (st) {
    const r = st?.routes || {}
    const pick = k => {
      const v = r[k] || {}
      return {
        peers: Number(v.peers) || 0,
        downBps: Number(v.downBps) || 0,
        upBps: Number(v.upBps) || 0,
        rxBytes: Number(v.rxBytes) || 0,
        txBytes: Number(v.txBytes) || 0
      }
    }
    const lan = pick('lan')
    if (!lan.peers && st?.lanPeers) lan.peers = Number(st.lanPeers) || 0
    return { lan, public: pick('public'), private: pick('private') }
  }

  const totalPeerCount = (st, routes) =>
    Math.max(Number(st?.peers) || 0, routes.lan.peers + routes.public.peers + routes.private.peers)

  function p2pHistSpanLabel () {
    const n = p2pHist.ts.length
    if (n < 2) return 'Live'
    for (let i = 1; i < n; i++) {
      if (p2pHist.ts[i] - p2pHist.ts[i - 1] > P2P_GAP_MS) return plural(n, 'sample', 'samples')
    }
    const spanMs = Math.max(0, p2pHist.ts[n - 1] - p2pHist.ts[0])
    if (spanMs < 5000) return plural(n, 'sample', 'samples')
    if (spanMs < 90_000) return 'Last ' + Math.round(spanMs / 1000) + ' s'
    return 'Last ' + Math.max(1, Math.round(spanMs / 60_000)) + ' min'
  }

  function recordNetSample (st) {
    if (!st) return
    const down = Number(st.downBps) || 0, up = Number(st.upBps) || 0
    netHist.down.push(down); netHist.up.push(up)
    if (netHist.down.length > 40) { netHist.down.shift(); netHist.up.shift() }
    p2pHist.down.push(down); p2pHist.up.push(up); p2pHist.ts.push(Date.now())
    if (p2pHist.down.length > P2P_HIST_MAX) { p2pHist.down.shift(); p2pHist.up.shift(); p2pHist.ts.shift() }
    renderNetPill()
  }

  function svgPolyline (list, w, baseY, spanY, top) {
    let pts = [0, 0]
    if (list.length >= 2) pts = list
    else if (list.length === 1) pts = [list[0], list[0]]
    const cap = Math.max(1, top ?? Math.max(...pts)), step = w / Math.max(1, pts.length - 1)
    return pts.map((v, i) => (i ? 'L' : 'M') + (i * step).toFixed(1) + ' ' + (baseY - (v / cap) * spanY).toFixed(1)).join('')
  }

  function renderNetPill () {
    const pill = $('netPill')
    if (!pill) return
    const st = getStatus(), peers = totalPeerCount(st, normRoutes(st))
    const down = Number(st.downBps) || 0, up = Number(st.upBps) || 0
    pill.dataset.peers = String(peers)
    $('netPillPeers').textContent = plural(peers, 'peer', 'peers')
    let rateText = ''
    if (down >= up && down > 0) rateText = '↓ ' + rate(down)
    else if (up > 0) rateText = '↑ ' + rate(up)
    $('netPillRate').textContent = rateText
    const u20 = netHist.up.slice(-20)
    $('netPillPath').setAttribute('d', svgPolyline(netHist.down.slice(-20).map((v, i) => v + (u20[i] || 0)), 54, 16, 14))
  }

  const stopNetScene = () => { if (netActive) { netActive.stop(); netActive = null } }
  const netCss = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim()

  function netSvg (tag, attrs, ...kids) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag)
    for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, String(v))
    for (const k of kids.flat()) if (k != null && k !== false) el.append(typeof k === 'string' ? document.createTextNode(k) : k)
    return el
  }

  const sparkPath = list => svgPolyline(list, 200, 32, 30)
  function speedPaths (list, top) { const line = svgPolyline(list, 320, 56, 48, top); return { line, area: line + 'L320 58L0 58Z' } }

  function balanceCopy (rx, tx, ratio) {
    if (rx + tx <= 0) return 'Nothing moved yet.'
    if (ratio >= 1) return 'You gave more than you took. Thank you.'
    if (ratio >= 0.1) return 'You shared ' + Math.round(ratio * 10) + ' GB for every 10 GB you got.'
    if (tx > 0) return 'You mostly receive now. Peers take when they ask.'
    return 'You only received so far.'
  }

  function peersSummaryNote (routes, totalPeers) {
    if (!totalPeers) return 'No peers now. Library plays from this relay.'
    const parts = [['lan', 'LAN'], ['public', 'public'], ['private', 'private']]
      .map(([k, l]) => (routes[k].peers ? routes[k].peers + ' ' + l : ''))
      .filter(Boolean)
    return parts.length ? parts.join(' · ') : plural(totalPeers, 'connection', 'connections')
  }

  function mountNetCanvas (kind, readStatus) {
    const canvas = h('canvas', { class: 'net-canvas', role: 'img' }), c = canvas.getContext('2d')
    let W = 0, H = 0, raf = 0, then = 0, spin = 0.6
    const turn = [0.3, 1.9, 4.1]
    const pts = Array.from({ length: 380 }, (_, i) => {
      const y = 1 - (i + 0.5) / 190, r = Math.sqrt(Math.max(0, 1 - y * y)), a = i * 2.399963
      return [Math.cos(a) * r, y, Math.sin(a) * r]
    })
    const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches
    const speedOf = r => 0.07 + 0.85 * Math.min(1, (r.downBps + r.upBps) / 4.2e6)
    const fit = () => {
      const box = canvas.getBoundingClientRect(), dpr = Math.min(2, devicePixelRatio || 1)
      W = Math.max(10, Math.round(box.width)); H = Math.max(10, Math.round(box.height))
      canvas.width = W * dpr; canvas.height = H * dpr
      if (c) c.setTransform(dpr, 0, 0, dpr, 0, 0)
    }
    const dot = (x, y, r, color, alpha) => {
      c.globalAlpha = alpha; c.fillStyle = color; c.beginPath(); c.arc(x, y, r, 0, 6.2832); c.fill()
    }
    const paintGlobe = (routes, col) => {
      const cx = W / 2, cy = H * 0.48, R = Math.min(W, H * 1.2) * 0.22, roll = [-0.2, 0.13, -0.34], reach = [1.42, 1.86, 2.3]
      const at = (k, a) => {
        const x = Math.cos(a) * R * reach[k], y = Math.sin(a) * R * reach[k] * 0.36
        const s = Math.sin(roll[k]), q = Math.cos(roll[k])
        return [cx + x * q - y * s, cy + x * s + y * q, Math.sin(a) > 0]
      }
      const band = (k, front) => {
        const rv = routes[NET_ROUTES[k][0]]
        c.globalAlpha = front ? 0.5 : 0.22; c.strokeStyle = rv.peers ? col.r[k] : col.line; c.lineWidth = 1.2; c.beginPath()
        for (let i = 0; i <= 40; i++) {
          const [x, y] = at(k, (front ? 0 : Math.PI) + (i / 40) * Math.PI)
          if (i) c.lineTo(x, y); else c.moveTo(x, y)
        }
        c.stroke()
        const n = Math.min(rv.peers, 36), tail = speedOf(rv) * 0.55
        for (let i = 0; i < n; i++) {
          const a = turn[k] + (i / n) * 6.2832, [x, y, near] = at(k, a)
          if (near !== front) continue
          for (let j = 1; j <= 6; j++) {
            const [tx, ty, tn] = at(k, a - (tail * j) / 6)
            if (tn === front) dot(tx, ty, (front ? 4.4 : 3.2) * (1 - j / 8), col.r[k], (front ? 0.5 : 0.22) * (1 - j / 7))
          }
          dot(x, y, front ? 5.4 : 3.8, col.r[k], front ? 1 : 0.45)
        }
      }
      for (let k = 2; k >= 0; k--) band(k, false)
      const g = c.createRadialGradient(cx - R * 0.35, cy - R * 0.4, R * 0.1, cx, cy, R * 1.05)
      g.addColorStop(0, col.brand); g.addColorStop(1, col.surface)
      dot(cx, cy, R, col.surface, 0.94); dot(cx, cy, R, g, 0.34)
      const s = Math.sin(spin), q = Math.cos(spin), ts = Math.sin(0.38), tq = Math.cos(0.38)
      for (const [px, py, pz] of pts) {
        const x = px * q + pz * s, z0 = -px * s + pz * q, y = py * tq - z0 * ts, z = py * ts + z0 * tq
        if (z >= -0.05) dot(cx + x * R, cy - y * R, 0.7 + z * 0.9, col.text, 0.16 + z * 0.5)
      }
      for (let k = 0; k < 3; k++) band(k, true)
    }
    const paintSwarm = (routes, col) => {
      const cx = W / 2, cy = H * 0.5, top = Math.min(W, H) * 0.42, rings = [0.42, 0.7, 0.98]
      for (let k = 2; k >= 0; k--) {
        const rv = routes[NET_ROUTES[k][0]], rad = top * rings[k]
        c.globalAlpha = rv.peers ? 0.55 : 0.3; c.strokeStyle = rv.peers ? col.r[k] : col.line
        c.lineWidth = rv.peers ? 1 + 5 * Math.min(1, (rv.downBps + rv.upBps) / 4.2e6) : 1
        c.setLineDash(rv.peers ? [] : [4, 7]); c.beginPath(); c.arc(cx, cy, rad, 0, 6.2832); c.stroke(); c.setLineDash([])
        const n = Math.min(rv.peers, 36)
        for (let i = 0; i < n; i++) {
          const a = turn[k] * 0.35 + (i / n) * 6.2832 + k, x = cx + Math.cos(a) * rad, y = cy + Math.sin(a) * rad
          c.globalAlpha = 0.22; c.strokeStyle = col.r[k]; c.lineWidth = 1; c.beginPath(); c.moveTo(cx, cy); c.lineTo(x, y); c.stroke()
          const f = (((turn[k] * 0.9 + i * 0.37) % 1) + 1) % 1
          if (rv.downBps + rv.upBps > 0) dot(x + (cx - x) * f, y + (cy - y) * f, 2.2, col.r[k], 0.75)
          dot(x, y, 6.5, col.r[k], 1)
        }
      }
      dot(cx, cy, 24, col.surface, 1); dot(cx, cy, 24, col.brand, 0.3); dot(cx, cy, 13, col.brand, 1); dot(cx, cy, 5, '#fff', 0.95)
    }
    const paint = () => {
      if (!c || !W) return
      const routes = normRoutes(readStatus())
      const col = { text: netCss('--text'), line: netCss('--line'), surface: netCss('--surface'), brand: netCss('--brand'), r: NET_ROUTES.map(x => netCss(x[2])) }
      c.clearRect(0, 0, W, H)
      if (kind === 'globe') paintGlobe(routes, col)
      else paintSwarm(routes, col)
      c.globalAlpha = 1
    }
    const frame = now => {
      raf = requestAnimationFrame(frame)
      const dt = Math.min(0.1, (now - then) / 1000); then = now
      if (document.hidden) return
      const routes = normRoutes(readStatus())
      spin += dt * 0.11
      for (let k = 0; k < 3; k++) turn[k] += dt * speedOf(routes[NET_ROUTES[k][0]])
      paint()
    }
    const motion = matchMedia('(prefers-reduced-motion: reduce)')
    const go = () => { cancelAnimationFrame(raf); raf = 0; if (calm()) paint(); else { then = performance.now(); raf = requestAnimationFrame(frame) } }
    const ro = new ResizeObserver(() => { fit(); paint() })
    return {
      el: canvas,
      start () { fit(); ro.observe(canvas); motion.addEventListener('change', go); paint(); go() },
      update () { if (calm()) paint() },
      stop () { cancelAnimationFrame(raf); raf = 0; motion.removeEventListener('change', go); ro.disconnect() }
    }
  }

  function renderNetFlow (st) {
    const routes = normRoutes(st)
    const wide = v => (v > 0 ? Math.max(3, Math.min(64, (v / 4.2e6) * 64)) : 0)
    const ys = [170, 300, 430]
    const inW = NET_ROUTES.map(r => wide(routes[r[0]].downBps))
    const outW = NET_ROUTES.map(r => wide(routes[r[0]].upBps))
    const stack = ws => {
      const total = ws.reduce((a, b) => a + b, 0) + 6 * (ws.length - 1)
      let y = 300 - total / 2
      return ws.map(w => { const mid = y + w / 2; y += w + 6; return mid })
    }
    const inY = stack(inW), outY = stack(outW)
    const kids = [
      netSvg('text', { class: 'lbl', x: 24, y: 70 }, 'Received'),
      netSvg('text', { class: 'lbl', x: 776, y: 70, 'text-anchor': 'end' }, 'Shared')
    ]
    NET_ROUTES.forEach((r, k) => {
      const v = routes[r[0]], color = 'var(' + r[2] + ')'
      kids.push(
        netSvg('text', { x: 24, y: ys[k] - 6, opacity: v.peers ? 1 : 0.5 }, r[1]),
        netSvg('text', { class: 'lbl', x: 24, y: ys[k] + 14 }, v.peers ? rate(v.downBps) : 'no peers'),
        netSvg('text', { x: 776, y: ys[k] - 6, 'text-anchor': 'end', opacity: v.peers ? 1 : 0.5 }, r[1]),
        netSvg('text', { class: 'lbl', x: 776, y: ys[k] + 14, 'text-anchor': 'end' }, v.peers ? rate(v.upBps) : 'no peers')
      )
      if (inW[k]) {
        const d = 'M190 ' + ys[k] + ' C 270 ' + ys[k] + ', 270 ' + inY[k] + ', 340 ' + inY[k]
        kids.push(netSvg('path', { class: 'rib', d, stroke: color, 'stroke-width': inW[k].toFixed(1) }), netSvg('path', { class: 'dash', d }))
      }
      if (outW[k]) {
        const d = 'M460 ' + outY[k] + ' C 530 ' + outY[k] + ', 530 ' + ys[k] + ', 610 ' + ys[k]
        kids.push(netSvg('path', { class: 'rib', d, stroke: color, 'stroke-width': outW[k].toFixed(1) }), netSvg('path', { class: 'dash', d }))
      }
    })
    const cached = Number(st.cachedBytes) || 0, maxB = Number(st.cacheMaxBytes) || 0
    let full = 0.08
    if (maxB > 0) full = Math.min(1, cached / maxB)
    else if (cached > 0) full = 0.45
    kids.push(
      netSvg('rect', { x: 340, y: 210, width: 120, height: 180, rx: 18, fill: 'var(--raised)' }),
      netSvg('rect', { x: 352, y: 222 + 156 * (1 - full), width: 96, height: 156 * full, rx: 10, fill: 'var(--brand)', opacity: 0.55 }),
      netSvg('text', { x: 400, y: 296, 'text-anchor': 'middle', 'font-weight': 800 }, 'This relay'),
      netSvg('text', { class: 'lbl', x: 400, y: 318, 'text-anchor': 'middle' }, size(keptBytes(st, getEntries()).total) + ' kept')
    )
    return netSvg('svg', { class: 'net-flow', viewBox: '0 0 800 600', role: 'img', 'aria-label': 'Network traffic flow' }, ...kids)
  }

  function paintBalanceMeter ({ giveEl, takeEl, meterKey, share, rx, tx }) {
    giveEl.style.width = (share * 100).toFixed(1) + '%'
    takeEl.style.width = ((rx + tx > 0 ? 1 - share : 0) * 100).toFixed(1) + '%'
    meterKey.replaceChildren(h('span', { class: 'c-up' }, 'Shared ' + size(tx)), h('span', { class: 'c-down' }, 'Received ' + size(rx)))
  }

  function createP2pStatsPanel () {
    const peersCountEl = h('div', { class: 'p2p-v', id: 'p2pPeersCount' }, '0'), peersNoteEl = h('div', { class: 'p2p-note', id: 'p2pPeersNote' })
    const downRateEl = h('div', { class: 'p2p-v c-down', id: 'p2pDownRate' }, '0 B/s'), rxTotalEl = h('div', { class: 'p2p-note', id: 'p2pRxTotal' }, '0 B total')
    const upRateEl = h('div', { class: 'p2p-v c-up', id: 'p2pUpRate' }, '0 B/s'), txTotalEl = h('div', { class: 'p2p-note', id: 'p2pTxTotal' }, '0 B total')
    const kpis = h('div', { class: 'p2p-kpis' },
      h('div', { class: 'p2p-kpi' }, h('div', { class: 'p2p-k' }, 'Peers connected'), peersCountEl, peersNoteEl),
      h('div', { class: 'p2p-kpi' }, h('div', { class: 'p2p-k' }, 'Receiving'), downRateEl, rxTotalEl),
      h('div', { class: 'p2p-kpi' }, h('div', { class: 'p2p-k' }, 'Sharing'), upRateEl, txTotalEl))
    const downArea = netSvg('path', { class: 'area', fill: 'var(--brand-hover)' }), downLine = netSvg('path', { class: 'line', stroke: 'var(--brand-hover)' })
    const upArea = netSvg('path', { class: 'area', fill: 'var(--ok)' }), upLine = netSvg('path', { class: 'line', stroke: 'var(--ok)' })
    const sparkSvg = netSvg('svg', { class: 'p2p-spark', id: 'p2pSpark', viewBox: '0 0 320 60', preserveAspectRatio: 'none', role: 'img', 'aria-label': 'Speed line over recent minutes' },
      netSvg('line', { class: 'grid mid', x1: 0, y1: 30, x2: 320, y2: 30 }), netSvg('line', { class: 'grid', x1: 0, y1: 58, x2: 320, y2: 58 }),
      downArea, upArea, downLine, upLine)
    const spanEl = h('span', { id: 'p2pSpan' }, 'Live'), peakEl = h('span', { id: 'p2pPeak' }, 'Peak 0 B/s')
    const speedBlock = h('div', { class: 'p2p-block', id: 'p2pSpeed' },
      h('div', { class: 'p2p-row-head' }, h('span', null, 'Speed'),
        h('span', { class: 'p2p-legends' },
          h('span', { class: 'p2p-leg' }, h('i', { style: 'background:var(--brand-hover)' }), 'Receiving'),
          h('span', { class: 'p2p-leg' }, h('i', { style: 'background:var(--ok)' }), 'Sharing'))),
      sparkSvg, h('div', { class: 'p2p-foot' }, spanEl, peakEl))
    const ratioEl = h('span', { class: 'p2p-ratio', id: 'p2pRatio' }, '—'), sayEl = h('div', { class: 'net-say', id: 'p2pSay' })
    const giveEl = h('i', { class: 'give' }), takeEl = h('i', { class: 'take' }), meterKey = h('div', { class: 'net-meter-key', id: 'p2pMeterKey' })
    const balanceBlock = h('div', { class: 'p2p-block', id: 'p2pBalance' },
      h('div', { class: 'p2p-row-head' }, h('span', null, 'Give and take'), ratioEl), sayEl,
      h('div', { class: 'net-meter', id: 'p2pMeter', role: 'img', 'aria-label': 'Send against receive' }, giveEl, takeEl), meterKey)
    const keptEl = h('span', { class: 'meta', id: 'p2pKept' }), bandListEl = h('div', { class: 'p2p-band-list', id: 'p2pBandList' })
    const bandsBlock = h('div', { class: 'p2p-bands', id: 'p2pBands' }, h('div', { class: 'p2p-row-head' }, h('span', null, 'Routes'), keptEl), bandListEl)
    const el = h('div', { class: 'p2p-panel', id: 'p2pStats', role: 'region', 'aria-label': 'P2P statistics' }, kpis, h('div', { class: 'p2p-mid' }, speedBlock, balanceBlock), bandsBlock)
    return {
      el,
      update: ({ st: curSt, routes, totalPeers, sayText, share, rx, tx, ratio }) => {
        const down = Number(curSt.downBps) || 0, up = Number(curSt.upBps) || 0
        peersCountEl.textContent = String(totalPeers); peersNoteEl.textContent = peersSummaryNote(routes, totalPeers)
        downRateEl.textContent = rate(down); rxTotalEl.textContent = size(rx) + ' total'
        upRateEl.textContent = rate(up); txTotalEl.textContent = size(tx) + ' total'
        const peakBps = Math.max(0, down, up, ...p2pHist.down, ...p2pHist.up)
        const dp = speedPaths(p2pHist.down, peakBps), upP = speedPaths(p2pHist.up, peakBps)
        downLine.setAttribute('d', dp.line); downArea.setAttribute('d', dp.area)
        upLine.setAttribute('d', upP.line); upArea.setAttribute('d', upP.area)
        spanEl.textContent = p2pHistSpanLabel(); peakEl.textContent = 'Peak ' + rate(peakBps)
        ratioEl.textContent = rx + tx > 0 ? ratio.toFixed(2) + 'x' : '—'
        sayEl.textContent = sayText
        paintBalanceMeter({ giveEl, takeEl, meterKey, share, rx, tx })
        const denom = Math.max(1, totalPeers)
        bandListEl.replaceChildren(...NET_ROUTES.map(([key, label, token, shortTag]) => {
          const v = routes[key]
          const pct = v.peers > 0 ? Math.max(8, Math.round((v.peers / denom) * 100)) : 0
          return h('div', { class: 'p2p-band' + (v.peers ? '' : ' off'), 'data-route': key },
            h('i', { class: 'dot', style: 'background:var(' + token + ')' }),
            h('span', { class: 'p2p-band-name' }, label, h('span', { class: 'p2p-tag' }, shortTag)),
            h('span', { class: 'p2p-band-bar', 'aria-hidden': 'true' }, h('i', { style: 'width:' + pct + '%;background:var(' + token + ')' })),
            h('span', { class: 'p2p-band-peers' }, plural(v.peers, 'peer', 'peers')),
            h('span', { class: 'p2p-band-rate' }, '↓ ' + rate(v.downBps) + ' · ↑ ' + rate(v.upBps)),
            h('span', { class: 'p2p-band-bytes' }, '↓ ' + size(v.rxBytes) + ' · ↑ ' + size(v.txBytes)))
        }))
        keptEl.textContent = keptText(curSt, getEntries())
      }
    }
  }

  function renderNetworkViz () {
    const placeArg = getPlaceArg()
    if (placeArg === 'swarm' || placeArg === 'flow' || placeArg === 'globe') netMode = placeArg
    const st = getStatus(), routes = normRoutes(st), totalPeers = totalPeerCount(st, routes)
    const rx = Number(st.rxBytes) || 0, tx = Number(st.txBytes) || 0, share = rx + tx > 0 ? tx / (rx + tx) : 0
    const ratio = st.reciprocity && typeof st.reciprocity.ratio === 'number' ? st.reciprocity.ratio : (rx > 0 ? tx / rx : 0)
    const sayText = balanceCopy(rx, tx, ratio)
    const box = $('netSection')
    if (!box) return
    if (!netActive || netActive.mode !== netMode || !box.firstChild) {
      stopNetScene()
      const peersBadge = h('span', { class: 'net-peers-badge', id: 'p2pPeersBadge', 'data-peers': '0' },
        h('span', { class: 'state-dot', 'aria-hidden': 'true' }), h('span', { id: 'p2pPeersText' }, '0 peers connected'))
      const head = h('div', { class: 'net-head' },
        h('div', null, h('h2', { style: 'margin:0' }, 'Network'), h('div', { class: 'net-sub' }, 'Connections, not locations')),
        h('div', { class: 'net-head-right' }, peersBadge,
          h('div', { class: 'seg', role: 'group', 'aria-label': 'Network view' }, NET_VIEWS.map(([id, label]) => h('button', {
            type: 'button', class: 'seg-btn', 'aria-pressed': String(netMode === id), onclick: () => { netMode = id; renderNetworkViz() }
          }, label)))))
      const statsPanel = createP2pStatsPanel(), sceneHost = h('div', { class: 'net-scene' })
      const keyEl = h('div', { class: 'net-scene-key' }), capEl = h('div', { class: 'net-scene-cap' })
      let canvasCtrl = null, flowSlot = null
      if (netMode === 'flow') { flowSlot = h('div', null, renderNetFlow(st)); sceneHost.append(flowSlot, keyEl, capEl) }
      else { canvasCtrl = mountNetCanvas(netMode, getStatus); sceneHost.append(canvasCtrl.el, keyEl, capEl) }
      const downSpark = netSvg('path', { stroke: 'currentColor' }), upSpark = netSvg('path', { stroke: 'currentColor' })
      const downNum = h('div', { class: 'net-big' }), upNum = h('div', { class: 'net-big' })
      const sayEl = h('div', { class: 'net-say' }), giveEl = h('i', { class: 'give' }), takeEl = h('i', { class: 'take' })
      const meterKey = h('div', { class: 'net-meter-key' }), routesEl = h('div'), keptEl = h('div', { class: 'meta', style: 'margin-top:8px' })
      const sparkBox = (cls, lbl, num, path) => h('div', { class: cls }, h('div', { class: 'meta' }, lbl), num, netSvg('svg', { class: 'net-spark', viewBox: '0 0 200 34', preserveAspectRatio: 'none', 'aria-hidden': 'true' }, path))
      const cards = h('div', { class: 'net-cards' },
        h('div', { class: 'card' }, h('div', { class: 'net-nowpair' }, sparkBox('c-down', 'Receiving', downNum, downSpark), sparkBox('c-up', 'Sharing', upNum, upSpark))),
        h('div', { class: 'card' }, sayEl, h('div', { class: 'net-meter', 'aria-hidden': 'true' }, giveEl, takeEl), meterKey),
        h('div', { class: 'card' }, h('div', { class: 'meta', style: 'margin-bottom:6px;font-weight:700' }, 'Routes'), routesEl, keptEl))
      box.replaceChildren(head, statsPanel.el, h('div', { class: 'net-grid' }, sceneHost, cards))
      if (canvasCtrl) canvasCtrl.start()
      netActive = {
        mode: netMode,
        stop: () => { if (canvasCtrl) canvasCtrl.stop() },
        update: snap => {
          const { st: curSt, routes: curRoutes, totalPeers: peers, sayText: curSay, share: curShare, rx: curRx, tx: curTx } = snap
          peersBadge.dataset.peers = String(peers)
          $('p2pPeersText').textContent = plural(peers, 'peer', 'peers') + ' connected'
          statsPanel.update(snap)
          if (flowSlot) flowSlot.replaceChildren(renderNetFlow(curSt))
          if (canvasCtrl) canvasCtrl.update()
          keyEl.replaceChildren(...NET_ROUTES.map(r => h('span', { class: curRoutes[r[0]].peers ? '' : 'meta' }, h('i', { style: 'background:var(' + r[2] + ')' }), r[1] + ' · ' + curRoutes[r[0]].peers)))
          let caption = 'Connections, not locations'
          if (peers === 0) caption = 'No peers now. Your library still plays from this relay.'
          else if (netMode === 'flow') caption = 'Width is speed.'
          capEl.textContent = caption
          downNum.textContent = rate(curSt.downBps); upNum.textContent = rate(curSt.upBps)
          downSpark.setAttribute('d', sparkPath(netHist.down)); upSpark.setAttribute('d', sparkPath(netHist.up))
          sayEl.textContent = curSay
          paintBalanceMeter({ giveEl, takeEl, meterKey, share: curShare, rx: curRx, tx: curTx })
          routesEl.replaceChildren(...NET_ROUTES.map(r => {
            const v = curRoutes[r[0]]
            return h('div', { class: 'net-route' + (v.peers ? '' : ' off') },
              h('i', { style: 'background:var(' + r[2] + ')' }), h('span', null, r[1]), h('strong', null, String(v.peers)),
              h('span', { class: 'rate' }, v.peers ? '↓ ' + rate(v.downBps) + '  ↑ ' + rate(v.upBps) : ''))
          }))
          keptEl.textContent = keptText(curSt, getEntries())
        }
      }
    }
    netActive.update({ st, routes, totalPeers, sayText, share, rx, tx, ratio })
  }

  return { recordNetSample, renderNetPill, renderNetworkViz, stopNetScene, netSvg }
}
