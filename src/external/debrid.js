// Unified debrid client for Real-Debrid, TorBox, AllDebrid, Premiumize, Debrid-Link, and Torrin.
// Pure HTTP over src/external/http-client.js (SSRF-guarded, Bare + Node compatible).
import { pickBestVideoFile } from './debrid-pick.js'
import { createGuardedAgentPool, httpJson } from './http-client.js'
import { buildMagnet, extractInfoHash } from './release-parser.js'

export { pickBestVideoFile }

const DEBRID_AGENT_OPTS = { maxSockets: 6, maxFreeSockets: 4, timeout: 30_000 }
const debridPools = new Map()

function getDebridAgentPool(allowPrivate) {
  const key = Boolean(allowPrivate)
  let pool = debridPools.get(key)
  if (!pool) {
    pool = createGuardedAgentPool(key, DEBRID_AGENT_OPTS)
    debridPools.set(key, pool)
  }
  return pool
}

export function closeDebridAgents() {
  for (const pool of debridPools.values()) {
    pool?.destroy?.()
  }
  debridPools.clear()
}

function bearer(apiKey) {
  return { authorization: `Bearer ${apiKey}` }
}

function createDebridRequester(base, apiKey, opts = {}) {
  const allowPrivate = Boolean(opts.allowPrivate)
  const agent = opts.agent === undefined ? getDebridAgentPool(allowPrivate) : opts.agent
  const timeoutMs = opts.timeoutMs || 15_000
  return (path, init = {}) =>
    httpJson(`${base}${path}`, {
      ...init,
      headers: { ...bearer(apiKey), ...init.headers },
      timeoutMs,
      allowPrivate,
      allowSend: opts.allowSend,
      agent
    })
}

function realDebridClient(cfg, opts) {
  const base = (cfg.baseUrl || 'https://api.real-debrid.com/rest/1.0').replace(/\/+$/, '')
  const req = createDebridRequester(base, cfg.apiKey, opts)

  return {
    async testAccount() {
      const res = await req('/user')
      if (res.status !== 200 || !res.data?.username)
        throw new Error(`Real-Debrid HTTP ${res.status}`)
      return { ok: true, detail: `${res.data.username} (${res.data.type || 'account'})` }
    },
    async checkCached() {
      return {}
    },
    async resolveMagnet(magnet, sel = {}) {
      const add = await req('/torrents/addMagnet', {
        method: 'POST',
        body: new URLSearchParams({ magnet })
      })
      if (add.status < 200 || add.status >= 300 || !add.data?.id) {
        throw new Error(add.data?.error || `Real-Debrid addMagnet failed (${add.status})`)
      }
      const tid = String(add.data.id)
      const info = await req(`/torrents/info/${encodeURIComponent(tid)}`)
      if (info.status !== 200 || !info.data)
        throw new Error(`Real-Debrid info failed (${info.status})`)
      const picked = pickBestVideoFile(info.data.files, sel)
      const fileId = picked ? String(picked.id) : 'all'
      await req(`/torrents/selectFiles/${encodeURIComponent(tid)}`, {
        method: 'POST',
        body: new URLSearchParams({ files: fileId })
      })
      const after = await req(`/torrents/info/${encodeURIComponent(tid)}`)
      const links = Array.isArray(after.data?.links) ? after.data.links : []
      if (!links.length) {
        throw Object.assign(
          new Error(
            `Real-Debrid torrent not cached yet (status: ${after.data?.status || 'queued'})`
          ),
          { code: 'NOT_CACHED' }
        )
      }
      const un = await req('/unrestrict/link', {
        method: 'POST',
        body: new URLSearchParams({ link: links[0] })
      })
      if (un.status !== 200 || !un.data?.download)
        throw new Error(`Real-Debrid unrestrict failed (${un.status})`)
      return {
        url: un.data.download,
        filename: un.data.filename || picked?.name || '',
        sizeBytes: Number(un.data.filesize) || picked?.size || 0,
        provider: 'realdebrid'
      }
    }
  }
}

