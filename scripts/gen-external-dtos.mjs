#!/usr/bin/env node
// Generates and verifies External Streaming & Catalog wire DTOs across
// iOS Swift, Android Kotlin, and Desktop Rust from spec/external-dto.json.
// Usage:
//   node scripts/gen-external-dtos.mjs          # write generated targets
//   node scripts/gen-external-dtos.mjs --check  # exit 1 if any target drifted
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const CHECK = process.argv.includes('--check')
const HEADER =
  '// Generated from spec/external-dto.json.\n// Do not edit by hand; run `node scripts/gen-external-dtos.mjs`.'
const q = (s) => JSON.stringify(s)
const toSnake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
const toCamel = (s) => s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase())
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const forTarget = (f, t) => !f.targets || f.targets.includes(t)
const targetDef = (f, t) =>
  isObj(f.default) && ('kt' in f.default || 'swift' in f.default || 'rs' in f.default)
    ? f.default[t]
    : f.default

const mkMap = (s) => Object.fromEntries(s.split(' ').map((p) => p.split(':')))
const PRIMS = {
  rs: mkMap(
    'string:String bool:bool int:i32 i64:i64 u16:u16 u32:u32 u64:u64 usize:usize f64:f64 json:Value'
  ),
  swift: mkMap(
    'string:String bool:Bool int:Int i64:Int u16:Int u32:Int u64:Int usize:Int f64:Double Entry:MediaEntry'
  ),
  kt: mkMap(
    'string:String bool:Boolean int:Int i64:Long u16:Int u32:Int u64:Long usize:Int f64:Double'
  )
}

function unwrapType(raw) {
  if (raw.startsWith('[') && raw.endsWith(']')) return { kind: 'list', inner: raw.slice(1, -1) }
  if (raw.endsWith('?')) return { kind: 'opt', inner: raw.slice(0, -1) }
  return { kind: 'base', inner: raw }
}

function mapType(raw, lang, nm) {
  const u = unwrapType(raw)
  if (u.kind === 'list') {
    const inner = mapType(u.inner, lang, nm)
    if (lang === 'rs') return `Vec<${inner}>`
    return lang === 'swift' ? `[${inner}]` : `List<${inner}>`
  }
  if (u.kind === 'opt') {
    const inner = mapType(u.inner, lang, nm)
    return lang === 'rs' ? `Option<${inner}>` : `${inner}?`
  }
  return PRIMS[lang][u.inner] || nm.get(u.inner) || u.inner
}

function scalarLit(val, ty, emptyArr, nullLit) {
  if (val === null || val === undefined) return nullLit
  if (Array.isArray(val)) return emptyArr
  if (isObj(val)) return `${ty}()`
  if (typeof val === 'string') return q(val)
  if (typeof val === 'boolean') return String(val)
  if (ty === 'Long') return `${val}L`
  return ty === 'Double' && Number.isInteger(val) ? `${val}.0` : String(val)
}

function validateSpec(spec) {
  if (!isObj(spec) || !isObj(spec.enums) || !Array.isArray(spec.types)) throw new Error('Bad spec')
  for (const k of ['debridProviders', 'indexerTypes', 'usenetBridgeTypes', 'maxResolutions']) {
    if (!Array.isArray(spec.enums[k]) || !spec.enums[k].length) throw new Error(`Bad enums.${k}`)
  }
  const seen = new Set()
  for (const dto of spec.types) {
    if (!isObj(dto) || !dto.id || !isObj(dto.names) || !Array.isArray(dto.fields))
      throw new Error(`Bad DTO: ${q(dto?.id)}`)
    if (seen.has(dto.id)) throw new Error(`Duplicate DTO: ${dto.id}`)
    seen.add(dto.id)
    const wires = new Set()
    for (const f of dto.fields) {
      if (!isObj(f) || !f.wire || !f.type) throw new Error(`Bad field in ${dto.id}`)
      if (wires.has(f.wire)) throw new Error(`Duplicate wire key ${dto.id}.${f.wire}`)
      wires.add(f.wire)
    }
  }
}

// ---- Rust Renderer ----

function rsDefExpr(f, rawType, nm) {
  const def = targetDef(f, 'rs')
  const u = unwrapType(rawType)
  if (u.kind === 'list') return 'Vec::new()'
  if (u.kind === 'opt') return 'None'
  if (u.inner === 'string') return def ? `${q(def)}.into()` : 'String::new()'
  if (u.inner === 'bool') return String(Boolean(def))
  if (u.inner === 'f64') {
    const n = Number(def || 0)
    return Number.isInteger(n) ? `${n}.0` : String(n)
  }
  return u.inner in PRIMS.rs ? String(def ?? 0) : `${mapType(rawType, 'rs', nm)}::default()`
}

