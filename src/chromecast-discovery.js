// Pure-dgram Chromecast discovery over mDNS (_googlecast._tcp.local) and SSDP (DIAL).
import dgram from 'dgram'
import { request as httpRequest } from 'node:http'
import { isIP } from 'node:net'
import os from 'node:os'
import { profileForDevice } from './device-profile.js'
import { logger } from '#logger'

const MDNS_ADDR = '224.0.0.251'
const MDNS_PORT = 5353
const SSDP_ADDR = '239.255.255.250'
const SSDP_PORT = 1900
const GOOGLECAST_SERVICE = '_googlecast._tcp.local'
const TYPE_A = 1
const TYPE_PTR = 12
const TYPE_TXT = 16
const TYPE_SRV = 33
const PRIVATE_IPV4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.)/
const SSDP_QUERY = Buffer.from(
  [
    'M-SEARCH * HTTP/1.1',
    `HOST: ${SSDP_ADDR}:${SSDP_PORT}`,
    'MAN: "ssdp:discover"',
    'MX: 2',
    'ST: urn:dial-multiscreen-org:service:dial:1',
    '',
    ''
  ].join('\r\n')
)

export function makeCastDevice(
  host,
  { id = '', name = '', port = 8009, model = 'Chromecast', userAgent = '', profileId = '' } = {}
) {
  const numPort = Number(port) || 8009
  const friendlyName = String(name || host)
  const devModel = String(model || 'Chromecast')
  return {
    id: id || `cast-${host.replace(/\./g, '-')}-${numPort}`,
    name: friendlyName,
    host,
    port: numPort,
    model: devModel,
    profile: profileForDevice({ model: devModel, userAgent, friendlyName, profileId }),
    online: true
  }
}

export function publicCastDevice(d) {
  if (!d) return null
  return {
    id: d.id,
    name: d.name,
    host: d.host,
    port: d.port,
    model: d.model,
    profile: d.profile,
    online: Boolean(d.online)
  }
}

function encodeDnsName(name) {
  const chunks = []
  for (const label of String(name || '')
    .split('.')
    .filter(Boolean)) {
    const b = Buffer.from(label, 'utf8')
    chunks.push(Buffer.from([b.length]), b)
  }
  chunks.push(Buffer.from([0]))
  return Buffer.concat(chunks)
}

export function buildMdnsQuery(service = GOOGLECAST_SERVICE) {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(1, 4) // QDCOUNT = 1
  const tail = Buffer.alloc(4)
  tail.writeUInt16BE(TYPE_PTR, 0)
  tail.writeUInt16BE(0x8001, 2) // QCLASS IN + QU
  return Buffer.concat([header, encodeDnsName(service), tail])
}

function readDnsName(buf, startOffset) {
  const labels = []
  let offset = startOffset
  let nextOffset = null
  let jumps = 0
  while (offset < buf.length && jumps < 16) {
    const len = buf[offset]
    if (len === 0) {
      if (nextOffset === null) nextOffset = offset + 1
      break
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) return null
      if (nextOffset === null) nextOffset = offset + 2
      offset = ((len & 0x3f) << 8) | buf[offset + 1]
      jumps++
      continue
    }
    offset += 1
    if (offset + len > buf.length) return null
    labels.push(buf.subarray(offset, offset + len).toString('utf8'))
    offset += len
  }
  return nextOffset === null ? null : { name: labels.join('.'), offset: nextOffset }
}

function parseTxtRdata(buf, start, end) {
  const out = {}
  let pos = start
  while (pos < end) {
    const len = buf[pos++]
    if (pos + len > end) break
    const kv = buf.subarray(pos, pos + len).toString('utf8')
    pos += len
    const eq = kv.indexOf('=')
    if (eq > 0) out[kv.slice(0, eq)] = kv.slice(eq + 1)
  }
  return out
}

function parseRecordData(buf, type, start, end) {
  if (type === TYPE_A && end - start === 4) {
    return `${buf[start]}.${buf[start + 1]}.${buf[start + 2]}.${buf[start + 3]}`
  }
  if (type === TYPE_PTR) return readDnsName(buf, start)?.name ?? null
  if (type === TYPE_TXT) return parseTxtRdata(buf, start, end)
  if (type === TYPE_SRV && end - start >= 6) {
    return {
      port: buf.readUInt16BE(start + 4),
      target: readDnsName(buf, start + 6)?.name || ''
    }
  }
  return null
}

