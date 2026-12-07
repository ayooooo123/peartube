import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { inflateRawSync } from 'node:zlib'

export const ALLOWED_TV_PACKAGE = 'com.peartube.receiver.dev'
export const ALLOWED_PHONE_PACKAGE = 'com.peartube.app.dev'

const DEFAULT_TIMEOUT_MS = 15_000
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export function assertDevPackage(role, pkg) {
  const expected = role === 'phone' ? ALLOWED_PHONE_PACKAGE : ALLOWED_TV_PACKAGE
  if (pkg !== expected) {
    throw new Error(
      `Refusing non-dev ${role} package "${pkg}". Only "${expected}" is permitted by this harness.`
    )
  }
  return pkg
}

function readZipEntry(zipBuf, targetName) {
  let eocdOffset = -1
  const minOffset = Math.max(0, zipBuf.length - 65_557)
  for (let i = zipBuf.length - 22; i >= minOffset; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) throw new Error('Invalid APK: ZIP end-of-central-directory not found')
  const cdEntries = zipBuf.readUInt16LE(eocdOffset + 10)
  let cdOffset = zipBuf.readUInt32LE(eocdOffset + 16)
  for (let idx = 0; idx < cdEntries; idx++) {
    if (cdOffset + 46 > zipBuf.length || zipBuf.readUInt32LE(cdOffset) !== 0x02014b50) {
      throw new Error('Invalid APK: corrupt ZIP central directory')
    }
    const method = zipBuf.readUInt16LE(cdOffset + 10)
    const compSize = zipBuf.readUInt32LE(cdOffset + 20)
    const nameLen = zipBuf.readUInt16LE(cdOffset + 28)
    const extraLen = zipBuf.readUInt16LE(cdOffset + 30)
    const commentLen = zipBuf.readUInt16LE(cdOffset + 32)
    const localHeaderOffset = zipBuf.readUInt32LE(cdOffset + 42)
    const name = zipBuf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf8')
    cdOffset += 46 + nameLen + extraLen + commentLen
    if (name !== targetName) continue
    if (
      localHeaderOffset + 30 > zipBuf.length ||
      zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50
    ) {
      throw new Error(`Invalid APK: corrupt local header for ${targetName}`)
    }
    const lhNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26)
    const lhExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen
    const raw = zipBuf.subarray(dataStart, dataStart + compSize)
    if (method === 0) return raw
    if (method === 8) return inflateRawSync(raw)
    throw new Error(`Unsupported ZIP compression method ${method} for ${targetName}`)
  }
  return null
}

function parseAxmlStringPool(buf, chunkStart, chunkSize) {
  const stringCount = buf.readUInt32LE(chunkStart + 8)
  const flags = buf.readUInt32LE(chunkStart + 16)
  const stringsStart = chunkStart + buf.readUInt32LE(chunkStart + 20)
  const isUtf8 = (flags & 0x00000100) !== 0
  const offsetsBase = chunkStart + 28
  const strings = []
  for (let i = 0; i < stringCount; i++) {
    const rel = buf.readUInt32LE(offsetsBase + i * 4)
    let pos = stringsStart + rel
    if (pos >= chunkStart + chunkSize) {
      strings.push('')
      continue
    }
    if (isUtf8) {
      const charLen = buf[pos++]
      if (charLen & 0x80) pos++
      let byteLen = buf[pos++]
      if (byteLen & 0x80) byteLen = ((byteLen & 0x7f) << 8) | buf[pos++]
      strings.push(buf.subarray(pos, pos + byteLen).toString('utf8'))
    } else {
      let len = buf.readUInt16LE(pos)
      pos += 2
      if (len & 0x8000) {
        len = ((len & 0x7fff) << 16) | buf.readUInt16LE(pos)
        pos += 2
      }
      strings.push(buf.subarray(pos, pos + len * 2).toString('utf16le'))
    }
  }
  return strings
}

