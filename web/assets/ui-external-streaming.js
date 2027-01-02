// External streaming providers, indexers, unified search, and settings UI controller.

export function createExternalStreaming (deps) {
  const {
    $, h, api, act, toast, say, infoItem, size, plural, fold, openOverlay, closeOverlay,
    primeAudioGesture, clearVideoQueue, updateVideoQueueControls, prewarmNextVideo,
    setVideoQueue, enqueueVideo, startCatalogSeriesQueue, openPlayer, play, playRelayEntry,
    publicFileId, isEpisodeWatched, shuffleForSession, catalogRanked, rememberEntrySource,
    refresh, getState, isNeedsToken, getTab, getPlayerEntry
  } = deps

  let extCfg = null
  let extCfgLoaded = false
  let extCfgPromise = null
  let extSourcesSeq = 0
  let unifiedSearchSeq = 0

  const DEBRID_LABELS = {
    realdebrid: 'Real-Debrid',
    torbox: 'TorBox',
    alldebrid: 'AllDebrid',
    premiumize: 'Premiumize',
    debridlink: 'Debrid-Link',
    torrin: 'Torrin'
  }
  const INDEXER_LABELS = {
    stremio: 'Stremio addon (Torrentio / Comet / AIOStreams)',
    torznab: 'Torznab (Prowlarr / Jackett)',
    newznab: 'Newznab (Usenet indexer)',
    zilean: 'Zilean',
    nyaa: 'Nyaa'
  }

  function normalizePlayReply (r) {
    const isPeartube = Boolean(r && (r.mode === 'peartube' || r.kind === 'peartube') && r.entry)
    const token = (r && (r.token || r.streamToken)) || ''
    let canSave = false
    if (r && typeof r.canSaveToPearTube === 'boolean') canSave = r.canSaveToPearTube
    else if (r && typeof r.canSave === 'boolean') canSave = r.canSave
    return { isPeartube, token, canSave }
  }

  function setExtCfg (cfg) {
    extCfg = cfg
    extCfgLoaded = true
    const card = $('externalSettingsCard')
    if (getTab() === 'settings' && card && !card.contains(document.activeElement)) paintExternalSettings()
  }

  async function loadExternalConfig () {
    const S = getState()
    if (!S.settings || isNeedsToken() || S.status.settingsOpen === false) return extCfg
    if (extCfgPromise) return extCfgPromise
    extCfgPromise = api('/v1/external/config').then(cfg => {
      extCfg = cfg
      extCfgLoaded = true
      const card = $('externalSettingsCard')
      if (card && !card.contains(document.activeElement)) paintExternalSettings()
      return extCfg
    }).catch(err => {
      console.debug('loadExternalConfig:', err)
      return extCfg
    }).finally(() => {
      extCfgPromise = null
    })
    return extCfgPromise
  }

  async function ensureExternalConfig () {
    const S = getState()
    if (extCfgLoaded || isNeedsToken() || S.status.settingsOpen === false) return extCfg
    if (!S.settings) {
      try {
        S.settings = await api('/v1/settings')
      } catch (err) {
        console.debug('ensureExternalConfig settings:', err)
        return extCfg
      }
    }
    return loadExternalConfig()
  }

  function extTitleBody (item) {
    return {
      id: item.id, imdbId: item.imdbId, type: item.type || 'movie', title: item.title,
      year: item.year || null, season: item.season ?? null, episode: item.episode ?? null
    }
  }

  function extPlayerEntry (norm, r, meta, fallbackTitle) {
    return {
      key: 'ext:' + norm.token,
      id: meta.id || (meta.imdbId ? ('imdb:' + meta.imdbId) : ''),
      title: (meta.title || fallbackTitle || 'Stream') + (r.provider ? ' · ' + r.provider : ''),
      streamUrl: r.streamUrl, externalToken: norm.token, canSaveToPearTube: norm.canSave,
      homeRelayConfigured: Boolean(r.homeRelayConfigured),
      year: meta.year || null, season: meta.season ?? null, episode: meta.episode ?? null
    }
  }

  const runAction = (btn, fn) => (btn ? act(btn, fn) : fn().catch(err => toast(err.message)))

  async function putExtCfg (patch, msg) {
    extCfg = await api('/v1/external/config', { method: 'PUT', body: patch })
    paintExternalSettings()
    if (msg) say('extCfgMsg', msg)
  }

  async function playExternalTitle (item, btn, fromQueue = false) {
    if (!fromQueue) primeAudioGesture()
    return runAction(btn, async () => {
      if (!fromQueue) {
        clearVideoQueue()
        const isMovie = (item.type === 'movie') || (!item.type && item.season == null && item.episode == null)
        if (!isMovie && Array.isArray(item.related) && item.related.length) {
          const nextItems = [], seen = new Set([item.id || item.imdbId || item.title])
          for (const rel of item.related) {
            const rk = rel && (rel.id || rel.imdbId || rel.title)
            if (!rk || seen.has(rk) || isEpisodeWatched(rel)) continue
            seen.add(rk)
            nextItems.push({ kind: 'external', item: rel, title: rel.title || rel.id || 'Next video', sub: rel.sub || 'Related', id: rel.id || rk })
            if (nextItems.length >= 25) break
          }
          if (nextItems.length) {
            setVideoQueue(
              [{ kind: 'external', item, title: item.title || item.id || 'Video', sub: item.sub || '', id: item.id || '' }, ...nextItems],
              0, false, item.feedTitle || item.title || 'Up next'
            )
            updateVideoQueueControls(); prewarmNextVideo()
          }
        }
      }
      toast('Finding best stream…')
      const r = await api('/v1/external/play', { body: extTitleBody(item) }), norm = normalizePlayReply(r)
      openPlayer(norm.isPeartube ? r.entry : extPlayerEntry(norm, r, item), 0)
    })
  }

  const saveExternalStream = (payload, btn) => runAction(btn, async () => {
    const r = await api('/v1/external/save', { body: payload })
    toast(r.target === 'relay' ? 'Queued on Home Relay: ' + r.title : 'Saving to PearTube: ' + r.title); refresh()
  })

  function collectPearTubeSourceRows (r) {
    const seen = new Set(), out = []
    const rawList = Array.isArray(r.peartubeHits) && r.peartubeHits.length
      ? r.peartubeHits
      : [...((r.peartube && r.peartube.library) || []).map(e => ({ ...e, sourceKind: 'peartube-library' })),
          ...((r.peartube && r.peartube.global) || []).map(e => ({ ...e, sourceKind: 'peartube-global' }))]
    for (const e of rawList) {
      const isGlobal = e.sourceKind === 'peartube-global' || (!e.streamUrl && Boolean(e.magnetUrl))
      const k = (isGlobal ? 'g:' : 'l:') + (e.key || e.id || e.magnetUrl || '')
      if (!seen.has(k)) { seen.add(k); out.push({ entry: e, isGlobal }) }
    }
    return out
  }

  function candidateKindLabel (c) {
    if (c.cached) return 'Cached'
    if (c.kind === 'nzb') return 'Usenet'
    if (c.sourceKind === 'p2p-magnet') return 'P2P Magnet'
    return 'Magnet'
  }

  function externalCandidateRow (c, meta, homeRelayConfigured, msgId, onPlayResolve) {
    const metaBits = [
      candidateKindLabel(c), ...(c.badges || []), size(c.sizeBytes),
      c.seeders ? c.seeders + ' peers' : '', c.relays ? plural(c.relays, 'relay', 'relays') : '',
      (c.indexers || []).join(', ')
    ].filter(Boolean)
    const itemTitle = meta.title || c.title || 'Stream'
    const itemId = meta.id || (c.imdbId ? ('imdb:' + c.imdbId) : '')
    return infoItem(c.title, metaBits.join(' · ') + (c.rejectedReason ? ' (' + c.rejectedReason + ')' : ''), [
      h('button', { class: 'btn primary', onclick: ev => {
        primeAudioGesture()
        return act(ev.currentTarget, async () => {
          const res = await api('/v1/external/resolve', { body: { candidateId: c.id } })
          const norm = normalizePlayReply(res)
          if (onPlayResolve) await onPlayResolve()
          if (!(meta && meta.season != null && meta.episode != null)) clearVideoQueue()
          openPlayer(extPlayerEntry(norm, res, { ...meta, id: itemId, title: itemTitle }), 0)
        }, msgId)
      } }, 'Play'),
      h('button', { class: 'btn', onclick: ev => saveExternalStream({ candidateId: c.id, id: itemId, title: itemTitle, year: meta.year || null, season: meta.season ?? null, episode: meta.episode ?? null }, ev.currentTarget) }, homeRelayConfigured ? 'Save to Relay' : 'Save to PearTube')
    ])
  }

  function pearTubeSourceRow ({ entry: e, isGlobal }, msgId, onPlayResolve) {
    const meta = isGlobal
      ? ['PearTube P2P', e.relays ? plural(e.relays, 'relay', 'relays') : ''].filter(Boolean).join(' · ')
      : 'PearTube Library' + ((e.local || (e.size > 0 && e.cachedBytes >= e.size)) ? ' · Saved here' : ' · P2P')
    return infoItem(e.title || e.id, meta, h('button', { class: 'btn primary', onclick: ev => act(ev.currentTarget, async () => {
      const entry = e.streamUrl ? e : (await api('/v1/open', { body: { uri: e.magnetUrl } })).entry
      if (!e.streamUrl) refresh()
      if (onPlayResolve) await onPlayResolve()
      if (isGlobal || publicFileId(entry)) playRelayEntry(entry)
      else play(entry, 0)
    }, msgId) }, 'Play'))
  }

  function buildExtSourceRows (r, meta, msgId, onPlayResolve) {
    return [
      ...collectPearTubeSourceRows(r).map(hit => pearTubeSourceRow(hit, msgId, onPlayResolve)),
      ...(r.candidates || []).map(c => externalCandidateRow(c, meta, r.homeRelayConfigured, msgId, onPlayResolve))
    ]
  }

  async function streamExternalSearch (body, onUpdate, isCurrent) {
    let r = await api('/v1/external/search', { body: { ...body, partial: true } })
    for (;;) {
      if (!isCurrent()) return null
      onUpdate(r)
      if (!r || !r.searchId || r.complete !== false) return r
      r = await api('/v1/external/search', { body: { ...body, partial: true, searchId: r.searchId, version: r.version } })
    }
  }

  function emptySourcesText (r) {
    if (r.errors?.length) return r.errors.map(x => x.indexer + ': ' + x.error).join('; ')
    if (r.warnings?.length) return r.warnings.join('; ')
    return 'No sources found. Configure indexers in Settings.'
  }

  async function openExternalSources (item, trigger) {
    const dlg = $('extSourcesDlg')
    if (!dlg) return
    const seq = ++extSourcesSeq
    $('extSourcesTitle').textContent = (item.title || item.imdbId || 'Title') + ' — Sources'
    say('extSourcesMsg', 'Searching PearTube and configured indexers…')
    $('extSourcesList').replaceChildren()
    openOverlay(dlg, trigger)
    try {
      await streamExternalSearch(extTitleBody(item), r => {
        const rows = buildExtSourceRows(r, item, 'extSourcesMsg', () => closeOverlay('ui'))
        const more = r.complete === false ? ' Still asking ' + (r.pending || []).join(', ') + '…' : ''
        if (!rows.length) {
          say('extSourcesMsg', more ? 'Searching…' + more : emptySourcesText(r))
          return
        }
        say('extSourcesMsg', plural(rows.length, 'source', 'sources') + ' found.' + more)
        $('extSourcesList').replaceChildren(...rows)
      }, () => seq === extSourcesSeq && dlg.open)
    } catch (err) {
      if (seq === extSourcesSeq) say('extSourcesMsg', err.message, true)
    }
  }

  function renderCatalogItemRow (item) {
    const sub = [item.year ? String(item.year) : '', item.type === 'series' ? 'Series' : 'Movie', item.rating ? 'IMDb ' + item.rating : '', item.inLibrary ? 'In PearTube' : ''].filter(Boolean).join(' · ')
    return infoItem(item.title, sub, item.type === 'series'
      ? [
          h('button', { class: 'btn primary', onclick: ev => startCatalogSeriesQueue(item, false, ev.currentTarget) }, 'Play'),
          h('button', { class: 'btn', onclick: ev => startCatalogSeriesQueue(item, true, ev.currentTarget) }, 'Shuffle'),
          h('button', { class: 'btn quiet', onclick: ev => openExternalSources({ ...item, season: 1, episode: 1, id: item.id + ':s01e01' }, ev.currentTarget) }, 'Sources S1E1')
        ]
      : [
          h('button', { class: 'btn primary', onclick: ev => playExternalTitle(item, ev.currentTarget) }, 'Play'),
          h('button', { class: 'btn', onclick: () => enqueueVideo({ kind: 'external', item, title: item.title, sub: item.year ? String(item.year) : 'Movie', id: item.id }) }, 'Queue'),
          h('button', { class: 'btn quiet', onclick: ev => openExternalSources(item, ev.currentTarget) }, 'Sources')
        ])
  }

  async function loadExtBrowse (type, btn) {
    if ($('extBrowseMovies')) $('extBrowseMovies').setAttribute('aria-pressed', String(type === 'movie'))
    if ($('extBrowseSeries')) $('extBrowseSeries').setAttribute('aria-pressed', String(type === 'series'))
    say('extBrowseMsg', 'Loading catalog…')
    $('extBrowseList').replaceChildren()
    try {
      const r = await api('/v1/catalog/browse?type=' + encodeURIComponent(type) + '&list=top')
      const items = shuffleForSession((r && r.items) || [], 'ext_browse:' + type)
      if (!items.length) { say('extBrowseMsg', r && r.note ? r.note : 'No catalog titles returned.'); return }
      say('extBrowseMsg', '')
      $('extBrowseList').replaceChildren(...items.slice(0, 24).map(renderCatalogItemRow))
    } catch (err) {
      say('extBrowseMsg', err.message, true)
    }
    if (btn) btn.blur()
  }

  function parseUnifiedFindQuery (words) {
    const trimmed = String(words || '').trim()
    const imdbMatch = /^(?:imdb:)?(tt\d{5,10})(?::s(\d{1,2})e(\d{1,3})|:(\d{1,2}):(\d{1,3}))?$/i.exec(trimmed)
    if (imdbMatch) {
      const imdbId = imdbMatch[1].toLowerCase()
      const season = imdbMatch[2] || imdbMatch[4]
      const episode = imdbMatch[3] || imdbMatch[5]
      if (season && episode) {
        return {
          id: 'imdb:' + imdbId + ':s' + String(Number(season)).padStart(2, '0') + 'e' + String(Number(episode)).padStart(2, '0'),
          imdbId, type: 'series', season: Number(season), episode: Number(episode), title: imdbId, query: trimmed
        }
      }
      return { id: 'imdb:' + imdbId, imdbId, title: imdbId, query: trimmed }
    }
    const ep = /\bS(\d{1,2})E(\d{1,3})\b/i.exec(trimmed)
    if (ep) return { query: trimmed, title: trimmed, type: 'series', season: Number(ep[1]), episode: Number(ep[2]) }
    return { query: trimmed, title: trimmed }
  }

  async function searchUnifiedStreams (words) {
    const wrap = $('extUnifiedWrap'), list = $('extUnifiedResults')
    if (!wrap || !list) return
    const seq = ++unifiedSearchSeq
    const hasWord = fold(words).split(' ').some(w => w.length >= 2)
    const parsed = parseUnifiedFindQuery(words)
    if (!words || !extCfg || !extCfg.capabilities || !extCfg.capabilities.ready || (!hasWord && !parsed.imdbId)) {
      wrap.hidden = true; list.replaceChildren(); return
    }
    wrap.hidden = false
    say('extUnifiedMsg', 'Searching streams and magnets…')
    list.replaceChildren()
    try {
      await streamExternalSearch(parsed, r => {
        const rows = buildExtSourceRows(r, parsed, 'extUnifiedMsg', null)
        const more = r.complete === false ? ' Still asking ' + (r.pending || []).join(', ') + '…' : ''
        if (!rows.length) {
          if (more) return say('extUnifiedMsg', 'Searching…' + more)
          wrap.hidden = true; list.replaceChildren(); return
        }
        say('extUnifiedMsg', plural(rows.length, 'stream', 'streams') + ' found.' + more)
        list.replaceChildren(...rows.slice(0, 24))
      }, () => seq === unifiedSearchSeq)
    } catch (err) {
      if (seq === unifiedSearchSeq) say('extUnifiedMsg', err.message, true)
    }
  }

  async function searchExternalCatalog (words) {
    const wrap = $('extCatalogWrap'), list = $('extCatalogResults')
    if (!wrap || !list) return
    await ensureExternalConfig()
    if (!words || !extCfg || !extCfg.capabilities || !extCfg.capabilities.ready) {
      wrap.hidden = true; list.replaceChildren()
      const uWrap = $('extUnifiedWrap')
      if (uWrap) uWrap.hidden = true
      return
    }
    searchUnifiedStreams(words)
    wrap.hidden = false
    say('extCatalogMsg', 'Searching movies and shows…')
    list.replaceChildren()
    try {
      const parsed = parseUnifiedFindQuery(words)
      const [m, s, detail] = await Promise.all([
        api('/v1/catalog/browse?type=movie&q=' + encodeURIComponent(words)).catch(err => { console.debug('catalog movie:', err); return { items: [] } }),
        api('/v1/catalog/browse?type=series&q=' + encodeURIComponent(words)).catch(err => { console.debug('catalog series:', err); return { items: [] } }),
        parsed.imdbId ? api('/v1/catalog/title/' + encodeURIComponent(parsed.imdbId) + '?optional=1').catch(err => { console.debug('catalog detail:', err); return null }) : Promise.resolve(null)
      ])
      const items = catalogRanked(m.items || [], s.items || [], words, 12)
      if (detail && detail.imdbId && !items.some(i => i.imdbId === detail.imdbId)) items.unshift(detail)
      if (!items.length) { say('extCatalogMsg', 'No matching movies or shows.'); return }
      say('extCatalogMsg', '')
      list.replaceChildren(...items.map(renderCatalogItemRow))
    } catch (err) {
      say('extCatalogMsg', err.message, true)
    }
  }

  function torrentEngineLabel (t) {
    const mode = t && t.mode ? t.mode : ''
    if (mode === 'embedded' || (t && t.available && mode !== 'http-engine')) return 'Embedded BitTorrent engine ready'
    if (mode === 'http-engine') return 'HTTP BitTorrent engine ready'
    if (mode === 'disabled') return 'BitTorrent disabled'
    return 'BitTorrent unavailable'
  }

  function paintExternalSettings () {
    const host = $('extSettingsDyn')
    if (!host) return
    if (!extCfgLoaded) { host.replaceChildren(h('div', { class: 'hint' }, 'Loading providers…')); return }
    if (!extCfg) { host.replaceChildren(h('div', { class: 'hint' }, 'External providers unavailable.')); return }
    const parts = [], caps = extCfg.capabilities || {}, tCap = caps.torrent || {}, tCfg = extCfg.torrent || {}
    const priv = Boolean(getState().status.privateRouting)
    let magnetState = 'off'
    if (caps.p2pMagnetIndex) magnetState = 'active'
    else if (priv) magnetState = 'Off with private routing'
    const btStats = [
      torrentEngineLabel(tCap),
      tCap.activeTorrents ? plural(tCap.activeTorrents, 'active torrent', 'active torrents') : '0 active torrents',
      tCap.cacheMaxBytes ? (size(tCap.cacheBytes || 0) + ' / ' + size(tCap.cacheMaxBytes) + ' cache') : '',
      'P2P magnet index: ' + magnetState
    ].filter(Boolean).join(' · ')

    parts.push(h('div', { class: 'panel', style: 'margin-bottom:8px' },
      h('div', { class: 'row', style: 'align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap' },
        h('div', { class: 'info', style: 'min-width:0;max-width:100%' },
          h('div', { class: 'name' }, 'BitTorrent & P2P Magnet Index'),
          h('div', { class: 'meta wrap' }, btStats)),
        h('button', { class: 'btn', type: 'button', onclick: ev => act(ev.currentTarget, async () => {
          const res = await api('/v1/external/test', { body: { kind: 'torrent' } })
          toast(res.detail || 'Embedded BitTorrent ready')
        }, 'extCfgMsg') }, 'Test BitTorrent'))))

    const btEnabled = h('input', { id: 'extTorrentEnabled', type: 'checkbox', role: 'switch', name: 'torrentEnabled', checked: tCfg.enabled !== false })
    const btCacheMb = h('input', { id: 'extTorrentCacheMb', type: 'number', min: '64', max: '32768', name: 'cacheMaxMb', placeholder: '2048', value: String(tCfg.cacheMaxMb || 2048) })
    const btSeeding = h('input', { id: 'extTorrentSeeding', type: 'checkbox', role: 'switch', name: 'seedingEnabled', checked: Boolean(tCfg.seedingEnabled) })
    const btUploadKbps = h('input', { id: 'extTorrentUploadKbps', type: 'number', min: '0', max: '1000000', name: 'maxUploadKbps', placeholder: '0', value: String(tCfg.maxUploadKbps || 0) })
    const btRatio = h('input', { id: 'extTorrentRatio', type: 'number', min: '0', max: '100', step: '0.1', name: 'seedRatioLimit', placeholder: '1.0', value: String(tCfg.seedRatioLimit ?? 1.0) })
    const btDht = h('input', { id: 'extTorrentDht', type: 'checkbox', role: 'switch', name: 'dhtEnabled', checked: !priv && tCfg.dhtEnabled !== false, disabled: priv })
    const shareMagnet = h('input', { id: 'extShareMagnetIndex', type: 'checkbox', role: 'switch', name: 'shareMagnetIndex', checked: !priv && extCfg.shareMagnetIndex !== false, disabled: priv })
    const allowClearnet = priv ? h('input', { id: 'extAllowClearnet', type: 'checkbox', role: 'switch', name: 'allowExternalOverClearnet', checked: Boolean(extCfg.allowExternalOverClearnet) }) : null

    const btSwitchRow = (labelText, inputEl) => h('div', { class: 'setting' }, h('div', { class: 'what' }, h('span', null, labelText)), h('label', { class: 'switch' }, inputEl))
    const btNumRow = (idFor, labelText, inputEl) => h('div', { class: 'setting' }, h('div', { class: 'what' }, h('label', { for: idFor }, labelText)), h('div', { class: 'control narrow' }, inputEl))
    const btForm = h('form', { id: 'extTorrentForm', class: 'panel', style: 'margin-bottom:8px' },
      btSwitchRow('Enable embedded BitTorrent engine', btEnabled),
      btNumRow('extTorrentCacheMb', 'BitTorrent cache limit (MB)', btCacheMb),
      btSwitchRow('Seed downloaded torrent pieces', btSeeding),
      btNumRow('extTorrentUploadKbps', 'Max upload speed (KB/s, 0 = unlimited)', btUploadKbps),
      btNumRow('extTorrentRatio', 'Seed ratio limit', btRatio),
      btSwitchRow('Enable BitTorrent DHT' + (priv ? ' (off with private routing)' : ''), btDht),
      btSwitchRow('Share P2P magnet index with PearTube peers' + (priv ? ' (off with private routing)' : ''), shareMagnet),
      allowClearnet ? btSwitchRow('Allow external providers while private routing is on', allowClearnet) : null,
      h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { class: 'btn primary', type: 'submit' }, 'Save BitTorrent & P2P settings')))
    btForm.onsubmit = ev => {
      ev.preventDefault()
      const torrentPatch = {
        enabled: btEnabled.checked, cacheMaxMb: Number(btCacheMb.value) || 2048,
        seedingEnabled: btSeeding.checked, maxUploadKbps: Number(btUploadKbps.value) || 0,
        seedRatioLimit: Number(btRatio.value) || 0
      }
      if (!priv) torrentPatch.dhtEnabled = btDht.checked
      const patch = { torrent: torrentPatch }
      if (!priv) patch.shareMagnetIndex = shareMagnet.checked
      if (allowClearnet) patch.allowExternalOverClearnet = allowClearnet.checked
      act(btForm.querySelector('button[type=submit]'), () => putExtCfg(patch, 'BitTorrent & P2P settings saved.'), 'extCfgMsg')
    }
    parts.push(btForm)

    const extListSection = ({ labelText, list, kind, cfgKey, nameFn, metaFn, okText }) => {
      const rows = (list || []).map(x => infoItem(nameFn(x), metaFn(x), [
        h('button', { class: 'btn', onclick: ev => act(ev.currentTarget, async () => toast((await api('/v1/external/test', { body: { kind, id: x.id } })).detail || okText), 'extCfgMsg') }, 'Test'),
        h('button', { class: 'btn quiet', onclick: ev => act(ev.currentTarget, () => putExtCfg({ [cfgKey]: extCfg[cfgKey].filter(y => y.id !== x.id) }), 'extCfgMsg') }, 'Remove')
      ]))
      return h('div', { class: 'field' }, h('label', null, labelText), rows.length ? h('div', { class: 'list' }, rows) : h('div', { class: 'hint' }, 'None configured yet.'))
    }
    parts.push(
      extListSection({ labelText: 'Debrid providers', list: extCfg.debrid, kind: 'debrid', cfgKey: 'debrid', nameFn: d => d.name + ' (' + (DEBRID_LABELS[d.type] || d.type) + ')', metaFn: d => (d.hasApiKey ? 'Key ' + d.apiKeyPreview : 'No API key'), okText: 'Connected' }),
      extListSection({ labelText: 'Magnet & NZB indexers', list: extCfg.indexers, kind: 'indexer', cfgKey: 'indexers', nameFn: ix => ix.name + ' (' + ix.type + ')', metaFn: ix => ix.url, okText: 'Indexer reachable' }))

    const summary = [plural(caps.debridCount || 0, 'debrid', 'debrid'), plural(caps.indexerCount || 0, 'indexer', 'indexers'), caps.usenetReady ? 'Usenet ready' : '', caps.homeRelayConfigured ? 'Home relay linked' : ''].filter(Boolean).join(' · ')
    parts.push(h('div', { class: 'meta wrap', style: 'margin-bottom:8px' }, summary || 'Not configured'))
    host.replaceChildren(...parts)
  }

  function externalSettingsCard () {
    const dyn = h('div', { id: 'extSettingsDyn' }), msg = h('div', { class: 'msg', id: 'extCfgMsg', role: 'status' })
    const field = (idFor, lbl, ...kids) => h('div', { class: 'field' }, h('label', { for: idFor }, lbl), ...kids)
    const extPanel = (fields, onSave) => {
      const f = h('form', { class: 'panel', style: 'margin-top:8px' }, ...fields)
      f.onsubmit = ev => { ev.preventDefault(); onSave(f.querySelector('button[type=submit]')) }
      return f
    }
    const dType = h('select', { id: 'extDebridType' }, ...Object.entries(DEBRID_LABELS).map(([k, v]) => h('option', { value: k }, v)))
    const dKey = h('input', { id: 'extDebridKey', type: 'password', autocomplete: 'off', placeholder: 'e.g. rd_api_token_1234' })
    const addDebridForm = extPanel([
      field('extDebridType', 'Add debrid provider', dType),
      field('extDebridKey', 'Debrid API key', h('div', { class: 'row' }, dKey, h('button', { class: 'btn primary', type: 'submit' }, 'Add')))
    ], btn => {
      const key = dKey.value.trim()
      if (!key) return say('extCfgMsg', 'Paste an API key first.', true)
      act(btn, async () => { await putExtCfg({ debrid: [...(extCfg?.debrid || []), { type: dType.value, name: DEBRID_LABELS[dType.value] || dType.value, apiKey: key }] }, 'Debrid provider saved.'); dKey.value = '' }, 'extCfgMsg')
    })

    const iType = h('select', { id: 'extIxType' }, ...Object.entries(INDEXER_LABELS).map(([k, v]) => h('option', { value: k }, v)))
    const iUrl = h('input', { id: 'extIxUrl', type: 'url', spellcheck: 'false', placeholder: 'https://torrentio.strem.fun' })
    const iKey = h('input', { id: 'extIxKey', type: 'password', autocomplete: 'off', placeholder: 'Optional API key for Torznab/Newznab' })
    const addIxForm = extPanel([
      field('extIxType', 'Add indexer', iType), field('extIxUrl', 'Indexer URL', iUrl),
      field('extIxKey', 'Indexer API key', h('div', { class: 'row' }, iKey, h('button', { class: 'btn primary', type: 'submit' }, 'Add')))
    ], btn => {
      const url = iUrl.value.trim()
      if (!url) return say('extCfgMsg', 'Enter an indexer URL first.', true)
      act(btn, async () => { await putExtCfg({ indexers: [...(extCfg?.indexers || []), { type: iType.value, name: iType.value, url, apiKey: iKey.value.trim() }] }, 'Indexer saved.'); iUrl.value = ''; iKey.value = '' }, 'extCfgMsg')
    })

    const hrUrl = h('input', { id: 'extHomeRelayUrl', type: 'url', spellcheck: 'false', placeholder: 'http://192.168.1.50:8174', value: extCfg?.homeRelay?.url || '' })
    const hrTok = h('input', { id: 'extHomeRelayToken', type: 'password', autocomplete: 'off', placeholder: 'Optional relay access token' })
    const hrForm = extPanel([
      field('extHomeRelayUrl', 'Home relay for Save to PearTube', hrUrl, h('div', { class: 'hint' }, 'With a URL set, this device also connects directly to that relay when both are at home.')),
      field('extHomeRelayToken', 'Home relay token', h('div', { class: 'row' }, hrTok, h('button', { class: 'btn', type: 'submit' }, 'Save relay')))
    ], btn => {
      const url = hrUrl.value.trim(), cur = extCfg?.homeRelay || {}
      act(btn, async () => { await putExtCfg({ homeRelay: { enabled: url === cur.url ? Boolean(cur.enabled) : Boolean(url), url, apiToken: hrTok.value.trim() } }, url ? 'Home relay saved.' : 'Home relay cleared.'); hrTok.value = '' }, 'extCfgMsg')
    })

    return h('div', { class: 'card', id: 'externalSettingsCard' },
      h('h3', null, 'Streaming providers & indexers'),
      h('div', { class: 'hint', style: 'margin:-2px 0 6px' }, 'Play titles not yet seeded on PearTube, then save if desired.'),
      dyn, addDebridForm, addIxForm, hrForm, msg)
  }

  function wireExternalButtons () {
    if ($('extBrowseMovies')) $('extBrowseMovies').onclick = ev => loadExtBrowse('movie', ev.currentTarget)
    if ($('extBrowseSeries')) $('extBrowseSeries').onclick = ev => loadExtBrowse('series', ev.currentTarget)
    if ($('pSavePtBtn')) {
      $('pSavePtBtn').onclick = ev => {
        const playerEntry = getPlayerEntry()
        if (!playerEntry) return
        const dw = playerEntry._discoverWatch
        if (dw) {
          const btn = ev.currentTarget, useAudio = dw.source === 'soundcloud'
          const payload = { id: dw.acquireId || dw.id, title: dw.title || playerEntry.title || 'Video', source: { url: dw.webpageUrl || playerEntry.id, page: true, audio: useAudio } }
          if (useAudio) payload.music = { title: payload.title, artist: dw.creator?.name || 'SoundCloud' }
          act(btn, async () => {
            const job = await api('/v1/acquire', { body: payload })
            const S = getState()
            if (!useAudio && dw.source === 'youtube' && payload.id && dw.webpageUrl) rememberEntrySource(payload.id, dw.webpageUrl)
            if (job && job.jobId && !S.jobs.some(j => j.jobId === job.jobId)) S.jobs.unshift(job)
            dw.inLibrary = true; btn.disabled = true; btn.textContent = 'Saving to PearTube…'
            toast('Saving “' + payload.title + '” to PearTube'); refresh()
          })
          return
        }
        if (!playerEntry.externalToken) return
        saveExternalStream({
          token: playerEntry.externalToken, id: playerEntry.id, title: String(playerEntry.title || '').split(' · ')[0],
          year: playerEntry.year || null, season: playerEntry.season ?? null, episode: playerEntry.episode ?? null
        }, ev.currentTarget)
      }
    }
  }

  return {
    getExtCfg: () => extCfg,
    setExtCfg,
    runAction,
    loadExternalConfig,
    ensureExternalConfig,
    playExternalTitle,
    saveExternalStream,
    openExternalSources,
    renderCatalogItemRow,
    loadExtBrowse,
    searchExternalCatalog,
    paintExternalSettings,
    externalSettingsCard,
    wireExternalButtons
  }
}