function rsIsZero(f, rawType) {
  const def = targetDef(f, 'rs')
  const u = unwrapType(rawType)
  if (u.kind === 'list' || u.kind === 'opt') return true
  if (u.inner === 'string' || u.inner === 'bool') return !def
  return u.inner in PRIMS.rs ? Number(def || 0) === 0 : true
}

const RS_HEAD = `${HEADER}\n#![forbid(unsafe_code)]\n\nuse serde::{Deserialize, Serialize};\nuse serde_json::Value;`
const RS_FILE_IDX =
  'fn deserialize_optional_file_idx<\'de, D: serde::Deserializer<\'de>>(d: D) -> Result<Option<u32>, D::Error> {\n    match Option::<i64>::deserialize(d)? {\n        None => Ok(None),\n        Some(v) if v < 0 => Ok(None),\n        Some(v) => u32::try_from(v).map(Some).map_err(|_| serde::de::Error::custom("fileIdx out of u32 range")),\n    }\n}'

function renderRust(spec) {
  const nm = new Map(spec.types.filter((t) => t.names.rs).map((t) => [t.id, t.names.rs]))
  const pairs = (name, items) =>
    `pub const ${name}: &[(&str, &str)] = &[\n${items.map((x) => `    (${q(x.id)}, ${q(x.label)}),`).join('\n')}\n];`
  const out = [
    RS_HEAD,
    pairs('DEBRID_PROVIDERS', spec.enums.debridProviders),
    pairs('INDEXER_TYPES', spec.enums.indexerTypes),
    pairs('USENET_BRIDGE_TYPES', spec.enums.usenetBridgeTypes),
    `pub const MAX_RESOLUTIONS: &[&str] = &[${spec.enums.maxResolutions.map(q).join(', ')}];`,
    RS_FILE_IDX
  ]
  for (const dto of spec.types) {
    if (!dto.names.rs) continue
    const rsName = dto.names.rs
    const isReq = dto.kind === 'request'
    const fields = dto.fields.filter((f) => forTarget(f, 'rs'))
    const customDef = !isReq && fields.some((f) => !rsIsZero(f, f.rs?.type || f.type))
    const drv = ['Clone', 'Debug', ...(customDef ? [] : ['Default']), ...(dto.rs?.derives || [])]
    drv.push(isReq ? 'Serialize' : 'Deserialize')
    const body = fields.map((f) => {
      const fn = f.rs?.name || toSnake(f.wire)
      const sa = []
      if (toCamel(fn) !== f.wire) sa.push(`rename = ${q(f.wire)}`)
      if (isReq) sa.push('skip_serializing_if = "Option::is_none"')
      if (f.rs?.deserializer) sa.push('default', `deserialize_with = ${q(f.rs.deserializer)}`)
      const p1 = sa.length ? `    #[serde(${sa.join(', ')})]\n` : ''
      const p2 = f.rs?.allowDeadCode ? '    #[allow(dead_code)]\n' : ''
      return `${p1}${p2}    pub ${fn}: ${mapType(f.rs?.type || f.type, 'rs', nm)},`
    })
    const attr = `#[serde(rename_all = "camelCase"${isReq ? '' : ', default'})]`
    out.push(`#[derive(${drv.join(', ')})]\n${attr}\npub struct ${rsName} {\n${body.join('\n')}\n}`)
    if (customDef) {
      const defs = fields.map(
        (f) =>
          `            ${f.rs?.name || toSnake(f.wire)}: ${rsDefExpr(f, f.rs?.type || f.type, nm)},`
      )
      out.push(
        `impl Default for ${rsName} {\n    fn default() -> Self {\n        Self {\n${defs.join('\n')}\n        }\n    }\n}`
      )
    }
    if (dto.rs?.alias) out.push(`pub type ${dto.rs.alias} = ${rsName};`)
  }
  return `${out.join('\n\n')}\n`
}

// ---- Swift Renderer ----

const sProp = (f) => f.swift?.name || f.wire
const sTypeOf = (f, nm) => f.swift?.rawType || mapType(f.swift?.type || f.type, 'swift', nm)
const sLit = (val, st) => scalarLit(val, st, '[]', 'nil')

function swiftFlex(f, st, nm) {
  if (f.swift?.raw) return null
  const u = unwrapType(f.swift?.type || f.type)
  if (u.kind === 'opt') return `@FlexOpt<${mapType(u.inner, 'swift', nm)}>`
  if (u.kind === 'list') return `@Flex<DArr<${mapType(u.inner, 'swift', nm)}>>`
  if (f.swift?.flex) return `@Flex<${f.swift.flex}>`
  const def = targetDef(f, 'swift')
  if (st === 'Bool') return def ? '@Flex<DTrue>' : '@Flex<DFalse>'
  if (st === 'String') return '@Flex<DStr>'
  if (st === 'Int') return def === 1 ? '@Flex<DOne>' : '@Flex<DZero>'
  if (st === 'Double') return def === 1 ? '@Flex<DOneD>' : '@Flex<DZeroD>'
  return '@FlexObj'
}

