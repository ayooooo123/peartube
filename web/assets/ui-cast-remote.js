// PearTube TV & Chromecast remote control UI, discovery, and pairing dialog controller.

export function createCastRemote (deps) {
  const {
    $, h, api, act, toast, say, fmtClock, netSvg, openOverlay, armDelete,
    loadCast, loadChromecast, getState, isTvsOpen
  } = deps

  const tvList = () => (getState().cast && getState().cast.receivers) || []
  const ccList = () => (getState().chromecast && getState().chromecast.devices) || []
  let tvsShown = ''
  let ccShown = ''

  function fmtEndsAtClock (remainSec) {
    const d = new Date(Date.now() + Math.max(0, remainSec) * 1000)
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  }

  // What a TV can do now, in the words of the dialog and of the Play on a TV menu.
  function tvState (tv) {
    const s = getState().cast && getState().cast.session
    if (s && s.receiverId === tv.id) return { word: 'Playing', dot: 'playing', ok: true }
    if (tv.current === false) return { word: 'Needs an update', why: 'This TV runs an older PearTube. Update it to play here.' }
    if (!tv.paired) return { word: 'Needs its code', why: 'Pair it first: type the code that the TV shows.' }
    return { word: 'Ready', dot: 'ready', ok: true }
  }

  function openTvs (opener) {
    say('tvPairMsg', '')
    say('ccMsg', '')
    tvsShown = ''
    ccShown = ''
    return openOverlay($('tvsDlg'), { opener }).then(() => { renderCast(); renderChromecast(); loadCast(); loadChromecast() })
  }

  function wireCastControls () {
    $('tvBtn').onclick = ev => openTvs(ev.currentTarget)
    $('pairForm').onsubmit = async ev => {
      ev.preventDefault()
      const val = $('pairInput').value.trim()
      await act(ev.submitter, async () => {
        const body = /^peartube:/i.test(val) ? { uri: val } : { code: val.toUpperCase() }
        const r = await api('/v1/cast/pair', { body })
        $('pairInput').value = ''
        $('tvsDlg')._dirty = false
        say('tvPairMsg', 'Paired with ' + ((r && r.name) || 'the TV') + '.')
        loadCast()
      }, 'tvPairMsg')
    }
    $('ccDiscoverBtn').onclick = ev => act(ev.currentTarget, async () => {
      say('ccMsg', 'Scanning LAN for Chromecasts…')
      const r = await api('/v1/chromecast/discover', { body: {} })
      const S = getState()
      S.chromecast.devices = (r && r.devices) || []
      ccShown = ''
      renderChromecast()
      say('ccMsg', S.chromecast.devices.length ? ('Found ' + S.chromecast.devices.length + ' Chromecast(s).') : 'No Chromecasts answered on this LAN.')
    }, 'ccMsg')
    $('ccHostForm').onsubmit = async ev => {
      ev.preventDefault()
      const host = $('ccHostInput').value.trim()
      await act(ev.submitter, async () => {
        const r = await api('/v1/chromecast/discover', { body: { host } })
        getState().chromecast.devices = (r && r.devices) || []
        $('ccHostInput').value = ''
        ccShown = ''
        renderChromecast()
        say('ccMsg', 'Added Chromecast at ' + host + '.')
      }, 'ccMsg')
    }
  }

  function castControl (body) {
    return api('/v1/cast/control', { body }).then(s => { getState().cast = s; renderCast() }, err => toast(err.message))
  }

  function remoteButtons ({ prefix, paused, onBack, onToggle, onFwd, onStop }) {
    return [
      h('button', { class: 'btn', 'data-fk': prefix + '-back', 'aria-label': 'Back 10 seconds', onclick: onBack }, '-10s'),
      h('button', { class: 'btn primary', 'data-fk': prefix + '-play', onclick: onToggle }, paused ? 'Play' : 'Pause'),
      h('button', { class: 'btn', 'data-fk': prefix + '-fwd', 'aria-label': 'Forward 10 seconds', onclick: onFwd }, '+10s'),
      h('button', { class: 'btn', 'data-fk': prefix + '-stop', onclick: onStop }, 'Stop')
    ]
  }

  function castButtons () {
    const c = getState().cast
    const state = (c && c.session && c.session.state) || {}
    const paused = state.paused === true || state.playing === false
    // keep explicit focus-key tokens 'cast-back' 'cast-play' 'cast-fwd' 'cast-stop'
    return remoteButtons({
      prefix: 'cast',
      paused,
      onBack: () => castControl({ action: 'skip', deltaMs: -10000 }),
      onToggle: () => castControl({ action: 'togglePlay' }),
      onFwd: () => castControl({ action: 'skip', deltaMs: 10000 }),
      onStop: e => act(e.currentTarget, async () => { getState().cast = await api('/v1/cast/stop', { body: {} }); renderCast() })
    })
  }

  function redrawKeepingFocus (box, kids) {
    const fk = box.contains(document.activeElement) ? document.activeElement.dataset.fk : ''
    box.replaceChildren(...kids.filter(k => k != null && k !== false))
    const again = fk && [...box.querySelectorAll('[data-fk]')].find(b => b.dataset.fk === fk)
    if (again) again.focus({ preventScroll: true })
  }

  function renderCastBar () {
    const S = getState(), session = S.cast && S.cast.session, cc = S.chromecast && S.chromecast.status, bar = $('castBar')
    if (session) {
      bar.hidden = false
      const state = session.state || {}
      redrawKeepingFocus(bar, [
        h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'name' }, (state.entry && state.entry.title) || state.title || 'A film'), h('div', { class: 'meta' }, 'on ' + session.receiverName)),
        ...castButtons()
      ])
      return
    }
    if (cc && cc.active && cc.device) {
      bar.hidden = false
      const clock = cc.duration ? fmtClock(cc.currentTime || 0) + ' / ' + fmtClock(cc.duration) : fmtClock(cc.currentTime || 0)
      redrawKeepingFocus(bar, [
        h('div', { class: 'grow', style: 'min-width:0' }, h('div', { class: 'name' }, cc.title || 'Casting'), h('div', { class: 'meta' }, 'on ' + (cc.device.name || cc.device.host) + ' · ' + clock)),
        ...ccButtons(cc)
      ])
      return
    }
    bar.hidden = true
  }

  function ccControl (body) {
    return api('/v1/chromecast/control', { body }).then(r => {
      if (r && r.status) getState().chromecast.status = r.status
      renderChromecast(); renderCastBar()
    }, err => toast(err.message))
  }

  function ccButtons (st) {
    return remoteButtons({
      prefix: 'cc',
      paused: Boolean(st && st.playerState === 'PAUSED'),
      onBack: () => ccControl({ action: 'seek', deltaSec: -10 }),
      onToggle: () => ccControl({ action: 'togglePlay' }),
      onFwd: () => ccControl({ action: 'seek', deltaSec: 10 }),
      onStop: e => act(e.currentTarget, async () => { await api('/v1/chromecast/stop', { body: {} }); await loadChromecast() })
    })
  }

  function fmtSummaryLine (f) {
    const parts = []
    if (f.container) parts.push(String(f.container).toUpperCase())
    const codecs = [f.video && f.video !== 'none' ? f.video : '', f.audio && f.audio !== 'none' ? f.audio : ''].filter(Boolean).join('+')
    if (codecs) parts.push(codecs)
    if (f.height) parts.push(f.height + 'p')
    if (f.protocol) parts.push(f.protocol)
    return parts.join(' · ') || 'unknown format'
  }

  function renderChromecast () {
    const S = getState(), st = S.chromecast?.status, active = Boolean(st?.active && st.device)
    if (!(S.cast && S.cast.session)) {
      $('tvDot').hidden = !active
      const label = active ? 'TVs: casting to ' + (st.device.name || st.device.host) : 'TVs'
      $('tvBtn').setAttribute('aria-label', label); $('tvBtn').title = label
    }
    if (!isTvsOpen()) return
    $('ccNow').hidden = !active
    if (active) {
      const pct = st.duration > 0 ? Math.max(0, Math.min(100, ((st.currentTime || 0) / st.duration) * 100)) : 0
      const clock = st.duration ? fmtClock(st.currentTime || 0) + ' / ' + fmtClock(st.duration) : fmtClock(st.currentTime || 0)
      redrawKeepingFocus($('ccNow'), [
        h('div', { class: 'label' }, 'Casting on ' + (st.device.name || st.device.host), h('span', { class: 'cc-badge' }, st.device.profile?.name || st.device.model || 'Chromecast')),
        h('strong', null, st.title || 'PearTube Stream'),
        h('div', { class: 'meta' }, (st.playerState || 'PLAYING') + ' · ' + clock),
        st.duration > 0 ? h('div', { class: 'cc-bar' }, h('i', { style: 'width:' + pct.toFixed(1) + '%' })) : null,
        h('div', { class: 'row', style: 'margin-top:10px' }, ccButtons(st))
      ])
    } else $('ccNow').replaceChildren()
    const showErr = S.chromecast?.failClosed || (st?.error ? { error: st.error, formats: st.formats || [], deviceName: st.device?.name || '' } : null)
    $('ccErr').hidden = !showErr
    $('ccErr').replaceChildren(...(showErr ? [
      h('strong', null, showErr.deviceName ? (showErr.deviceName + ': ' + showErr.error) : showErr.error),
      showErr.profile?.name ? h('span', { class: 'cc-badge' }, showErr.profile.name) : null,
      ...(showErr.formats?.length ? [h('div', { class: 'meta', style: 'margin-top:4px' }, 'Available formats on this source:'), h('ul', null, showErr.formats.slice(0, 8).map(f => h('li', null, fmtSummaryLine(f))))] : [])
    ].filter(Boolean) : []))
    const devs = ccList(), sig = JSON.stringify([active && st.device ? st.device.id : '', devs.map(d => [d.id, d.name, d.model, d.profile?.id])])
    if (sig === ccShown) return
    ccShown = sig
    redrawKeepingFocus($('ccDevices'), devs.length ? devs.map(dev => h('div', { class: 'tv-row' },
      h('span', { class: 'tv-state ' + (active && st.device?.id === dev.id ? 'playing' : 'ready'), 'aria-hidden': 'true' }),
      h('div', { class: 'text' }, h('strong', null, dev.name || dev.host, h('span', { class: 'cc-badge' }, dev.profile?.name || 'Chromecast')), h('small', null, (dev.model || 'Chromecast') + ' · ' + dev.host))))
      : [h('p', { class: 'empty' }, 'No Chromecasts discovered yet. Click Scan TVs or add an IP.')])
  }

  const CAST_SVG_PATHS = {
    rew: 'M12 5a7 7 0 1 1-6.7 9M12 5L9 2M12 5l-3 3',
    fwd: 'M12 5a7 7 0 1 0 6.7 9M12 5l3-3M12 5l3 3',
    play: 'M8 5.5v13l11-6.5z',
    pause: 'M7 5h3.5v14H7zM13.5 5H17v14h-3.5z',
    stop: 'M6 6h12v12H6z',
    audio: 'M11 5L6 9H3v6h3l5 4V5zM15.5 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12',
    subs: 'M4 6h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1zM7 13h4M13 13h4M7 10h2M11 10h6'
  }

  function castSvg (name, filled = false) {
    return netSvg('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' },
      netSvg('path', filled
        ? { d: CAST_SVG_PATHS[name] || '', fill: 'currentColor', stroke: 'none' }
        : { d: CAST_SVG_PATHS[name] || '', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.65', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }))
  }

  const castTrackShort = (t, idx) => (!t ? 'Off' : (t.language || t.title || ('Track ' + (idx + 1))).slice(0, 10))

  function cycleCastAudio (state, audioTracks) {
    if (!audioTracks.length) return
    castControl({ action: 'selectAudio', stream: audioTracks[(audioTracks.findIndex(t => t.stream === state.audio) + 1) % audioTracks.length].stream })
  }

  function cycleCastSub (state, subTracks) {
    if (!subTracks.length) return
    const curIdx = subTracks.findIndex(t => t.stream === state.subtitle)
    let stream = -1
    if (curIdx === -1) stream = subTracks[0].stream
    else if (curIdx + 1 < subTracks.length) stream = subTracks[curIdx + 1].stream
    castControl({ action: 'selectSubtitle', stream })
  }

  function castStatusBadge (state) {
    if (state.buffering) return 'Buffering'
    if (state.playing) return 'Playing on TV'
    return 'Paused on TV'
  }

  function renderCast () {
    const c = getState().cast, session = c && c.session, label = session ? 'TVs: playing on ' + session.receiverName : 'TVs'
    $('tvDot').hidden = !session
    $('tvBtn').setAttribute('aria-label', label); $('tvBtn').title = label
    renderCastBar()
    if (!isTvsOpen()) return
    $('castNow').hidden = !session
    if (session) {
      const state = session.state || {}, paused = state.paused === true || state.playing === false
      const posSec = Math.max(0, (Number(state.positionMs) || 0) / 1000), durSec = Math.max(0, (Number(state.durationMs) || 0) / 1000)
      const kids = [
        h('div', { class: 'cast-head' },
          h('div', { class: 'cast-head-meta' }, h('span', { class: paused ? 'cast-dot paused' : 'cast-dot', 'aria-hidden': 'true' }), h('span', { class: 'cast-where' }, (session.receiverName || 'TV') + ' · ' + castStatusBadge(state))),
          h('button', { class: 'cast-stop-ic', 'data-fk': 'cast-stop', 'aria-label': 'Stop TV playback', title: 'Stop', onclick: e => act(e.currentTarget, async () => { getState().cast = await api('/v1/cast/stop', { body: {} }); renderCast() }) }, castSvg('stop', true))),
        h('div', { class: 'cast-now-title' }, (state.entry && state.entry.title) || state.title || 'A film')
      ]
      if (durSec > 0) {
        kids.push(h('div', { class: 'cast-scrub' },
          h('input', { type: 'range', min: '0', max: String(Math.round(durSec)), value: String(Math.min(Math.round(durSec), Math.round(posSec))), 'data-fk': 'cast-seek', 'aria-label': 'TV playback position', onchange: ev => castControl({ action: 'seek', positionMs: Math.round(Number(ev.currentTarget.value) * 1000) }) }),
          h('div', { class: 'cast-times' }, h('span', null, fmtClock(posSec)), h('strong', null, 'Ends at ' + fmtEndsAtClock(Math.max(0, durSec - posSec))), h('span', null, fmtClock(durSec)))))
      } else if (posSec > 0) kids.push(h('div', { class: 'meta' }, fmtClock(posSec)))
      const tracks = Array.isArray(state.tracks) ? state.tracks : []
      const trackBtn = ({ kind, fk, aria, icon, fallback, curId, onCycle }) => {
        const list = tracks.filter(t => t.kind === kind)
        if (!list.length) return h('span', { style: 'min-width:44px', 'aria-hidden': 'true' })
        const ci = list.findIndex(t => t.stream === curId)
        return h('button', { class: 'cast-ic', 'data-fk': fk, 'aria-label': aria, onclick: () => onCycle(state, list) }, castSvg(icon), h('span', null, ci >= 0 ? castTrackShort(list[ci], ci) : fallback))
      }
      kids.push(h('div', { class: 'cast-transport' },
        trackBtn({ kind: 'audio', fk: 'cast-audio', aria: 'Switch audio track', icon: 'audio', fallback: 'Audio', curId: state.audio, onCycle: cycleCastAudio }),
        h('button', { class: 'cast-ic', 'data-fk': 'cast-back', 'aria-label': 'Back 15 seconds', onclick: () => castControl({ action: 'skip', deltaMs: -15000 }) }, castSvg('rew'), h('span', null, '15s')),
        h('button', { class: 'cast-play-disc', 'data-fk': 'cast-play', 'aria-label': paused ? 'Play' : 'Pause', onclick: () => castControl({ action: 'togglePlay' }) }, castSvg(paused ? 'play' : 'pause', true)),
        h('button', { class: 'cast-ic', 'data-fk': 'cast-fwd', 'aria-label': 'Forward 15 seconds', onclick: () => castControl({ action: 'skip', deltaMs: 15000 }) }, castSvg('fwd'), h('span', null, '15s')),
        trackBtn({ kind: 'subtitle', fk: 'cast-sub', aria: 'Switch subtitles', icon: 'subs', fallback: 'Off', curId: state.subtitle, onCycle: cycleCastSub })))
      redrawKeepingFocus($('castNow'), kids)
    } else $('castNow').replaceChildren()
    const tvs = tvList(), sig = JSON.stringify([Boolean(c), tvs.map(tv => [tv.id, tv.name, tvState(tv).word])])
    if (sig === tvsShown) return
    tvsShown = sig
    $('pairForm').hidden = !c
    redrawKeepingFocus($('tvs'), tvs.length ? tvs.map(tvRow) : [h('p', { class: 'empty' }, c ? 'No TVs yet.' : 'TVs are not available on this relay.')])
  }

  function tvRow (tv) {
    const st = tvState(tv)
    const ask = h('small', { class: 'del-ask', role: 'status', hidden: true }, 'Pairing again needs its code.')
    const b = h('button', { class: 'btn quiet', 'data-fk': 'forget-' + tv.id })
    armDelete(b, () => { b.textContent = 'Forget' }, ask, async () => {
      await api('/v1/cast/receivers/' + encodeURIComponent(tv.id), { method: 'DELETE' })
      await loadCast()
    })
    return h('div', { class: 'tv-row' },
      h('span', { class: 'tv-state' + (st.dot ? ' ' + st.dot : ''), 'aria-hidden': 'true' }),
      h('div', { class: 'text' }, h('strong', null, tv.name || 'TV'), h('small', null, st.word), ask),
      b)
  }

  return { tvList, ccList, fmtEndsAtClock, tvState, openTvs, wireCastControls, renderCastBar, renderChromecast, renderCast }
}