function torBoxClient(cfg, opts) {
  const base = (cfg.baseUrl || 'https://api.torbox.app/v1/api').replace(/\/+$/, '')
  const req = createDebridRequester(base, cfg.apiKey, opts)

  return {
    async testAccount() {
      const res = await req('/user/me')
      if (res.status !== 200 || !res.data?.success)
        throw new Error(res.data?.detail || `TorBox HTTP ${res.status}`)
      return { ok: true, detail: res.data.data?.email || 'TorBox ready' }
    },
    async checkCached(hashes) {
      if (!hashes.length) return {}
      const params = new URLSearchParams({ hash: hashes.slice(0, 50).join(','), format: 'object' })
      const res = await req(`/torrents/checkcached?${params.toString()}`)
      if (res.status !== 200 || !res.data?.data) return {}
      const out = {}
      for (const h of hashes) {
        if (res.data.data[h] || res.data.data[h.toLowerCase()]) out[h.toLowerCase()] = true
      }
      return out
    },
    async resolveMagnet(magnet, sel = {}) {
      const form = new URLSearchParams({
        magnet,
        seed: '1',
        allow_zip: 'false',
        add_only_if_cached: 'true'
      })
      const add = await req('/torrents/createtorrent', { method: 'POST', body: form })
      const tid = add.data?.data?.torrent_id
      if (add.status < 200 || add.status >= 300 || !tid) {
        const msg = add.data?.detail || `TorBox add failed (${add.status})`
        if (
          add.status === 404 ||
          String(add.data?.error || '').toUpperCase() === 'DOWNLOAD_NOT_CACHED'
        ) {
          throw Object.assign(new Error(msg), { code: 'NOT_CACHED' })
        }
        throw new Error(msg)
      }
      const listPath = `/torrents/mylist?id=${encodeURIComponent(String(tid))}&bypass_cache=true`
      const isReady = (it) =>
        Boolean(
          it &&
          (it.download_present ||
            it.download_finished ||
            it.cached ||
            it.download_state === 'cached')
        )
      const pickItem = (res) => (Array.isArray(res.data?.data) ? res.data.data[0] : res.data?.data)
      let list = await req(listPath)
      let item = pickItem(list)
      if (!isReady(item)) {
        await new Promise((resolve) => setTimeout(resolve, 350))
        list = await req(listPath).catch(() => list)
        item = pickItem(list)
      }
      if (!isReady(item)) {
        throw Object.assign(
          new Error(`TorBox torrent not cached yet (${item?.download_state || 'queued'})`),
          { code: 'NOT_CACHED' }
        )
      }
      const picked = pickBestVideoFile(item.files, sel)
      const fid = picked ? String(picked.id) : '0'
      const dl = await req(
        `/torrents/requestdl?token=${encodeURIComponent(cfg.apiKey)}&torrent_id=${encodeURIComponent(String(tid))}&file_id=${encodeURIComponent(fid)}`
      )
      if (dl.status !== 200 || !dl.data?.data)
        throw new Error(dl.data?.detail || `TorBox requestdl failed (${dl.status})`)
      return {
        url: String(dl.data.data),
        filename: picked?.name || item.name || '',
        sizeBytes: picked?.size || Number(item.size) || 0,
        provider: 'torbox'
      }
    }
  }
}

function allDebridClient(cfg, opts) {
  const base = (cfg.baseUrl || 'https://api.alldebrid.com/v4').replace(/\/+$/, '')
  // AllDebrid requires an agent parameter on every call; send a browser-style one.
  const agent = 'Mozilla/5.0'
  const req = createDebridRequester(base, cfg.apiKey, opts)

  return {
    async testAccount() {
      const res = await req(`/user?agent=${agent}`)
      if (res.status !== 200 || res.data?.status !== 'success')
        throw new Error(res.data?.error?.message || `AllDebrid HTTP ${res.status}`)
      return { ok: true, detail: res.data.data?.user?.username || 'AllDebrid ready' }
    },
    async checkCached() {
      return {}
    },
    async resolveMagnet(magnet, sel = {}) {
      const up = await req('/magnet/upload', {
        method: 'POST',
        body: new URLSearchParams({ agent, 'magnets[]': magnet })
      })
      const m = up.data?.data?.magnets?.[0]
      if (!m || m.error)
        throw new Error(m?.error?.message || `AllDebrid upload failed (${up.status})`)
      const st = await req(`/magnet/status?agent=${agent}&id=${encodeURIComponent(String(m.id))}`)
      const mag = Array.isArray(st.data?.data?.magnets)
        ? st.data.data.magnets[0]
        : st.data?.data?.magnets
      const rawLinks = Array.isArray(mag?.links) ? mag.links : []
      if (!rawLinks.length)
        throw Object.assign(new Error('AllDebrid magnet not ready yet'), { code: 'NOT_CACHED' })
      const files = rawLinks.map((l, idx) => ({
        id: idx,
        name: l.filename || '',
        size: Number(l.size) || 0,
        link: l.link || ''
      }))
      const picked = pickBestVideoFile(files, sel)
      if (!picked?.link) throw new Error('AllDebrid returned no playable file link')
      const un = await req('/link/unlock', {
        method: 'POST',
        body: new URLSearchParams({ agent, link: picked.link })
      })
      const url = un.data?.data?.link
      if (!url) throw new Error(un.data?.error?.message || 'AllDebrid unlock failed')
      return {
        url,
        filename: un.data.data.filename || picked.name,
        sizeBytes: Number(un.data.data.filesize) || picked.size,
        provider: 'alldebrid'
      }
    }
  }
}