function swiftDecodeExpr(f, st, nm) {
  if (f.swift?.decodeExpr) return f.swift.decodeExpr
  const k = `.${sProp(f)}`
  if (f.swift?.uuidDefault) return `c.optStr(${k}) ?? UUID().uuidString`
  if (f.swift?.flexStr) return `c.flexStr(${k}) ?? ""`
  const u = unwrapType(f.swift?.type || f.type)
  const def = targetDef(f, 'swift')
  if (u.kind === 'list') return `c.arr(${k})`
  if (u.kind === 'opt') {
    const m = { Int: 'c.int', Double: 'c.dbl', Bool: 'c.optBool', String: 'c.optStr' }
    return `${m[mapType(u.inner, 'swift', nm)] || 'c.dec'}(${k})`
  }
  if (st === 'String') return def ? `c.str(${k}, ${q(def)})` : `c.str(${k})`
  if (st === 'Bool') return def ? `c.bool(${k}, true)` : `c.bool(${k})`
  if (st === 'Int') return `c.int(${k}, ${def ?? 0})`
  return st === 'Double' ? `c.dbl(${k}, ${def ?? 0})` : `c.dec(${k}) ?? ${st}()`
}

function renderSwiftPayload(dto, fields) {
  const pay = dto.swift?.payload
  if (!pay) return []
  if (pay.omitEmpty) {
    const byW = new Map(fields.map((f) => [f.wire, sProp(f)]))
    const ps = (pay.order || fields.map((f) => f.wire)).map((w) => `(${q(w)}, ${byW.get(w)})`)
    return [`    func toPayload() -> [String: Any] { nonEmptyPayload([${ps.join(', ')}]) }`]
  }
  const ent = fields
    .filter((f) => !f.swift?.payloadSkip)
    .map((f) => `${q(f.wire)}: ${sProp(f)}`)
    .join(', ')
  if (!pay.secret) return [`    func toPayload() -> [String: Any] { [${ent}] }`]
  const s = pay.secret
  return [
    `    func toPayload(${s.param}: String? = nil) -> [String: Any] {\n        var out: [String: Any] = [${ent}]\n        appendSecret(&out, key: ${q(s.key)}, override: ${s.param}, hasExisting: ${s.hasField})\n        return out\n    }`
  ]
}

function renderSwiftEnums(e) {
  const sw = (p, xs, fn) =>
    `    var ${p}: String {\n        switch self {\n${xs.map((x) => `        case .${x.id}: return ${q(fn(x))}`).join('\n')}\n        }\n    }`
  const mk = (n, cs, b) =>
    `enum ${n}: String, CaseIterable, Identifiable, Codable, Hashable {\n    case ${cs}\n    var id: String { rawValue }\n${b}\n}`
  const ids = (xs) => xs.map((x) => x.id).join(', ')
  const kk = e.indexerTypes.filter((i) => i.needsApiKey).map((i) => `self == .${i.id}`)
  const ix = `${sw('label', e.indexerTypes, (i) => i.swiftLabel || i.label)}\n${sw('urlPlaceholder', e.indexerTypes, (i) => i.swiftPlaceholder || i.placeholder)}\n    var needsApiKey: Bool { ${kk.join(' || ')} }`
  return [
    mk(
      'DebridProviderKind',
      ids(e.debridProviders),
      sw('label', e.debridProviders, (d) => d.label)
    ),
    mk('IndexerKind', ids(e.indexerTypes), ix),
    mk(
      'UsenetBridgeKind',
      ids(e.usenetBridgeTypes),
      sw('label', e.usenetBridgeTypes, (u) => u.label)
    ),
    mk(
      'ExternalResolutionCeiling',
      e.maxResolutions.map((r) => `r${r} = ${q(r)}`).join(', '),
      '    var label: String { self == .r2160p ? "4K (2160p)" : rawValue }'
    )
  ]
}