export function parseMdnsPacket(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return []
  const qdCount = buf.readUInt16BE(4)
  const total = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10)
  let offset = 12
  for (let i = 0; i < qdCount; i++) {
    const q = readDnsName(buf, offset)
    if (!q || q.offset + 4 > buf.length) return []
    offset = q.offset + 4
  }
  const records = []
  for (let i = 0; i < total && offset < buf.length; i++) {
    const n = readDnsName(buf, offset)
    if (!n || n.offset + 10 > buf.length) break
    const type = buf.readUInt16BE(n.offset)
    const rdataStart = n.offset + 10
    const rdataEnd = rdataStart + buf.readUInt16BE(n.offset + 8)
    if (rdataEnd > buf.length) break
    const data = parseRecordData(buf, type, rdataStart, rdataEnd)
    if (data !== null) records.push({ name: n.name, type, data })
    offset = rdataEnd
  }
  return records
}

export function extractDevicesFromRecords(records) {
  const instances = new Set()
  const srvByName = new Map()
  const txtByName = new Map()
  const aByHost = new Map()

  for (const r of records) {
    const low = String(r.name || '').toLowerCase()
    if (r.type === TYPE_PTR && low === GOOGLECAST_SERVICE && typeof r.data === 'string') {
      instances.add(r.data)
    } else if (r.type === TYPE_SRV && r.data) {
      srvByName.set(low, r.data)
      if (low.endsWith(`.${GOOGLECAST_SERVICE}`)) instances.add(r.name)
    } else if (r.type === TYPE_TXT && r.data) {
      txtByName.set(low, r.data)
    } else if (r.type === TYPE_A && typeof r.data === 'string') {
      aByHost.set(low, r.data)
    }
  }

  const devices = []
  for (const inst of instances) {
    const low = inst.toLowerCase()
    const srv = srvByName.get(low)
    const txt = txtByName.get(low) || {}
    const host = srv?.target ? aByHost.get(srv.target.toLowerCase()) : ''
    if (!host) continue
    devices.push(
      makeCastDevice(host, {
        id: txt.id || '',
        name: txt.fn || inst.replace(`.${GOOGLECAST_SERVICE}`, '') || host,
        port: srv?.port || 8009,
        model: txt.md || 'Chromecast'
      })
    )
  }
  return devices
}

export function parseSsdpResponse(text) {
  const headers = {}
  for (const line of String(text || '').split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim()
  }
  return headers
}

function httpGetText(urlStr, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    let parsed
    try {
      parsed = new URL(urlStr)
    } catch (err) {
      reject(err)
      return
    }
    if (parsed.protocol !== 'http:' || !PRIVATE_IPV4.test(parsed.hostname)) {
      reject(new Error('non-LAN probe refused'))
      return
    }
    const req = httpRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        agent: false
      },
      (res) => {
        const chunks = []
        let bytes = 0
        res.on('data', (chunk) => {
          bytes += chunk.length
          if (bytes > 128 * 1024) {
            res.destroy()
            return
          }
          chunks.push(chunk)
        })
        res.once('end', () => {
          clearTimeout(timer)
          if ((res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300) {
            resolve(Buffer.concat(chunks).toString('utf8'))
          } else {
            reject(new Error(`HTTP ${res.statusCode}`))
          }
        })
        res.once('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
      }
    )
    const timer = setTimeout(() => req.destroy(new Error('probe timeout')), timeoutMs)
    req.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    req.end()
  })
}

function xmlTag(xml, tag) {
  const m = new RegExp(`<${tag}[^>]*>([^<]+)</${tag}>`, 'i').exec(String(xml || ''))
  return m ? m[1].trim() : ''
}

export async function probeCastHost(host, { port = 8009, timeoutMs = 1500 } = {}) {
  const cleanHost = String(host || '').trim()
  if (!cleanHost || !isIP(cleanHost)) {
    throw Object.assign(new Error('Valid Chromecast IPv4 address is required'), { status: 400 })
  }
  let name = cleanHost
  let model = 'Chromecast'
  let id = ''

  try {
    const info = JSON.parse(
      await httpGetText(`http://${cleanHost}:8008/setup/eureka_info?options=detail`, timeoutMs)
    )
    if (info?.name) name = String(info.name)
    const m = info?.detail?.model_name || info?.device_info?.model_name
    if (m) model = String(m)
    if (info?.ssdp_udn) id = String(info.ssdp_udn).replace(/-/g, '')
  } catch (err) {
    logger.debug('eureka_info probe failed, trying SSDP XML:', err?.message || err)
    try {
      const xml = await httpGetText(`http://${cleanHost}:8008/ssdp/device-desc.xml`, timeoutMs)
      name = xmlTag(xml, 'friendlyName') || name
      model = xmlTag(xml, 'modelName') || model
      id =
        xmlTag(xml, 'UDN')
          .replace(/^uuid:/i, '')
          .replace(/-/g, '') || id
    } catch (err2) {
      logger.debug('SSDP device-desc probe failed:', err2?.message || err2)
    }
  }

  return makeCastDevice(cleanHost, { id, name, port, model })
}

