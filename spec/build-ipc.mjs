// Wire schema and HRPC definition for PearTube's local app-to-worker IPC channel.
// Isolated from P2P Protomux `spec/hyperschema/` so local IPC evolution never bumps P2P wire versions.
// `npm run schema:ipc` writes:
//   - spec/ipc-schema/{schema.json,index.js}            (JS Hyperschema)
//   - spec/ipc-hrpc/{hrpc.json,index.js,messages.js}    (JS HRPC over bare-rpc)
//   - ios/Packages/PearTubeIPC/{Schema,HRPC}            (Swift SPM packages via hyperschema-swift + hrpc-swift)
//   - spec/ipc-fixtures.json                            (canonical hex vectors for Rust and Kotlin parity tests)
// Append only: never reorder, retype, or remove fields or command IDs.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import b4a from 'b4a'
import c from 'compact-encoding'
import Hyperschema from 'hyperschema'
import HRPCBuilder from 'hrpc'
import SwiftHyperschema from 'hyperschema-swift'
import SwiftHRPC from 'hrpc-swift'

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const schemaDir = fileURLToPath(new URL('./ipc-schema', import.meta.url))
const hrpcDir = fileURLToPath(new URL('./ipc-hrpc', import.meta.url))
const fixturesPath = fileURLToPath(new URL('./ipc-fixtures.json', import.meta.url))
const swiftSchemaDir = `${rootDir}/ios/Packages/PearTubeIPC/Schema`
const swiftHrpcDir = `${rootDir}/ios/Packages/PearTubeIPC/HRPC`

const req = (name, type) => ({ name, type, required: true })

function registerTypes(schema) {
  const ns = schema.namespace('peartube-ipc')

  // kind: 'p2p' | 'external' | 'discover'. blobs: '' when unset. blobSpec: empty buffer when unset.
  // purpose: 'play' | 'download' | 'probe'.
  ns.register({
    name: 'media-open-req',
    fields: [
      req('kind', 'string'),
      req('key', 'string'),
      req('blobs', 'string'),
      req('blobSpec', 'buffer'),
      req('purpose', 'string')
    ]
  })

  // size: -1 when unbounded/live.
  ns.register({
    name: 'media-open-res',
    fields: [
      req('handle', 'uint'),
      req('size', 'int'),
      req('seekable', 'bool'),
      req('mime', 'string'),
      req('ext', 'string'),
      req('suggestedFilename', 'string')
    ],
    flagsPosition: 0
  })

  // length: 0 = stream through EOF (for downloads and live streams).
  ns.register({
    name: 'media-read-req',
    fields: [req('handle', 'uint'), req('offset', 'uint'), req('length', 'uint')]
  })

  ns.register({
    name: 'media-close-req',
    fields: [req('handle', 'uint')]
  })

  ns.register({
    name: 'ok-res',
    fields: [req('ok', 'bool')],
    flagsPosition: 0
  })

  // kind: 'p2p' | 'discover-thumb' | 'provider-thumb'. provider: '' when unused.
  ns.register({
    name: 'art-get-req',
    fields: [req('kind', 'string'), req('id', 'string'), req('provider', 'string')]
  })

  ns.register({
    name: 'art-get-res',
    fields: [
      req('found', 'bool'),
      req('mime', 'string'),
      req('etag', 'string'),
      req('bytes', 'buffer')
    ],
    flagsPosition: 0
  })

  ns.register({
    name: 'control-req',
    fields: [req('method', 'string'), req('paramsJson', 'string')]
  })

  ns.register({
    name: 'control-res',
    fields: [req('resultJson', 'string')]
  })

  ns.register({
    name: 'event-msg',
    fields: [req('name', 'string'), req('payloadJson', 'string')]
  })
}

function registerCommands(hrpc) {
  const ns = hrpc.namespace('peartube-ipc')

  ns.register({
    name: 'media-open',
    request: { name: '@peartube-ipc/media-open-req', stream: false },
    response: { name: '@peartube-ipc/media-open-res', stream: false }
  })

  ns.register({
    name: 'media-read',
    request: { name: '@peartube-ipc/media-read-req', stream: false },
    response: { name: 'raw', stream: true }
  })

  ns.register({
    name: 'media-close',
    request: { name: '@peartube-ipc/media-close-req', stream: false },
    response: { name: '@peartube-ipc/ok-res', stream: false }
  })

  ns.register({
    name: 'art-get',
    request: { name: '@peartube-ipc/art-get-req', stream: false },
    response: { name: '@peartube-ipc/art-get-res', stream: false }
  })

  ns.register({
    name: 'control-call',
    request: { name: '@peartube-ipc/control-req', stream: false },
    response: { name: '@peartube-ipc/control-res', stream: false }
  })

  ns.register({
    name: 'control-stream',
    request: { name: '@peartube-ipc/control-req', stream: false },
    response: { name: 'raw', stream: true }
  })

  ns.register({
    name: 'worker-event',
    request: { name: '@peartube-ipc/event-msg', send: true }
  })

  ns.register({
    name: 'host-event',
    request: { name: '@peartube-ipc/event-msg', send: true }
  })
}

// 1. JS Hyperschema + HRPC
const jsSchema = Hyperschema.from(schemaDir)
registerTypes(jsSchema)
Hyperschema.toDisk(jsSchema, { esm: true })