function renderSwiftDecode(dto, fields, nm) {
  const body = ['    init(from decoder: Decoder) throws {']
  if (dto.swift?.singleStringFallback) {
    const args = Object.entries(dto.swift.singleStringFallback).map(([k, v]) => `${k}: ${v}`)
    body.push(
      `        if let plain = trySingleDecode(try decoder.singleValueContainer(), String.self) { self.init(${args.join(', ')}); return }`
    )
  }
  body.push('        let c = try decoder.container(keyedBy: CodingKeys.self)')
  for (const pre of dto.swift?.decodePreamble || []) body.push(`        ${pre}`)
  const preVars = new Map()
  const fbSrc = new Set(fields.map((f) => f.swift?.decodeFallback).filter(Boolean))
  for (const f of fields) {
    const fn = sProp(f)
    const st = sTypeOf(f, nm)
    if (f.swift?.decodeVar) {
      body.push(`        let ${f.swift.decodeVar}: ${st} = ${swiftDecodeExpr(f, st, nm)}`)
      preVars.set(f.wire, f.swift.decodeVar)
    } else if (fbSrc.has(fn)) {
      body.push(`        let _${fn} = ${swiftDecodeExpr(f, st, nm)}`)
      preVars.set(f.wire, `_${fn}`)
    }
  }
  const argExpr = (f) => {
    if (preVars.has(f.wire)) return preVars.get(f.wire)
    const ex = swiftDecodeExpr(f, sTypeOf(f, nm), nm)
    if (!f.swift?.decodeFallback) return ex
    const src = preVars.get(f.swift.decodeFallback) || `_${f.swift.decodeFallback}`
    return `{ let v = ${ex}; return v.isEmpty ? ${src} : v }()`
  }
  if (dto.swift?.noMemberwiseInit) {
    for (const f of fields) body.push(`        self.${sProp(f)} = ${argExpr(f)}`)
  } else {
    body.push(`        self.init(${fields.map((f) => `${sProp(f)}: ${argExpr(f)}`).join(', ')})`)
  }
  return `${body.join('\n')}\n    }`
}

function renderSwiftStruct(dto, nm) {
  const mode = dto.swift?.mode || 'flex'
  const fields = dto.fields.filter((f) => forTarget(f, 'swift'))
  const conf = (dto.swift?.conformances || ['Decodable', 'Hashable']).join(', ')
  const lines = [`struct ${dto.names.swift}: ${conf} {`]
  for (const f of fields) {
    const st = sTypeOf(f, nm)
    const def = sLit(targetDef(f, 'swift'), st)
    const wrap = mode === 'flex' ? swiftFlex(f, st, nm) : null
    const tail = mode === 'flex' || mode === 'struct' || dto.swift?.emptyInit ? ` = ${def}` : ''
    lines.push(`    ${wrap ? `${wrap} ` : ''}var ${sProp(f)}: ${st}${tail}`)
  }
  for (const c of dto.swift?.computed || []) lines.push(`    ${c}`)
  if (
    mode === 'custom' ||
    mode === 'customExt' ||
    fields.some((f) => (f.swift?.codingKey || f.wire) !== sProp(f))
  ) {
    const kp = (f) => {
      const ck = f.swift?.codingKey || f.wire
      return sProp(f) === ck ? sProp(f) : `${sProp(f)} = ${q(ck)}`
    }
    lines.push(
      `    enum CodingKeys: String, CodingKey { case ${[...fields.map(kp), ...(dto.swift?.extraCodingKeys || [])].join(', ')} }`
    )
  }
  if ((mode === 'custom' || mode === 'customExt') && !dto.swift?.noMemberwiseInit) {
    const params = fields.map((f) => {
      const st = sTypeOf(f, nm)
      if (f.swift?.initOpt) return `${sProp(f)}: ${st}? = nil`
      if (f.swift?.uuidDefault) return `${sProp(f)}: String = UUID().uuidString`
      return `${sProp(f)}: ${st}${f.swift?.required ? '' : ` = ${sLit(targetDef(f, 'swift'), st)}`}`
    })
    const assigns = fields.map((f) => {
      const fn = sProp(f)
      if (f.swift?.initOpt) return `        self.${fn} = ${fn} ?? (${f.swift.initOpt})`
      if (f.swift?.initFallback)
        return `        self.${fn} = ${fn}.isEmpty ? (${f.swift.initFallback}) : ${fn}`
      return `        self.${fn} = ${fn}`
    })
    lines.push(`    init(${params.join(', ')}) {\n${assigns.join('\n')}\n    }`)
  }
  if (dto.swift?.emptyInit) {
    const f0 = fields[0]
    lines.push(
      `    init() { self.init(${sProp(f0)}: ${sLit(targetDef(f0, 'swift'), sTypeOf(f0, nm))}) }`
    )
  }
  if (mode === 'custom') lines.push(renderSwiftDecode(dto, fields, nm))
  lines.push(...renderSwiftPayload(dto, fields), '}')
  return lines.join('\n')
}

function renderSwift(spec) {
  const nm = new Map(spec.types.filter((t) => t.names.swift).map((t) => [t.id, t.names.swift]))
  const structs = spec.types.filter((d) => d.names.swift).map((d) => renderSwiftStruct(d, nm))
  return `${[`${HEADER}\nimport Foundation`, ...renderSwiftEnums(spec.enums), ...structs].join('\n\n')}\n`
}

// ---- Kotlin Renderer ----

const kProp = (f) => f.kt?.name || f.wire
const ktLit = (val, kt) => scalarLit(val, kt, 'emptyList()', 'null')