function findManifestPackageAttr(buf, offset, headerSize, strings) {
  const nameIdx = buf.readInt32LE(offset + 20)
  if (strings[nameIdx] !== 'manifest') return null
  const attrStart = buf.readUInt16LE(offset + 24)
  const attrSize = buf.readUInt16LE(offset + 26)
  const attrCount = buf.readUInt16LE(offset + 28)
  let attrPos = offset + headerSize + attrStart
  for (let a = 0; a < attrCount; a++) {
    const attrNameIdx = buf.readInt32LE(attrPos + 4)
    const rawValueIdx = buf.readInt32LE(attrPos + 8)
    const dataType = buf[attrPos + 15]
    const dataVal = buf.readInt32LE(attrPos + 16)
    attrPos += attrSize
    if (strings[attrNameIdx] !== 'package') continue
    if (rawValueIdx >= 0 && rawValueIdx < strings.length) return strings[rawValueIdx]
    if (dataType === 0x03 && dataVal >= 0 && dataVal < strings.length) return strings[dataVal]
  }
  return null
}

function parseManifestPackageFromAxml(buf) {
  if (!buf || buf.length < 8 || buf.readUInt16LE(0) !== 0x0003) {
    throw new Error('Invalid AndroidManifest.xml: missing binary XML header')
  }
  let offset = buf.readUInt16LE(2)
  let strings = []
  while (offset + 8 <= buf.length) {
    const type = buf.readUInt16LE(offset)
    const headerSize = buf.readUInt16LE(offset + 2)
    const size = buf.readUInt32LE(offset + 4)
    if (size < 8 || offset + size > buf.length) break
    if (type === 0x0001) {
      strings = parseAxmlStringPool(buf, offset, size)
    } else if (type === 0x0102) {
      const pkg = findManifestPackageAttr(buf, offset, headerSize, strings)
      if (pkg) return pkg
    }
    offset += size
  }
  throw new Error('Invalid AndroidManifest.xml: <manifest package="..."> attribute not found')
}

export function readApkPackageName(apkPath) {
  const resolved = resolve(apkPath)
  if (!existsSync(resolved)) throw new Error(`APK file not found: ${resolved}`)
  try {
    const out = execFileSync('aapt2', ['dump', 'badging', resolved], {
      encoding: 'utf8',
      timeout: DEFAULT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const m = out.match(/package:\s+name='([^']+)'/)
    if (m?.[1]) return m[1]
  } catch (err) {
    void err
  }
  const manifestBuf = readZipEntry(readFileSync(resolved), 'AndroidManifest.xml')
  if (!manifestBuf) throw new Error(`Invalid APK "${resolved}": AndroidManifest.xml entry missing`)
  return parseManifestPackageFromAxml(manifestBuf)
}

export function assertApkMatchesDevPackage(role, apkPath) {
  const manifestPkg = readApkPackageName(apkPath)
  assertDevPackage(role, manifestPkg)
  return { apkPath: resolve(apkPath), packageName: manifestPkg }
}

function walkApks(dir) {
  const found = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...walkApks(full))
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.apk')) found.push(full)
  }
  return found.sort()
}

export function selectDownloadedApks(downloadDir, mode) {
  const apks = walkApks(downloadDir)
  let tvApk = null
  let phoneApk = null
  for (const apk of apks) {
    let pkg = ''
    try {
      pkg = readApkPackageName(apk)
    } catch (err) {
      void err
      continue
    }
    if (pkg === ALLOWED_TV_PACKAGE && !tvApk) tvApk = apk
    else if (pkg === ALLOWED_PHONE_PACKAGE && !phoneApk) phoneApk = apk
  }
  if (!tvApk) {
    throw new Error(
      `No verified ${ALLOWED_TV_PACKAGE} APK found in "${downloadDir}" (scanned ${apks.map((p) => basename(p)).join(', ') || 'none'}).`
    )
  }
  if (mode === 'two-device' && !phoneApk) {
    throw new Error(
      `No verified ${ALLOWED_PHONE_PACKAGE} APK found in "${downloadDir}" for two-device mode.`
    )
  }
  return { tvApk, phoneApk }
}

