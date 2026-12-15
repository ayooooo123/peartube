// Rewrites a Home Relay watch reply into local stream tokens backed by the relay.
export function adaptHomeRelayWatch(relayed, opts, registerStream) {
  const baseUrl = String(relayed?.baseUrl || '').trim()
  const watch = relayed?.watch
  if (!baseUrl || !watch || typeof watch !== 'object' || Array.isArray(watch)) {
    throw Object.assign(new Error('Home relay returned an invalid watch reply'), {
      status: 502
    })
  }
  const { quality = '', audioOnly = false } = opts || {}
  const localUrls = new Map()
  const mapStream = (raw) => {
    if (typeof raw !== 'string' || !raw) return ''
    if (!localUrls.has(raw)) {
      localUrls.set(raw, registerRelayStream(registerStream, baseUrl, raw))
    }
    return localUrls.get(raw)
  }
  const qualities = (Array.isArray(watch.qualities) ? watch.qualities : [])
    .map((q) => {
      if (!q || typeof q !== 'object') return null
      const local = mapStream(q.streamUrl)
      if (!local) return null
      const { directUrl: _drop, ...rest } = q
      return { ...rest, streamUrl: local }
    })
    .filter(Boolean)
  const topStream = mapStream(watch.streamUrl)
  const picked = qualities.find((q) => q.id === watch.selectedQuality) || qualities[0]
  const streamUrl = topStream || picked?.streamUrl || ''
  if (!streamUrl) {
    throw Object.assign(new Error('Home relay returned no playable stream'), {
      status: 502
    })
  }
  if ((audioOnly || quality === 'audio') && !qualities.some((q) => q.id === 'audio')) {
    qualities.push({ id: 'audio', label: 'Audio only', height: 0, codec: '', streamUrl })
  }
  const { directUrl: _directDrop, ...rest } = watch
  return {
    ...rest,
    selectedQuality: watch.selectedQuality || picked?.id || '',
    streamUrl,
    qualities
  }
}

function registerRelayStream(registerStream, baseUrl, streamUrl) {
  if (typeof streamUrl !== 'string' || !streamUrl) return ''
  let base
  let target
  try {
    base = new URL(String(baseUrl))
    target = new URL(streamUrl, `${base.origin}/`)
  } catch {
    return ''
  }
  if (target.origin !== base.origin) return ''
  if (!/^\/v1\/discover\/stream\/[0-9a-f]{16,128}$/i.test(target.pathname)) return ''
  return registerStream({
    kind: 'relay-http',
    resolved: { url: target.href },
    allowLan: true,
    agent: false
  })
}