function ktFromExpr(f, kt, ctx) {
  if (f.kt?.fromExpr) return f.kt.fromExpr
  const w = q(f.wire)
  const def = targetDef(f, 'kt')
  const u = unwrapType(f.kt?.type || f.type)
  if (u.kind === 'list') {
    if (u.inner === 'string') return `extStringList(json.optJSONArray(${w}))`
    const it = ctx.nm.get(u.inner) || u.inner
    return ctx.baseUrlDtos.has(u.inner)
      ? `json.extMapObjArray(${w}) { ${it}.from(it, baseUrl) }`
      : `json.extMapObjArray(${w}, ${it}::from)`
  }
  if (u.kind === 'opt') {
    const inner = mapType(u.inner, 'kt', ctx.nm)
    if (inner === 'Int') return `extOptInt(json, ${w})`
    if (inner === 'String') return `extCleanString(json, ${w}).takeIf { it.isNotEmpty() }`
    return `json.optJSONObject(${w})?.let(${ctx.nm.get(u.inner) || u.inner}::from)`
  }
  if (kt === 'String') {
    let e = `extCleanString(json, ${w})${f.kt?.lower ? '.lowercase(Locale.ROOT)' : ''}`
    for (const fb of f.kt?.fallbackKeys || []) e += `.ifBlank { extCleanString(json, ${q(fb)}) }`
    if (f.kt?.blankFallback) e += `.ifBlank { ${q(f.kt.blankFallback)} }`
    return f.kt?.resolveUrl && ctx.needsBaseUrl ? `extResolveLoopbackUrl(baseUrl, ${e})` : e
  }
  if (kt === 'Boolean') return `json.optBoolean(${w}, ${Boolean(def)})`
  if (kt === 'Int' || kt === 'Long') {
    const suf = kt === 'Long' ? 'L' : ''
    const e = `json.opt${kt}(${w}, ${def ?? 0}${suf})`
    if (f.kt?.clamp) return `${e}.coerceIn(${f.kt.clamp[0]}${suf}, ${f.kt.clamp[1]}${suf})`
    return f.kt?.min !== undefined ? `${e}.coerceAtLeast(${f.kt.min}${suf})` : e
  }
  if (kt === 'Double') {
    const dLit = ktLit(def ?? 0.0, 'Double')
    let e = `json.optDouble(${w}, ${dLit})`
    if (f.kt?.finite) e = `(${e}.takeIf { it.isFinite() } ?: ${dLit})`
    if (f.kt?.clamp)
      e += `.coerceIn(${ktLit(f.kt.clamp[0], 'Double')}, ${ktLit(f.kt.clamp[1], 'Double')})`
    return e
  }
  return `${ctx.nm.get(u.inner) || kt}.from(json.optJSONObject(${w})${ctx.baseUrlDtos.has(u.inner) ? ', baseUrl' : ''})`
}

function renderKtPatch(dto, fields, nm) {
  const patch = dto.kt?.patch
  if (!patch) return []
  const out = []
  if (dto.kt?.clamped) {
    const copies = fields.flatMap((f) => {
      const fn = kProp(f)
      const kt = mapType(f.kt?.type || f.type, 'kt', nm)
      if (f.kt?.clampTrim) return [`${fn} = ${fn}.trim()`]
      if (!f.kt?.clamp) return []
      const [lo, hi] = [ktLit(f.kt.clamp[0], kt), ktLit(f.kt.clamp[1], kt)]
      const base = f.kt.finite
        ? `(${fn}.takeIf { it.isFinite() } ?: ${ktLit(targetDef(f, 'kt'), kt)})`
        : fn
      return [`${fn} = ${base}.coerceIn(${lo}, ${hi})`]
    })
    out.push(`    fun clamped(): ${dto.names.kt} = copy(${copies.join(', ')})`)
  }
  const sec = patch.secret
  const sig = sec
    ? `fun toPatchJson(${sec.param}: String? = null, ${sec.clearParam}: Boolean = false): JSONObject`
    : 'fun toPatchJson(): JSONObject'
  const puts = fields
    .filter((f) => !f.kt?.patchSkip)
    .map((f) => {
      const ref = `${patch.useClamped ? 'c.' : ''}${kProp(f)}`
      const isList = unwrapType(f.kt?.type || f.type).kind === 'list'
      let val = isList ? `JSONArray(${ref})` : ref
      if (!isList) {
        if (f.kt?.patchLower) val = `${val}.trim().lowercase(Locale.ROOT)`
        else if (f.kt?.patchTrim) val = `${val}.trim()`
        if (f.kt?.patchBlankFallback) val = `${val}.ifBlank { ${q(f.kt.patchBlankFallback)} }`
        if (f.kt?.patchClamp) val = `${val}.coerceIn(${f.kt.patchClamp[0]}, ${f.kt.patchClamp[1]})`
      }
      return `            ${f.kt?.patchOmitBlank ? `if (${ref}.isNotBlank()) ` : ''}put(${q(f.wire)}, ${val})`
    })
  if (sec)
    puts.push(
      `            extPutSecret(${q(sec.key)}, ${q(sec.clearKey)}, ${sec.param}, ${sec.clearParam}, ${sec.hasField}${sec.trim === false ? ', trim = false' : ''})`
    )
  const head = patch.useClamped ? '        val c = clamped()\n' : ''
  out.push(
    `    ${sig} {\n${head}        return JSONObject().apply {\n${puts.join('\n')}\n        }\n    }`
  )
  return out
}