export function extractCandidateQrUri(text) {
  const src = String(text || '')
  const matches = src.match(/peartube:\/\/pair\/[A-Za-z0-9_-]{32,128}\?[^\s"'<>\\)]+/g) || []
  for (const raw of matches) {
    const cleaned = raw.replace(/&amp;/g, '&')
    let parsed
    try {
      parsed = new URL(cleaned)
    } catch (err) {
      void err
      continue
    }
    const mode = parsed.searchParams.get('m')
    const pk = parsed.searchParams.get('pk') || ''
    if (mode === 'c' && /^[0-9a-f]{64}$/i.test(pk)) return cleaned
  }
  return null
}

export function defaultQrDecoders() {
  const list = [
    {
      name: 'zbarimg',
      decode: (pngPath, timeoutMs) =>
        execFileSync('zbarimg', ['--quiet', '--raw', pngPath], {
          encoding: 'utf8',
          timeout: timeoutMs,
          stdio: ['ignore', 'pipe', 'pipe']
        }).trim()
    }
  ]
  if (process.platform === 'darwin') {
    const swiftCode = [
      'import CoreImage',
      'import Foundation',
      'let url = URL(fileURLWithPath: CommandLine.arguments[1])',
      'guard let img = CIImage(contentsOf: url),',
      '      let det = CIDetector(ofType: CIDetectorTypeQRCode, context: nil, options: [CIDetectorAccuracy: CIDetectorAccuracyHigh]) else { exit(2) }',
      'let msgs = det.features(in: img).compactMap { ($0 as? CIQRCodeFeature)?.messageString }',
      'if let first = msgs.first { print(first) } else { exit(3) }'
    ].join('\n')
    list.push({
      name: 'swift-coreimage',
      decode: (pngPath, timeoutMs) =>
        execFileSync('swift', ['-e', swiftCode, pngPath], {
          encoding: 'utf8',
          timeout: timeoutMs,
          stdio: ['ignore', 'pipe', 'pipe']
        }).trim()
    })
  }
  list.push({
    name: 'python3-cv2-pyzbar',
    decode: (pngPath, timeoutMs) =>
      execFileSync(
        'python3',
        [
          '-c',
          'import sys\np=sys.argv[1]\ntry:\n import cv2\n d,_,_=cv2.QRCodeDetector().detectAndDecode(cv2.imread(p))\n if d: print(d); sys.exit(0)\nexcept Exception: pass\ntry:\n from PIL import Image; from pyzbar.pyzbar import decode\n r=decode(Image.open(p))\n if r: print(r[0].data.decode()); sys.exit(0)\nexcept Exception: pass\nsys.exit(2)',
          pngPath
        ],
        { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] }
      ).trim()
  })
  return list
}

export function decodeQrFromPng(
  pngPath,
  { timeoutMs = DEFAULT_TIMEOUT_MS, decoders = defaultQrDecoders() } = {}
) {
  const resolved = resolve(pngPath)
  if (!existsSync(resolved)) throw new Error(`Screenshot PNG not found: ${resolved}`)
  const bytes = readFileSync(resolved)
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error(`File is not a valid PNG screenshot: ${resolved}`)
  }
  const errors = []
  for (const dec of decoders) {
    try {
      const out = String(dec.decode(resolved, timeoutMs) || '').trim()
      if (out) return out
      errors.push(`${dec.name}: empty output`)
    } catch (err) {
      errors.push(`${dec.name}: ${err?.code || err?.message || String(err)}`)
    }
  }
  throw new Error(`Failed to decode QR code from screenshot "${resolved}" (${errors.join('; ')}).`)
}