function premiumizeClient(cfg, opts) {
  const base = (cfg.baseUrl || 'https://www.premiumize.me/api').replace(/\/+$/, '')
  const req = createDebridRequester(base, cfg.apiKey, opts)

  return {
    async testAccount() {
      const res = await req('/account/info')
      if (res.status !== 200 || res.data?.status !== 'success')
        throw new Error(res.data?.message || `Premiumize HTTP ${res.status}`)
      return { ok: true, detail: `Customer ${res.data.customer_id || 'ready'}` }
    },
    async checkCached(hashes) {
      if (!hashes.length) return {}
      const params = new URLSearchParams()
      for (const h of hashes.slice(0, 50)) params.append('items[]', h)
      const res = await req('/cache/check', { method: 'POST', body: params })
      const flags = Array.isArray(res.data?.response) ? res.data.response : []
      const out = {}
      for (let i = 0; i < flags.length; i++) {
        if (flags[i]) out[hashes[i].toLowerCase()] = true
      }
      return out
    },
    async resolveMagnet(magnet, sel = {}) {
      const res = await req('/transfer/directdl', {
        method: 'POST',
        body: new URLSearchParams({ src: magnet })
      })
      if (res.status !== 200 || res.data?.status !== 'success') {
        throw Object.assign(new Error(res.data?.message || 'Premiumize directdl unavailable'), {
          code: 'NOT_CACHED'
        })
      }
      const files = (res.data.content || []).map((f, idx) => ({
        id: idx,
        name: f.path || f.name || '',
        size: Number(f.size) || 0,
        link: f.stream_link || f.link || ''
      }))
      const picked = pickBestVideoFile(files, sel)
      if (!picked?.link) throw new Error('Premiumize returned no playable stream link')
      return {
        url: picked.link,
        filename: picked.name,
        sizeBytes: picked.size,
        provider: 'premiumize'
      }
    }
  }
}

function debridLinkClient(cfg, opts) {
  const base = (cfg.baseUrl || 'https://debrid-link.com/api/v2').replace(/\/+$/, '')
  const req = createDebridRequester(base, cfg.apiKey, opts)

  return {
    async testAccount() {
      const res = await req('/account/infos')
      if (res.status !== 200 || !res.data?.success)
        throw new Error(`Debrid-Link HTTP ${res.status}`)
      return { ok: true, detail: res.data.value?.username || 'Debrid-Link ready' }
    },
    async checkCached(hashes) {
      if (!hashes.length) return {}
      const res = await req(
        `/seedbox/cached?url=${encodeURIComponent(hashes.slice(0, 50).join(','))}`
      )
      const val = res.data?.value || {}
      const out = {}
      for (const h of hashes) {
        if (val[h] || val[h.toLowerCase()]) out[h.toLowerCase()] = true
      }
      return out
    },
    async resolveMagnet(magnet, sel = {}) {
      const add = await req('/seedbox/add', { method: 'POST', body: { url: magnet, async: true } })
      const val = add.data?.value
      if (!add.data?.success || !val?.id)
        throw new Error(add.data?.error || 'Debrid-Link add failed')
      const files = (val.files || []).map((f, idx) => ({
        id: f.id || idx,
        name: f.name || '',
        size: Number(f.size) || 0,
        link: f.downloadUrl || ''
      }))
      const picked = pickBestVideoFile(files, sel)
      if (!picked?.link)
        throw Object.assign(new Error('Debrid-Link torrent not cached yet'), { code: 'NOT_CACHED' })
      return {
        url: picked.link,
        filename: picked.name,
        sizeBytes: picked.size,
        provider: 'debridlink'
      }
    }
  }
}

function torrinClient(cfg, opts) {
  const base = (cfg.baseUrl || 'https://api.torrin.app').replace(/\/+$/, '')
  const req = createDebridRequester(base, cfg.apiKey, opts)

  return {
    async testAccount() {
      const res = await req('/api/account')
      if (res.status < 200 || res.status >= 300) throw new Error(`Torrin HTTP ${res.status}`)
      return { ok: true, detail: res.data?.email || 'Torrin ready' }
    },
    async checkCached(hashes) {
      if (!hashes.length) return {}
      const res = await req('/api/availability', {
        method: 'POST',
        body: { info_hashes: hashes.slice(0, 50) }
      })
      const out = {}
      const items = res.data?.results || res.data || {}
      for (const h of hashes) {
        const entry = items[h] || items[h.toLowerCase()]
        if (entry === true || entry?.cached || entry?.available) out[h.toLowerCase()] = true
      }
      return out
    },
    async resolveMagnet(magnet, sel = {}) {
      const add = await req('/api/jobs', { method: 'POST', body: { magnet } })
      const job = add.data
      if (add.status < 200 || add.status >= 300 || !job?.id)
        throw new Error(`Torrin job failed (${add.status})`)
      const files = (job.files || []).map((f, idx) => ({
        id: f.id || idx,
        name: f.name || f.path || '',
        size: Number(f.size) || 0,
        link: f.download_url || f.url || ''
      }))
      const picked = pickBestVideoFile(files, sel)
      if (!picked?.link)
        throw Object.assign(new Error('Torrin job not cached yet'), { code: 'NOT_CACHED' })
      return { url: picked.link, filename: picked.name, sizeBytes: picked.size, provider: 'torrin' }
    }
  }
}