const KT_CUSTOM_FROM = {
  searchResult:
    '        fun from(json: JSONObject, baseUrl: String?): ExternalSearchResult {\n            val candidates = json.extMapObjArray("candidates", ExternalCandidate::from); val errors = json.extMapObjArray("errors", ExternalIndexerError::from)\n            val parsedPearTube = ExternalPearTubeHits.from(json.optJSONObject("peartube"), baseUrl)\n            val peartube = if (!parsedPearTube.isEmpty) parsedPearTube else extParsePearTubeHitsFallback(json.optJSONArray("peartubeHits"), baseUrl)\n            val counts = json.optJSONObject("counts")?.let(ExternalSearchCounts::from) ?: ExternalSearchCounts(peartube = peartube.totalCount, p2pMagnets = candidates.count { it.isP2pMagnet }, externalIndexers = candidates.count { !it.isP2pMagnet })\n            return ExternalSearchResult(id = extCleanString(json, "id"), imdbId = extCleanString(json, "imdbId"), type = extCleanString(json, "type").ifBlank { "movie" }, season = extOptInt(json, "season"), episode = extOptInt(json, "episode"), query = extCleanString(json, "query"), peartube = peartube, candidates = candidates, counts = counts, errors = errors, warnings = extStringList(json.optJSONArray("warnings")), homeRelayConfigured = json.optBoolean("homeRelayConfigured", false))\n        }',
  playResult:
    '        fun from(json: JSONObject, baseUrl: String?): ExternalPlayResult {\n            val entry = json.optJSONObject("entry")?.let { extParseSafeEntry(it, baseUrl) }; val rawStream = extCleanString(json, "streamUrl").ifBlank { entry?.streamUrl.orEmpty() }\n            val candidate = json.optJSONObject("candidate")?.let(ExternalCandidate::from); val rawKind = extCleanString(json, "kind").lowercase(Locale.ROOT); val rawMode = extCleanString(json, "mode").lowercase(Locale.ROOT)\n            val resolvedMode = when { rawMode.isNotBlank() -> rawMode; rawKind == "peartube" -> "peartube"; else -> "external" }\n            val rawToken = extCleanString(json, "token"); val rawStreamToken = extCleanString(json, "streamToken")\n            val canSaveVal = if (json.has("canSaveToPearTube") && !json.isNull("canSaveToPearTube")) json.optBoolean("canSaveToPearTube", false) else json.optBoolean("canSave", false)\n            val cachedVal = if (json.has("cached") && !json.isNull("cached")) json.optBoolean("cached", false) else candidate?.cached == true\n            return ExternalPlayResult(mode = resolvedMode, kind = rawKind.ifBlank { if (resolvedMode == "peartube") "peartube" else "stream" }, source = extCleanString(json, "source"), entry = entry?.copy(streamUrl = extResolveLoopbackUrl(baseUrl, entry.streamUrl)), token = rawToken.ifBlank { rawStreamToken }, streamToken = rawStreamToken.ifBlank { rawToken }, streamUrl = extResolveLoopbackUrl(baseUrl, rawStream), directUrl = extDirectHttpUrlOrBlank(extCleanString(json, "directUrl")), filename = extCleanString(json, "filename"), sizeBytes = json.optLong("sizeBytes", 0L).coerceAtLeast(0L), provider = extCleanString(json, "provider"), candidate = candidate, candidates = json.extMapObjArray("candidates", ExternalCandidate::from), errors = json.extMapObjArray("errors", ExternalIndexerError::from), canSaveToPearTube = canSaveVal, canSave = canSaveVal, cached = cachedVal, homeRelayConfigured = json.optBoolean("homeRelayConfigured", false))\n        }'
}