export function extractSasCode(text) {
  const src = String(text || '')
  const jsonMatch = src.match(/(?:"(?:sasCode|sas|code)"\s*:\s*"|sasCode=)(\d{4})\b/)
  if (jsonMatch) return jsonMatch[1]
  const spacedMatch = src.match(
    /(?:text|content-desc)="\s*(\d)\s*[,\s]\s*(\d)\s*[,\s]\s*(\d)\s*[,\s]\s*(\d)\s*"/
  )
  if (spacedMatch) return `${spacedMatch[1]}${spacedMatch[2]}${spacedMatch[3]}${spacedMatch[4]}`
  const plainSpaced = src.match(/(?:^|\s)(\d) (\d) (\d) (\d)(?:\s|$)/)
  if (plainSpaced) return `${plainSpaced[1]}${plainSpaced[2]}${plainSpaced[3]}${plainSpaced[4]}`
  return null
}

export function parseResolvedLauncherComponent(stdout, expectedPkg) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^([a-zA-Z0-9_.]+)\/([a-zA-Z0-9_.$]+)$/)
    if (!m) continue
    if (m[1] !== expectedPkg) {
      throw new Error(
        `Resolved launcher component "${lines[i]}" does not match allowed package "${expectedPkg}".`
      )
    }
    return `${m[1]}/${m[2]}`
  }
  throw new Error(
    `Failed to resolve exported launcher activity for "${expectedPkg}" from output: ${String(stdout || '').trim()}`
  )
}

