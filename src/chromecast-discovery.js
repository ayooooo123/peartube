// Pure-dgram Chromecast discovery over mDNS (_googlecast._tcp.local PTR/SRV/TXT/A)
// and SSDP (DIAL), plus manual host fallback. No extra npm dependencies.
import dgram from 'dgram'
import { request as httpRequest } from 'node:http'
import { isIP } from 'node:net'
import os from 'node:os'
import { profileForDevice } from './device-profile.js'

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

function encodeDnsName (name) {
  const parts = String(name || '').split('.').filter(Boolean)
  const chunks = []
  for (const label of parts) {
    const b = Buffer.from(label, 'utf8')
    chunks.push(Buffer.from([b.length]), b)
  }
  chunks.push(Buffer.from([0]))
  return Buffer.concat(chunks)
}

export function buildMdnsQuery (service = GOOGLECAST_SERVICE) {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(1, 4) // QDCOUNT = 1
  const qname = encodeDnsName(service)
  const tail = Buffer.alloc(4)
  tail.writeUInt16BE(TYPE_PTR, 0)
  tail.writeUInt16BE(0x8001, 2) // QCLASS IN + QU (unicast response)
  return Buffer.concat([header, qname, tail])
}

function readDnsName (buf, startOffset) {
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
      const ptr = ((len & 0x3f) << 8) | buf[offset + 1]
      if (nextOffset === null) nextOffset = offset + 2
      offset = ptr
      jumps++
      continue
    }
    offset += 1
    if (offset + len > buf.length) return null
    labels.push(buf.subarray(offset, offset + len).toString('utf8'))
    offset += len
  }
  if (nextOffset === null) return null
  return { name: labels.join('.'), offset: nextOffset }
}

function parseTxtRdata (buf, start, end) {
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

function parseRecordData (buf, type, rdataStart, rdataEnd) {
  if (type === TYPE_A && rdataEnd - rdataStart === 4) {
    return `${buf[rdataStart]}.${buf[rdataStart + 1]}.${buf[rdataStart + 2]}.${buf[rdataStart + 3]}`
  }
  if (type === TYPE_PTR) {
    const res = readDnsName(buf, rdataStart)
    return res ? res.name : null
  }
  if (type === TYPE_TXT) {
    return parseTxtRdata(buf, rdataStart, rdataEnd)
  }
  if (type === TYPE_SRV && rdataEnd - rdataStart >= 6) {
    const port = buf.readUInt16BE(rdataStart + 4)
    const targetRes = readDnsName(buf, rdataStart + 6)
    return { port, target: targetRes ? targetRes.name : '' }
  }
  return null
}

export function parseMdnsPacket (buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return []
  const qdCount = buf.readUInt16BE(4)
  const anCount = buf.readUInt16BE(6)
  const nsCount = buf.readUInt16BE(8)
  const arCount = buf.readUInt16BE(10)
  let offset = 12

  for (let i = 0; i < qdCount; i++) {
    const q = readDnsName(buf, offset)
    if (!q || q.offset + 4 > buf.length) return []
    offset = q.offset + 4
  }

  const records = []
  const total = anCount + nsCount + arCount
  for (let i = 0; i < total && offset < buf.length; i++) {
    const n = readDnsName(buf, offset)
    if (!n || n.offset + 10 > buf.length) break
    const type = buf.readUInt16BE(n.offset)
    const rdlen = buf.readUInt16BE(n.offset + 8)
    const rdataStart = n.offset + 10
    const rdataEnd = rdataStart + rdlen
    if (rdataEnd > buf.length) break
    const data = parseRecordData(buf, type, rdataStart, rdataEnd)
    if (data !== null) records.push({ name: n.name, type, data })
    offset = rdataEnd
  }
  return records
}

export function extractDevicesFromRecords (records) {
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
    const port = srv?.port || 8009
    const name = txt.fn || inst.replace(`.${GOOGLECAST_SERVICE}`, '') || host
    const model = txt.md || 'Chromecast'
    const id = txt.id || `cast-${host.replace(/\./g, '-')}-${port}`
    devices.push({
      id,
      name,
      host,
      port,
      model,
      profile: profileForDevice({ model, friendlyName: name }),
      online: true
    })
  }
  return devices
}

export function parseSsdpResponse (text) {
  const headers = {}
  for (const line of String(text || '').split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim()
  }
  return headers
}

function httpGetText (urlStr, timeoutMs = 1500) {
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
    const req = httpRequest({
      hostname: parsed.hostname,
      port: parsed.port || 80,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      agent: false
    }, res => {
      const chunks = []
      let bytes = 0
      res.on('data', chunk => {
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
      res.once('error', err => { clearTimeout(timer); reject(err) })
    })
    const timer = setTimeout(() => req.destroy(new Error('probe timeout')), timeoutMs)
    req.once('error', err => { clearTimeout(timer); reject(err) })
    req.end()
  })
}

function xmlTag (xml, tag) {
  const m = new RegExp(`<${tag}[^>]*>([^<]+)</${tag}>`, 'i').exec(String(xml || ''))
  return m ? m[1].trim() : ''
}