const KT_HELPERS =
  'private fun extProviderLabel(table: Map<String, String>, raw: String): String { val c = raw.trim(); return table[c.lowercase(Locale.ROOT)] ?: c.replaceFirstChar { it.uppercase(Locale.ROOT) } }\ninternal fun extDebridLabel(raw: String): String = extProviderLabel(EXTERNAL_DEBRID_LABELS, raw)\ninternal fun extIndexerLabel(raw: String): String = extProviderLabel(EXTERNAL_INDEXER_LABELS, raw)\nfun extResolveLoopbackUrl(baseUrl: String?, rawUrl: String): String { val c = rawUrl.trim(); if (c.isEmpty() || c.startsWith("http://", true) || c.startsWith("https://", true)) return c; val b = baseUrl?.trim()?.trimEnd(\'/\').orEmpty(); if (b.isEmpty()) return c; return if (c.startsWith("/")) "$b$c" else "$b/$c" }\ninternal fun extDirectHttpUrlOrBlank(raw: String): String = raw.trim().takeIf { it.startsWith("https://", true) || it.startsWith("http://", true) }.orEmpty()\ninternal fun JSONObject.extPutSecret(key: String, clearKey: String, secret: String?, clear: Boolean, hasExisting: Boolean, trim: Boolean = true) { when { clear -> put(clearKey, true); !secret.isNullOrBlank() -> put(key, if (trim) secret.trim() else secret); hasExisting -> put(key, EXTERNAL_KEEP_SECRET) } }\ninternal inline fun <T> JSONObject.extMapObjArray(key: String, transform: (JSONObject) -> T?): List<T> { val arr = optJSONArray(key) ?: return emptyList(); return (0 until arr.length()).mapNotNull { arr.optJSONObject(it)?.let(transform) } }\ninternal fun extCleanString(json: JSONObject?, key: String): String = if (json == null || !json.has(key) || json.isNull(key)) "" else json.optString(key).trim()\ninternal fun extOptInt(json: JSONObject?, key: String): Int? = if (json == null || !json.has(key) || json.isNull(key)) null else when (val r = json.opt(key)) { is Number -> r.toInt(); is String -> r.trim().toIntOrNull(); else -> null }\ninternal fun extStringList(arr: JSONArray?): List<String> { if (arr == null || arr.length() == 0) return emptyList(); val out = ArrayList<String>(arr.length()); for (i in 0 until arr.length()) { if (!arr.isNull(i)) { val s = arr.optString(i).trim(); if (s.isNotEmpty()) out += s } }; return out }\ninternal fun extParsePearTubeHitsFallback(arr: JSONArray?, baseUrl: String?): ExternalPearTubeHits { if (arr == null || arr.length() == 0) return ExternalPearTubeHits(); val lib = mutableListOf<Entry>(); val glob = mutableListOf<ExternalGlobalHit>(); for (i in 0 until arr.length()) { val obj = arr.optJSONObject(i) ?: continue; val k = extCleanString(obj, "sourceKind").lowercase(Locale.ROOT); if (k == "peartube-global" || (k != "peartube-library" && extCleanString(obj, "streamUrl").isEmpty() && extCleanString(obj, "magnetUrl").isNotEmpty())) glob += ExternalGlobalHit.from(obj) else extParseSafeEntry(obj, baseUrl)?.let { lib += it } }; return ExternalPearTubeHits(library = lib, global = glob) }\ninternal fun extParseSafeEntry(json: JSONObject, baseUrl: String?): Entry? { val key = extCleanString(json, "key"); val id = extCleanString(json, "id"); val title = extCleanString(json, "title"); val streamUrl = extResolveLoopbackUrl(baseUrl, extCleanString(json, "streamUrl")); if (key.isEmpty() && streamUrl.isEmpty()) return null; val ek = key.ifEmpty { id.ifEmpty { streamUrl } }; return Entry(key = ek, id = id.ifEmpty { ek }, title = title.ifEmpty { id.ifEmpty { "Video" } }, size = json.optLong("size", 0L).coerceAtLeast(0L), sha256 = extCleanString(json, "sha256"), local = json.optBoolean("local", false), cachedBytes = json.optLong("cachedBytes", 0L).coerceAtLeast(0L), pinned = json.optBoolean("pinned", false), isPrivate = json.optBoolean("private", false), epoch = json.optLong("epoch", 0L), locked = json.optBoolean("locked", false), streamUrl = streamUrl, magnetUrl = extCleanString(json, "magnetUrl"), downloadUrl = extCleanString(json, "downloadUrl").takeIf { it.isNotEmpty() }, source = extCleanString(json, "source"), sourceKind = extCleanString(json, "sourceKind"), season = extOptInt(json, "season"), episode = extOptInt(json, "episode"), seriesKey = extCleanString(json, "seriesKey"), baseTitle = extCleanString(json, "baseTitle").ifBlank { title }, year = extCleanString(json, "year").takeIf { it.isNotEmpty() }, music = MusicMeta.from(json.optJSONObject("music")), playable = if (json.has("playable") && !json.isNull("playable")) json.optBoolean("playable", false) else null, seeders = json.optInt("seeders", 0), swarmState = extCleanString(json, "swarmState").ifBlank { "idle" }, healthOpen = json.optBoolean("open", false)) }'