export function findNodeBoundsCenter(xml, label) {
  const escaped = String(label || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const nodeRe = new RegExp(
    `<node[^>]+(?:text|content-desc)="${escaped}"[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`,
    'i'
  )
  const altRe = new RegExp(
    `<node[^>]+bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"[^>]*(?:text|content-desc)="${escaped}"`,
    'i'
  )
  const m = String(xml || '').match(nodeRe) || String(xml || '').match(altRe)
  if (!m) return null
  const x = Math.round((Number(m[1]) + Number(m[3])) / 2)
  const y = Math.round((Number(m[2]) + Number(m[4])) / 2)
  return { x, y }
}

export function verifyColdRestartXml(xml) {
  const trimmed = String(xml || '').trim()
  if (!trimmed || !trimmed.includes('<hierarchy')) {
    return { ok: false, reason: 'empty_or_invalid_ui_dump' }
  }
  if (trimmed.includes('Start a new channel') && trimmed.includes('Just browse')) {
    return { ok: false, reason: 'regressed_to_s1_welcome' }
  }
  const hasGuestOrUnlinkedMarker =
    trimmed.includes("This TV isn't linked") ||
    trimmed.includes('This TV isn&#39;t linked') ||
    trimmed.includes('Link with your phone') ||
    trimmed.includes('Link TV')
  if (hasGuestOrUnlinkedMarker) {
    return { ok: false, reason: 'guest_or_unlinked_state' }
  }
  const hasAccountScreenMarker =
    trimmed.includes('Account &amp; TV Settings') ||
    trimmed.includes('Account & TV Settings') ||
    trimmed.includes('Add Another Device') ||
    trimmed.includes('Sync Now')
  if (!hasAccountScreenMarker) {
    if (trimmed.includes('This TV is linked')) {
      return { ok: false, reason: 'stale_s5_screen_not_account_s8' }
    }
    return { ok: false, reason: 'not_on_account_screen' }
  }
  const hasLinkedCard =
    trimmed.includes('Linked to ') &&
    (trimmed.includes('text="Linked"') ||
      trimmed.includes('text="Locked"') ||
      trimmed.includes('Up to date'))
  if (!hasLinkedCard) {
    return { ok: false, reason: 'missing_linked_account_card' }
  }
  return { ok: true, reason: '' }
}

export function loadAllowlist({ allowlistPath = '', env = process.env } = {}) {
  const entries = new Set()
  const addTokens = (raw) => {
    for (const line of String(raw || '').split(/\r?\n/)) {
      const stripped = line.replace(/#.*/, '').trim()
      if (!stripped) continue
      for (const token of stripped.split(',')) {
        const clean = token.trim()
        if (clean) entries.add(clean)
      }
    }
  }
  if (allowlistPath) {
    const resolved = resolve(allowlistPath)
    if (!existsSync(resolved)) throw new Error(`Allowlist file not found: ${resolved}`)
    addTokens(readFileSync(resolved, 'utf8'))
  }
  if (env?.PEARTUBE_LAB_ADB_ALLOWLIST) addTokens(env.PEARTUBE_LAB_ADB_ALLOWLIST)
  return entries
}

export function assertAllowlistedDevice(role, serial, allowlist) {
  const clean = String(serial || '').trim()
  if (!clean) {
    throw new Error(`Missing required --${role}-serial target. Refusing to auto-select any device.`)
  }
  if (!allowlist || allowlist.size === 0) {
    throw new Error(
      'Refusing to touch any device: no local lab allowlist provided. Pass --allowlist <path> or set PEARTUBE_LAB_ADB_ALLOWLIST.'
    )
  }
  if (!allowlist.has(clean)) {
    throw new Error(
      `Refusing unauthorized --${role}-serial "${clean}": not listed in local lab allowlist.`
    )
  }
  return clean
}

export function buildExecutionPlan(opts) {
  const steps = []
  if (opts.installFromRun) {
    steps.push({
      id: 'download-and-verify-ci-apks',
      target: 'host',
      description: `Download debug APKs from run ${opts.installFromRun} (${opts.repo}) and verify AndroidManifest.xml package names`
    })
  }
  if (opts.tvApk || opts.installFromRun) {
    steps.push({
      id: 'install-tv-apk',
      target: 'tv',
      description: `Verify manifest=${opts.tvPackage} and install TV APK onto allowlisted ${opts.tvSerial}`
    })
  }
  if (opts.mode === 'two-device' && (opts.phoneApk || opts.installFromRun)) {
    steps.push({
      id: 'install-phone-apk',
      target: 'phone',
      description: `Verify manifest=${opts.phonePackage} and install Phone APK onto allowlisted ${opts.phoneSerial}`
    })
  }
  steps.push(
    {
      id: 'reset-tv-dev-state',
      target: 'tv',
      description: `Clear ${opts.tvPackage} app data and launch S1 Welcome via resolved exported launcher`
    },
    {
      id: 'capture-s1-welcome',
      target: 'tv',
      description: 'Poll uiautomator /dev/tty for S1 Welcome and capture screenshot'
    },
    {
      id: 'enter-s2-qr-decode-png',
      target: 'tv',
      description:
        'Open S2 QR screen, capture PNG screenshot, decode pk-pinned m=c URI from PNG on host'
    },
    {
      id: 'pair-verify-sas-approve',
      target: opts.mode === 'two-device' ? 'phone' : 'headless-phone',
      description:
        opts.mode === 'two-device'
          ? `Launch exported ${opts.phonePackage} launcher on ${opts.phoneSerial}, stop on SAS to match both observed 4-digit codes, then approve`
          : 'Dial decoded TV QR from headless JS phone node, require observed matching 4-digit TV SAS before approving'
    },
    {
      id: 'verify-s5-and-cold-restart',
      target: 'tv',
      description: `Wait for S5 Linked, force-stop ${opts.tvPackage}, relaunch, open Account S8 and verify linked Account card`
    },
    {
      id: 'write-report',
      target: 'host',
      description: `Write report.json and app-scoped diagnostics to ${opts.outDir}`
    }
  )
  return {
    mode: opts.mode,
    dryRun: opts.dryRun,
    interactive: opts.interactive,
    tvSerial: opts.tvSerial,
    phoneSerial: opts.phoneSerial || null,
    tvPackage: opts.tvPackage,
    phonePackage: opts.phonePackage,
    outDir: opts.outDir,
    steps
  }
}
