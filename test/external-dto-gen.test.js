import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEBRID_TYPES, INDEXER_TYPES } from '../src/external/store.js'
import { formatSearchResponse } from '../src/external/unified.js'
import { formatPlayResponse } from '../src/external/search-request.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const camelToSnake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()

test('gen-external-dtos --check confirms generated Swift, Kotlin, and Rust DTOs match spec/external-dto.json', () => {
  const out = execFileSync(
    process.execPath,
    [join(ROOT, 'scripts/gen-external-dtos.mjs'), '--check'],
    { cwd: ROOT, encoding: 'utf8' }
  )
  assert.equal(out.trim(), 'external-dtos:check ok')
})

test('spec/external-dto.json emits every declared DTO and field across Swift, Kotlin, and Rust', () => {
  const spec = JSON.parse(read('spec/external-dto.json'))
  const swift = read('ios/App/GeneratedExternalDtos.swift')
  const kotlin = read('android/app/src/main/kotlin/com/peartube/shared/GeneratedExternalDtos.kt')
  const rust = read('desktop/src/external_dto_gen.rs')

  assert.ok(spec.types.length >= 28, `expected >= 28 wire DTOs, got ${spec.types.length}`)

  for (const dto of spec.types) {
    if (dto.names.swift) {
      assert.match(
        swift,
        new RegExp(`\\bstruct ${dto.names.swift}\\b`),
        `Swift missing struct ${dto.names.swift}`
      )
      for (const f of dto.fields) {
        if (f.targets && !f.targets.includes('swift')) continue
        const prop = f.swift?.name || f.wire
        assert.match(
          swift,
          new RegExp(`\\bvar ${prop}:`),
          `Swift ${dto.names.swift} missing var ${prop}`
        )
      }
    }
    if (dto.names.kt) {
      assert.match(
        kotlin,
        new RegExp(`\\bdata class ${dto.names.kt}\\b`),
        `Kotlin missing data class ${dto.names.kt}`
      )
      for (const f of dto.fields) {
        if (f.targets && !f.targets.includes('kt')) continue
        const prop = f.kt?.name || f.wire
        assert.match(
          kotlin,
          new RegExp(`\\bval ${prop}:`),
          `Kotlin ${dto.names.kt} missing val ${prop}`
        )
      }
    }
    if (dto.names.rs) {
      assert.match(
        rust,
        new RegExp(`\\bpub struct ${dto.names.rs}\\b`),
        `Rust missing struct ${dto.names.rs}`
      )
      for (const f of dto.fields) {
        if (f.targets && !f.targets.includes('rs')) continue
        const prop = f.rs?.name || camelToSnake(f.wire)
        assert.match(
          rust,
          new RegExp(`\\bpub ${prop}:`),
          `Rust ${dto.names.rs} missing field ${prop}`
        )
      }
    }
  }
})