const jsHrpc = HRPCBuilder.from(schemaDir, hrpcDir)
registerCommands(jsHrpc)
HRPCBuilder.toDisk(jsHrpc, hrpcDir, { esm: true })

// 2. Swift Hyperschema + HRPC SPM packages
const swiftSchema = SwiftHyperschema.from(swiftSchemaDir)
registerTypes(swiftSchema)
SwiftHyperschema.toDisk(swiftSchema, swiftSchemaDir)

const swiftHrpc = SwiftHRPC.from(swiftSchema, swiftHrpcDir)
registerCommands(swiftHrpc)
SwiftHRPC.toDisk(swiftHrpc, swiftHrpcDir, {
  schemaPackagePath: '../Schema',
  schemaPackageName: 'Schema',
  schemaPackageId: 'Schema'
})
// Match Schema/Package.swift and bare-rpc-swift minimum platforms (.macOS(.v13), .iOS(.v15)).
const hrpcPkgPath = join(swiftHrpcDir, 'Package.swift')
const hrpcPkg = readFileSync(hrpcPkgPath, 'utf8')
  .replace('platforms: [.macOS(.v11), .iOS(.v14)]', 'platforms: [.macOS(.v13), .iOS(.v15)]')
  .replace('package: "schema"', 'package: "Schema"')
writeFileSync(hrpcPkgPath, hrpcPkg)

// 3. Emit cross-language canonical byte fixtures (verified by Rust & Kotlin tests)
const { getEncoding } = await import(new URL('./ipc-schema/index.js', import.meta.url))
const encodeHex = (name, value) => b4a.toString(c.encode(getEncoding(name), value), 'hex')

const sampleFixtures = {
  version: jsHrpc.version,
  commands: Object.fromEntries(jsHrpc.toJSON().schema.map((h) => [h.name, h.id])),
  vectors: [
    {
      type: '@peartube-ipc/media-open-req',
      value: {
        kind: 'p2p',
        key: 'imdb:tt0133093',
        blobs: 'a'.repeat(64),
        blobSpecHex: '01020304',
        purpose: 'play'
      },
      hex: encodeHex('@peartube-ipc/media-open-req', {
        kind: 'p2p',
        key: 'imdb:tt0133093',
        blobs: 'a'.repeat(64),
        blobSpec: b4a.from('01020304', 'hex'),
        purpose: 'play'
      })
    },
    {
      type: '@peartube-ipc/media-open-res',
      value: {
        handle: 7,
        size: 1048576,
        seekable: true,
        mime: 'audio/flac',
        ext: 'flac',
        suggestedFilename: '01 - X.flac'
      },
      hex: encodeHex('@peartube-ipc/media-open-res', {
        handle: 7,
        size: 1048576,
        seekable: true,
        mime: 'audio/flac',
        ext: 'flac',
        suggestedFilename: '01 - X.flac'
      })
    },
    {
      type: '@peartube-ipc/media-open-res',
      value: {
        handle: 8,
        size: -1,
        seekable: false,
        mime: 'video/mp2t',
        ext: 'ts',
        suggestedFilename: ''
      },
      hex: encodeHex('@peartube-ipc/media-open-res', {
        handle: 8,
        size: -1,
        seekable: false,
        mime: 'video/mp2t',
        ext: 'ts',
        suggestedFilename: ''
      })
    },
    {
      type: '@peartube-ipc/media-read-req',
      value: { handle: 7, offset: 524288, length: 524288 },
      hex: encodeHex('@peartube-ipc/media-read-req', { handle: 7, offset: 524288, length: 524288 })
    },
    {
      type: '@peartube-ipc/media-close-req',
      value: { handle: 7 },
      hex: encodeHex('@peartube-ipc/media-close-req', { handle: 7 })
    },
    {
      type: '@peartube-ipc/ok-res',
      value: { ok: true },
      hex: encodeHex('@peartube-ipc/ok-res', { ok: true })
    },
    {
      type: '@peartube-ipc/art-get-req',
      value: { kind: 'p2p', id: 'b'.repeat(64), provider: '' },
      hex: encodeHex('@peartube-ipc/art-get-req', { kind: 'p2p', id: 'b'.repeat(64), provider: '' })
    },
    {
      type: '@peartube-ipc/art-get-res',
      value: { found: true, mime: 'image/webp', etag: '"abc"', bytesHex: 'deadbeef' },
      hex: encodeHex('@peartube-ipc/art-get-res', {
        found: true,
        mime: 'image/webp',
        etag: '"abc"',
        bytes: b4a.from('deadbeef', 'hex')
      })
    },
    {
      type: '@peartube-ipc/control-req',
      value: { method: 'status', paramsJson: '{}' },
      hex: encodeHex('@peartube-ipc/control-req', { method: 'status', paramsJson: '{}' })
    },
    {
      type: '@peartube-ipc/control-res',
      value: { resultJson: '{"peers":4}' },
      hex: encodeHex('@peartube-ipc/control-res', { resultJson: '{"peers":4}' })
    },
    {
      type: '@peartube-ipc/event-msg',
      value: { name: 'update', payloadJson: '{}' },
      hex: encodeHex('@peartube-ipc/event-msg', { name: 'update', payloadJson: '{}' })
    }
  ]
}

writeFileSync(fixturesPath, JSON.stringify(sampleFixtures, null, 2) + '\n')