export async function probeCastHost (host, { port = 8009, timeoutMs = 1500 } = {}) {
  const cleanHost = String(host || '').trim()
  if (!cleanHost || !isIP(cleanHost)) {
    throw Object.assign(new Error('Valid Chromecast IPv4 address is required'), { status: 400 })
  }
  let name = cleanHost
  let model = 'Chromecast'
  let id = `cast-${cleanHost.replace(/\./g, '-')}-${port}`

  try {
    const raw = await httpGetText(`http://${cleanHost}:8008/setup/eureka_info?options=detail`, timeoutMs)
    const info = JSON.parse(raw)
    if (info?.name) name = String(info.name)
    if (info?.detail?.model_name) model = String(info.detail.model_name)
    else if (info?.device_info?.model_name) model = String(info.device_info.model_name)
    if (info?.ssdp_udn) id = String(info.ssdp_udn).replace(/-/g, '')
  } catch (err) {
    void err
    try {
      const xml = await httpGetText(`http://${cleanHost}:8008/ssdp/device-desc.xml`, timeoutMs)
      const fn = xmlTag(xml, 'friendlyName')
      const md = xmlTag(xml, 'modelName')
      const udn = xmlTag(xml, 'UDN').replace(/^uuid:/i, '').replace(/-/g, '')
      if (fn) name = fn
      if (md) model = md
      if (udn) id = udn
    } catch (err2) {
      void err2
    }
  }

  return {
    id,
    name,
    host: cleanHost,
    port: Number(port) || 8009,
    model,
    profile: profileForDevice({ model, friendlyName: name }),
    online: true
  }
}

function closeSocketSafe (sock) {
  if (!sock) return
  try {
    sock.close()
  } catch (err) {
    void err
  }
}

function privateLanAddresses () {
  const out = []
  try {
    const ifaces = os.networkInterfaces()
    for (const list of Object.values(ifaces)) {
      for (const a of list || []) {
        if (a && a.family === 'IPv4' && !a.internal && PRIVATE_IPV4.test(a.address)) out.push(a.address)
      }
    }
  } catch (err) {
    void err
  }
  return out
}

function sendOnInterfaces (sock, buf, port, addr, onErr) {
  const ifaces = privateLanAddresses()
  if (!ifaces.length) {
    sock.send(buf, 0, buf.length, port, addr, err => { if (err) onErr(err) })
    return
  }
  for (const ip of ifaces) {
    try {
      sock.setMulticastInterface(ip)
    } catch (err) {
      void err
    }
    sock.send(buf, 0, buf.length, port, addr, err => { if (err) void err })
  }
}

function runMdnsScan (timeoutMs) {
  return new Promise(resolve => {
    const allRecords = []
    let sock = null
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      closeSocketSafe(sock)
      resolve(extractDevicesFromRecords(allRecords))
    }
    const timer = setTimeout(finish, timeoutMs)
    timer.unref?.()
    try {
      sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    } catch (err) {
      void err
      finish()
      return
    }
    sock.on('error', () => finish())
    sock.on('message', msg => {
      const parsed = parseMdnsPacket(msg)
      if (parsed.length) allRecords.push(...parsed)
    })
    sock.bind(0, () => {
      const q = buildMdnsQuery(GOOGLECAST_SERVICE)
      sendOnInterfaces(sock, q, MDNS_PORT, MDNS_ADDR, () => finish())
    })
  })
}

function runSsdpScan (timeoutMs) {
  return new Promise(resolve => {
    const locations = new Set()
    let sock = null
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      closeSocketSafe(sock)
      resolve([...locations])
    }
    const timer = setTimeout(finish, timeoutMs)
    timer.unref?.()
    try {
      sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    } catch (err) {
      void err
      finish()
      return
    }
    sock.on('error', () => finish())
    sock.on('message', msg => {
      const hdrs = parseSsdpResponse(msg.toString('utf8'))
      if (hdrs.location && /:8008\//i.test(hdrs.location)) locations.add(hdrs.location)
    })
    sock.bind(0, () => {
      const query = Buffer.from([
        'M-SEARCH * HTTP/1.1',
        `HOST: ${SSDP_ADDR}:${SSDP_PORT}`,
        'MAN: "ssdp:discover"',
        'MX: 2',
        'ST: urn:dial-multiscreen-org:service:dial:1',
        '', ''
      ].join('\r\n'))
      sendOnInterfaces(sock, query, SSDP_PORT, SSDP_ADDR, () => finish())
    })
  })
}

export async function discoverChromecasts ({ timeoutMs = 2000, hosts = [], skipSsdp = false } = {}) {
  const byHost = new Map()
  const [mdnsDevices, ssdpLocations] = await Promise.all([
    runMdnsScan(timeoutMs),
    skipSsdp ? Promise.resolve([]) : runSsdpScan(Math.min(timeoutMs, 1500))
  ])
  for (const d of mdnsDevices) byHost.set(d.host, d)

  const extraHosts = new Set(hosts.map(h => String(h || '').trim()).filter(Boolean))
  for (const loc of ssdpLocations) {
    try {
      const u = new URL(loc)
      if (!byHost.has(u.hostname)) extraHosts.add(u.hostname)
    } catch (err) {
      void err
    }
  }

  const probed = await Promise.allSettled([...extraHosts].map(h => probeCastHost(h, { timeoutMs: 1500 })))
  for (const r of probed) {
    if (r.status === 'fulfilled' && r.value && !byHost.has(r.value.host)) {
      byHost.set(r.value.host, r.value)
    }
  }
  return [...byHost.values()]
}