test('spec/external-dto.json enums and wire keys match src/external/*.js contracts', () => {
  const spec = JSON.parse(read('spec/external-dto.json'))
  const byId = new Map(spec.types.map((t) => [t.id, new Set(t.fields.map((f) => f.wire))]))

  assert.deepEqual(
    new Set(spec.enums.debridProviders.map((d) => d.id)),
    DEBRID_TYPES,
    'debridProviders must match src/external/store.js DEBRID_TYPES'
  )
  assert.deepEqual(
    new Set(spec.enums.indexerTypes.map((i) => i.id)),
    INDEXER_TYPES,
    'indexerTypes must match src/external/store.js INDEXER_TYPES'
  )

  const searchSample = formatSearchResponse({
    parsed: {
      id: 'imdb:tt0133093',
      imdbId: 'tt0133093',
      type: 'movie',
      season: null,
      episode: null
    },
    query: 'The Matrix',
    library: [],
    global: [],
    candidates: [],
    errors: [],
    homeRelayConfigured: false
  })
  const searchFields = byId.get('ExternalSearchResult')
  for (const key of [
    'id',
    'imdbId',
    'type',
    'season',
    'episode',
    'query',
    'peartube',
    'peartubeHits',
    'candidates',
    'counts',
    'errors',
    'warnings',
    'homeRelayConfigured'
  ]) {
    assert.ok(key in searchSample, `formatSearchResponse missing wire key ${key}`)
    assert.ok(searchFields.has(key), `ExternalSearchResult spec missing wire key ${key}`)
  }

  const countsFields = byId.get('ExternalSearchCounts')
  for (const key of Object.keys(searchSample.counts)) {
    assert.ok(countsFields.has(key), `ExternalSearchCounts spec missing wire key ${key}`)
  }

  const playSample = formatPlayResponse({
    mode: 'external',
    token: 'tok-1',
    streamUrl: '/v1/external/stream/tok-1',
    directUrl: '',
    filename: 'movie.mkv',
    sizeBytes: 123,
    provider: 'realdebrid',
    cached: true,
    candidate: null,
    candidates: [],
    errors: [],
    canSaveToPearTube: true,
    homeRelayConfigured: false
  })
  const playFields = byId.get('ExternalPlayResult')
  for (const key of Object.keys(playSample)) {
    assert.ok(playFields.has(key), `ExternalPlayResult spec missing wire key ${key}`)
  }

  const storeSrc = read('src/external/store.js')
  const managerSrc = read('src/external/manager.js')
  const catalogSrc = read('src/external/catalog.js')

  for (const key of byId.get('ExternalConfig')) {
    if (key === 'capabilities') {
      assert.ok(managerSrc.includes('capabilities:'), 'manager.js must emit capabilities')
    } else {
      assert.ok(storeSrc.includes(key), `store.js missing ExternalConfig wire key ${key}`)
    }
  }
  for (const key of byId.get('ExternalCapabilities')) {
    assert.ok(managerSrc.includes(key), `manager.js missing ExternalCapabilities wire key ${key}`)
  }
  for (const key of byId.get('CatalogBrowseItem')) {
    assert.ok(catalogSrc.includes(key), `catalog.js missing CatalogBrowseItem wire key ${key}`)
  }
  for (const key of byId.get('CatalogTitleDetail')) {
    assert.ok(catalogSrc.includes(key), `catalog.js missing CatalogTitleDetail wire key ${key}`)
  }
})

test('hand-maintained platform files delegate to generated DTOs and Xcode/Cargo wire them in', () => {
  const swiftApi = read('ios/App/ExternalStreamingApi.swift')
  for (const name of [
    'DebridProviderConfig',
    'IndexerConfig',
    'TorrentEngineConfig',
    'ExternalStreamingConfig',
    'ExternalStreamCandidate',
    'ExternalSearchResult',
    'ExternalPlayResult',
    'CatalogItem',
    'CatalogTitleDetail'
  ]) {
    assert.doesNotMatch(
      swiftApi,
      new RegExp(`\\bstruct ${name}\\b`),
      `ExternalStreamingApi.swift must not re-declare generated struct ${name}`
    )
  }

  const ktApi = read('android/app/src/main/kotlin/com/peartube/app/ExternalStreamingApi.kt')
  for (const name of [
    'ExternalDebridConfig',
    'ExternalIndexerConfig',
    'ExternalTorrentConfig',
    'ExternalStreamingConfig',
    'ExternalCandidate',
    'ExternalSearchResult',
    'ExternalPlayResult',
    'CatalogBrowseItem',
    'CatalogTitleDetail'
  ]) {
    assert.doesNotMatch(
      ktApi,
      new RegExp(`\\bdata class ${name}\\b`),
      `ExternalStreamingApi.kt must not re-declare generated data class ${name}`
    )
    assert.ok(
      ktApi.includes(`typealias ${name} = com.peartube.shared.${name}`),
      `ExternalStreamingApi.kt must re-export ${name} via typealias`
    )
  }

  const rsApi = read('desktop/src/external_api.rs')
  assert.ok(rsApi.includes('pub use crate::external_dto_gen::*;'))
  for (const name of [
    'ExternalConfig',
    'DebridProviderView',
    'TorrentConfigView',
    'ExternalCapabilities',
    'ExternalCandidate',
    'ExternalSearchResult',
    'ExternalPlayResult',
    'CatalogBrowseItem',
    'CatalogTitleDetail'
  ]) {
    assert.doesNotMatch(
      rsApi,
      new RegExp(`\\bpub struct ${name}\\b`),
      `desktop/src/external_api.rs must not re-declare generated struct ${name}`
    )
  }

  const rsLib = read('desktop/src/lib.rs')
  assert.ok(rsLib.includes('pub mod external_dto_gen;'))

  const pbxproj = read('ios/PearTube.xcodeproj/project.pbxproj')
  assert.ok(pbxproj.includes('GeneratedExternalDtos.swift in Sources'))
})