function renderKotlin(spec) {
  const nm = new Map(spec.types.filter((t) => t.names.kt).map((t) => [t.id, t.names.kt]))
  const baseUrlDtos = new Set(spec.types.filter((t) => t.kt?.needsBaseUrl).map((t) => t.id))
  const pairs = (arr) => arr.map((x) => `${q(x.id)} to ${q(x.label)}`).join(', ')
  const ktHead = `${HEADER}\npackage com.peartube.shared\n\nimport com.peartube.app.AcquireJob\nimport com.peartube.app.CinemaDiscoverItem\nimport com.peartube.app.Entry\nimport com.peartube.app.MusicMeta\nimport com.peartube.app.titleArtUrl\nimport org.json.JSONArray\nimport org.json.JSONObject\nimport java.util.Locale\n\nconst val EXTERNAL_KEEP_SECRET = "__KEEP__"\nval EXTERNAL_MAX_RESOLUTIONS = listOf(${spec.enums.maxResolutions.map(q).join(', ')})\nprivate val EXTERNAL_DEBRID_LABELS = mapOf(${pairs(spec.enums.debridProviders)})\nprivate val EXTERNAL_INDEXER_LABELS = mapOf(${pairs(spec.enums.indexerTypes)})\n${KT_HELPERS}`
  const blocks = [ktHead]
  for (const dto of spec.types) {
    if (!dto.names.kt) continue
    const kName = dto.names.kt
    const fields = dto.fields.filter((f) => forTarget(f, 'kt'))
    const ctx = { nm, baseUrlDtos, needsBaseUrl: Boolean(dto.kt?.needsBaseUrl) }
    const props = fields.map((f) => {
      const kt = mapType(f.kt?.type || f.type, 'kt', nm)
      return `    val ${kProp(f)}: ${kt}${f.kt?.required ? '' : ` = ${ktLit(targetDef(f, 'kt'), kt)}`},`
    })
    const members = [
      ...(dto.kt?.displayName ? [`    val displayName: String get() = ${dto.kt.displayName}`] : []),
      ...(dto.kt?.computed || []).map((c) => `    ${c}`),
      ...renderKtPatch(dto, fields, nm)
    ]
    let fromBlock = dto.kt?.customFrom ? KT_CUSTOM_FROM[dto.kt.customFrom] : null
    if (!fromBlock) {
      const jParam = dto.kt?.nullableJson ? 'json: JSONObject?' : 'json: JSONObject'
      const stmts = [
        ...(dto.kt?.nullableJson ? [`            if (json == null) return ${kName}()`] : []),
        ...(dto.kt?.fromPreamble || []).map((p) => `            ${p}`)
      ]
      const preVars = new Map()
      for (const f of fields) {
        if (!f.kt?.fromVar) continue
        stmts.push(
          `            val ${f.kt.fromVar} = ${ktFromExpr(f, mapType(f.kt?.type || f.type, 'kt', nm), ctx)}`
        )
        preVars.set(f.wire, f.kt.fromVar)
      }
      const args = fields.map(
        (f) =>
          `                ${kProp(f)} = ${preVars.get(f.wire) || ktFromExpr(f, mapType(f.kt?.type || f.type, 'kt', nm), ctx)},`
      )
      const pre = stmts.length ? `${stmts.join('\n')}\n` : ''
      fromBlock = `        fun from(${jParam}${ctx.needsBaseUrl ? ', baseUrl: String?' : ''}): ${kName} {\n${pre}            return ${kName}(\n${args.join('\n')}\n            )\n        }`
    }
    members.push(`    companion object {\n${fromBlock}\n    }`)
    blocks.push(`data class ${kName}(\n${props.join('\n')}\n) {\n${members.join('\n')}\n}`)
  }
  return `${blocks.join('\n\n')}\n`
}

function syncFile(relPath, nextContent, diffs) {
  const abs = join(ROOT, relPath)
  let cur = ''
  try {
    cur = readFileSync(abs, 'utf8')
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  if (cur === nextContent) return
  if (CHECK) diffs.push(relPath)
  else writeFileSync(abs, nextContent)
}

const spec = JSON.parse(readFileSync(join(ROOT, 'spec/external-dto.json'), 'utf8'))
validateSpec(spec)
const diffs = []
syncFile('ios/App/GeneratedExternalDtos.swift', renderSwift(spec), diffs)
syncFile(
  'android/app/src/main/kotlin/com/peartube/shared/GeneratedExternalDtos.kt',
  renderKotlin(spec),
  diffs
)
syncFile('desktop/src/external_dto_gen.rs', renderRust(spec), diffs)
if (CHECK && diffs.length > 0) {
  process.stderr.write(`External DTO drift detected:\n${diffs.map((d) => `  - ${d}`).join('\n')}\n`)
  process.exit(1)
}
process.stdout.write(CHECK ? 'external-dtos:check ok\n' : 'external-dtos:gen ok\n')