const FACTORIES = {
  realdebrid: realDebridClient,
  torbox: torBoxClient,
  alldebrid: allDebridClient,
  premiumize: premiumizeClient,
  debridlink: debridLinkClient,
  torrin: torrinClient
}

export function createDebridClient(cfg, opts = {}) {
  const factory = FACTORIES[cfg?.type]
  if (!factory) throw new Error(`Unsupported debrid provider: ${cfg?.type || 'unknown'}`)
  if (!cfg.apiKey) throw new Error(`${cfg.name || cfg.type} requires an API key`)
  return factory(cfg, opts)
}

export async function checkDebridCache(providers, candidates, opts = {}) {
  const active = (providers || []).filter(
    (p) => p && p.enabled !== false && p.apiKey && FACTORIES[p.type]
  )
  const hashes = [...new Set(candidates.map((c) => c.infoHash).filter(Boolean))]
  if (!active.length || !hashes.length) return candidates

  const cachedByProvider = new Map()
  await Promise.allSettled(
    active.map(async (p) => {
      const client = createDebridClient(p, {
        timeoutMs: opts.timeoutMs || 4_000,
        allowPrivate: opts.allowPrivate,
        allowSend: opts.allowSend,
        ...(opts.agent !== undefined ? { agent: opts.agent } : {})
      })
      const map = await client.checkCached(hashes)
      cachedByProvider.set(p.id, { provider: p, map: map || {} })
    })
  )

  return candidates.map((c) => {
    if (!c.infoHash) return c
    const h = c.infoHash.toLowerCase()
    const cachedProviders = []
    for (const { provider, map } of cachedByProvider.values()) {
      if (map[h]) cachedProviders.push(provider.type)
    }
    if (!cachedProviders.length) return c
    return { ...c, cached: true, cachedProviders, providerHint: cachedProviders[0] }
  })
}

export async function resolveWithDebrid(providers, candidate, sel = {}, opts = {}) {
  const active = (providers || [])
    .filter((p) => p && p.enabled !== false && p.apiKey && FACTORIES[p.type])
    .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
  if (!active.length)
    throw Object.assign(new Error('No debrid provider configured'), { status: 400 })
  const magnet =
    candidate.magnet ||
    buildMagnet(candidate.infoHash || extractInfoHash(candidate.magnet), candidate.title)
  if (!magnet) throw Object.assign(new Error('Candidate has no magnet link'), { status: 400 })

  const ordered = [...active]
  if (candidate.providerHint) {
    ordered.sort(
      (a, b) =>
        (a.type === candidate.providerHint ? -1 : 0) - (b.type === candidate.providerHint ? -1 : 0)
    )
  }
  const avoid = String(sel.avoidProvider || '')
    .trim()
    .toLowerCase()
  if (avoid) {
    const isAvoided = (p) =>
      String(p.type || '').toLowerCase() === avoid || String(p.id || '').toLowerCase() === avoid
    ordered.sort((a, b) => (isAvoided(a) ? 1 : 0) - (isAvoided(b) ? 1 : 0))
  }

  const errors = []
  for (const p of ordered) {
    try {
      const client = createDebridClient(p, {
        timeoutMs: opts.timeoutMs || 15_000,
        allowPrivate: opts.allowPrivate,
        allowSend: opts.allowSend,
        ...(opts.agent !== undefined ? { agent: opts.agent } : {})
      })
      const resolved = await client.resolveMagnet(magnet, {
        ...sel,
        fileIdx: candidate.fileIdx,
        filename: candidate.filename || sel.filename || '',
        expectedSize: candidate.sizeBytes || sel.expectedSize || 0
      })
      return { ...resolved, providerId: p.id, providerName: p.name || p.type }
    } catch (err) {
      errors.push(`${p.name || p.type}: ${err.message}`)
    }
  }
  throw Object.assign(new Error(`All debrid providers failed: ${errors.join('; ')}`), {
    status: 502
  })
}