function privateLanAddresses() {
  const out = []
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) {
        if (a && a.family === 'IPv4' && !a.internal && PRIVATE_IPV4.test(a.address)) {
          out.push(a.address)
        }
      }
    }
  } catch (err) {
    logger.debug('networkInterfaces enumeration failed:', err?.message || err)
  }
  return out
}

function sendOnInterfaces(sock, buf, port, addr, onErr) {
  const ifaces = privateLanAddresses()
  if (!ifaces.length) {
    sock.send(buf, 0, buf.length, port, addr, (err) => {
      if (err) onErr(err)
    })
    return
  }
  for (const ip of ifaces) {
    try {
      sock.setMulticastInterface(ip)
    } catch (err) {
      logger.debug('setMulticastInterface failed:', err?.message || err)
    }
    sock.send(buf, 0, buf.length, port, addr, (err) => {
      if (err) logger.debug('multicast probe send failed:', err?.message || err)
    })
  }
}

function runUdpDiscoveryScan(timeoutMs, { port, addr, query, onMessage, finalize }) {
  return new Promise((resolve) => {
    let sock = null
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (sock) {
        try {
          sock.close()
        } catch (err) {
          logger.debug('discovery socket close failed:', err?.message || err)
        }
      }
      resolve(finalize())
    }
    const timer = setTimeout(finish, timeoutMs)
    timer.unref?.()
    try {
      sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    } catch (err) {
      logger.debug('discovery socket create failed:', err?.message || err)
      finish()
      return
    }
    sock.on('error', finish)
    sock.on('message', onMessage)
    sock.bind(0, () => sendOnInterfaces(sock, query, port, addr, finish))
  })
}

export async function discoverChromecasts({ timeoutMs = 2000, hosts = [], skipSsdp = false } = {}) {
  const byHost = new Map()
  const mdnsRecords = []
  const ssdpLocations = new Set()
  const [mdnsDevices, locations] = await Promise.all([
    runUdpDiscoveryScan(timeoutMs, {
      port: MDNS_PORT,
      addr: MDNS_ADDR,
      query: buildMdnsQuery(GOOGLECAST_SERVICE),
      onMessage: (msg) => {
        const parsed = parseMdnsPacket(msg)
        if (parsed.length) mdnsRecords.push(...parsed)
      },
      finalize: () => extractDevicesFromRecords(mdnsRecords)
    }),
    skipSsdp
      ? Promise.resolve([])
      : runUdpDiscoveryScan(Math.min(timeoutMs, 1500), {
          port: SSDP_PORT,
          addr: SSDP_ADDR,
          query: SSDP_QUERY,
          onMessage: (msg) => {
            const hdrs = parseSsdpResponse(msg.toString('utf8'))
            if (hdrs.location && /:8008\//i.test(hdrs.location)) ssdpLocations.add(hdrs.location)
          },
          finalize: () => [...ssdpLocations]
        })
  ])
  for (const d of mdnsDevices) byHost.set(d.host, d)

  const extraHosts = new Set(hosts.map((h) => String(h || '').trim()).filter(Boolean))
  for (const loc of locations) {
    try {
      const u = new URL(loc)
      if (!byHost.has(u.hostname)) extraHosts.add(u.hostname)
    } catch (err) {
      logger.debug('SSDP location parse failed:', err?.message || err)
    }
  }

  const probed = await Promise.allSettled(
    [...extraHosts].map((h) => probeCastHost(h, { timeoutMs: 1500 }))
  )
  for (const r of probed) {
    if (r.status === 'fulfilled' && r.value && !byHost.has(r.value.host)) {
      byHost.set(r.value.host, r.value)
    }
  }
  return [...byHost.values()]
}
