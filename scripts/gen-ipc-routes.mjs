#!/usr/bin/env node
// Generates and verifies loopback HTTP -> HRPC control route tables across
// iOS Swift, Android Kotlin, and Desktop Rust from spec/ipc-routes.json.
// Usage:
//   node scripts/gen-ipc-routes.mjs          # write generated targets
//   node scripts/gen-ipc-routes.mjs --check  # exit 1 if any target drifted
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const CHECK = process.argv.includes('--check')

const VALID_VERBS = new Set(['GET', 'POST', 'PUT', 'DELETE'])
const EXACT_MODES = { empty: 0, body: 1, query: 2 }
const PATTERN_MODES = { only: 0, wrapBody: 1, mergeBody: 2, mergeQuery: 3, twoSeg: 4 }
const RUST_EXACT = { empty: 'ExactMode::Empty', body: 'ExactMode::Body', query: 'ExactMode::Query' }
const RUST_PAT = {
  only: 'PatternMode::Only',
  wrapBody: 'PatternMode::WrapBody',
  mergeBody: 'PatternMode::MergeBody',
  mergeQuery: 'PatternMode::MergeQuery',
  twoSeg: 'PatternMode::TwoSeg'
}
const HEADER =
  '// Generated from spec/ipc-routes.json.\n// Do not edit by hand; run `node scripts/gen-ipc-routes.mjs`.'
const q = (s) => JSON.stringify(s)

function validateSpec(spec) {
  if (!spec || typeof spec !== 'object') throw new Error('spec/ipc-routes.json must be an object')
  if (!Array.isArray(spec.queryTypes?.bool) || !Array.isArray(spec.queryTypes?.int)) {
    throw new Error('queryTypes.bool and queryTypes.int must be arrays')
  }
  if (!Array.isArray(spec.exact) || !spec.exact.length) throw new Error('exact must be non-empty')
  if (!Array.isArray(spec.patterns) || !spec.patterns.length) {
    throw new Error('patterns must be non-empty')
  }
  const seen = new Set()
  for (const row of spec.exact) {
    if (!Array.isArray(row) || row.length !== 4) throw new Error(`Invalid exact row: ${q(row)}`)
    const [verb, path, rpc, mode] = row
    if (
      !VALID_VERBS.has(verb) ||
      !String(path).startsWith('/v1/') ||
      !rpc ||
      !(mode in EXACT_MODES)
    ) {
      throw new Error(`Invalid exact route: ${q(row)}`)
    }
    const key = `${verb} ${path}`
    if (seen.has(key)) throw new Error(`Duplicate exact route: ${key}`)
    seen.add(key)
  }
  for (const p of spec.patterns) {
    if (
      !p ||
      !VALID_VERBS.has(p.verb) ||
      !String(p.prefix).startsWith('/v1/') ||
      !p.rpc ||
      !(p.mode in PATTERN_MODES)
    ) {
      throw new Error(`Invalid pattern route: ${q(p)}`)
    }
    if (p.mode === 'twoSeg' ? !Array.isArray(p.params) || p.params.length !== 2 : !p.param) {
      throw new Error(`Invalid pattern params: ${p.rpc}`)
    }
  }
}

const patArgs = (p) => (p.mode === 'twoSeg' ? [p.params[0], p.params[1]] : [p.param, ''])

function renderSwift(spec) {
  const exact = spec.exact
    .map(([v, p, r, m]) => `    ${q(`${v} ${p}`)}: (${q(r)}, ${EXACT_MODES[m]}),`)
    .join('\n')
  const pats = spec.patterns
    .map((p) => {
      const [p1, p2] = patArgs(p)
      return `    (${q(p.verb)}, ${q(p.prefix)}, ${q(p.suffix || '')}, ${q(p.rpc)}, ${q(p1)}, ${q(p2)}, ${PATTERN_MODES[p.mode]}),`
    })
    .join('\n')

  return `${HEADER}
import Foundation

private let ipcBoolQueryKeys: Set<String> = [${spec.queryTypes.bool.map(q).join(', ')}]
private let ipcIntQueryKeys: Set<String> = [${spec.queryTypes.int.map(q).join(', ')}]

// Mode: 0 = empty, 1 = body, 2 = query
private let ipcExactRoutes: [String: (String, Int)] = [
${exact}
]

// Mode: 0 = only, 1 = wrapBody, 2 = mergeBody, 3 = mergeQuery, 4 = twoSeg
private let ipcPatternRoutes: [(verb: String, prefix: String, suffix: String, rpc: String, p1: String, p2: String, mode: Int)] = [
${pats}
]

func normalizeLoopbackPath(_ path: String, percentEncodedTail: String? = nil) -> String {
    var out = path.hasPrefix("/") ? path : "/\\(path)"
    if let tail = percentEncodedTail, !tail.isEmpty {
        if !out.hasSuffix("/") { out += "/" }
        out += tail
    }
    return out
}

private func ipcQueryItemsToParams(_ queryItems: [URLQueryItem]) -> [String: Any] {
    var out: [String: Any] = [:]
    for item in queryItems {
        let val = item.value ?? ""
        if ipcBoolQueryKeys.contains(item.name) {
            out[item.name] = (val == "1" || val.lowercased() == "true")
        } else if ipcIntQueryKeys.contains(item.name), let n = Int(val) {
            out[item.name] = n
        } else {
            out[item.name] = val
        }
    }
    return out
}

func mapLoopbackRouteToHRPC(
    method: String,
    path: String,
    queryItems: [URLQueryItem] = [],
    percentEncodedTail: String? = nil,
    body: [String: Any]? = nil
) -> (method: String, params: [String: Any])? {
    let verb = method.uppercased()
    let fullPath = normalizeLoopbackPath(path, percentEncodedTail: percentEncodedTail)
    let payload = body ?? [:]

    if let hit = ipcExactRoutes["\\(verb) \\(fullPath)"] {
        switch hit.1 {
        case 0: return (hit.0, [:])
        case 1: return (hit.0, payload)
        default: return (hit.0, ipcQueryItemsToParams(queryItems))
        }
    }

    for r in ipcPatternRoutes {
        guard verb == r.verb, fullPath.hasPrefix(r.prefix) else { continue }
        if r.mode == 4 {
            let rest = String(fullPath.dropFirst(r.prefix.count))
            guard let slash = rest.firstIndex(of: "/") else { continue }
            let a = String(rest[..<slash]), b = String(rest[rest.index(after: slash)...])
            if !a.isEmpty, !b.isEmpty {
                return (r.rpc, [r.p1: a.removingPercentEncoding ?? a, r.p2: b.removingPercentEncoding ?? b])
            }
            continue
        }
        guard r.suffix.isEmpty || fullPath.hasSuffix(r.suffix),
              fullPath.count > r.prefix.count + r.suffix.count else { continue }
        let raw = String(fullPath.dropFirst(r.prefix.count).dropLast(r.suffix.count))
        if raw.isEmpty || (!r.suffix.isEmpty && raw.contains("/")) { continue }
        let val = raw.removingPercentEncoding ?? raw
        switch r.mode {
        case 0: return (r.rpc, [r.p1: val])
        case 1: return (r.rpc, [r.p1: val, "params": payload])
        case 2:
            var merged = payload; merged[r.p1] = val
            return (r.rpc, merged)
        default:
            var params = ipcQueryItemsToParams(queryItems); params[r.p1] = val
            return (r.rpc, params)
        }
    }
    return nil
}
`
}

function renderKotlin(spec) {
  const exact = spec.exact
    .map(([v, p, r, m]) => `    ${q(`${v} ${p}`)} to (${q(r)} to ${EXACT_MODES[m]}),`)
    .join('\n')
  const pats = spec.patterns
    .map((p) => {
      const [p1, p2] = patArgs(p)
      return `    IpcPatternRoute(${q(p.verb)}, ${q(p.prefix)}, ${q(p.suffix || '')}, ${q(p.rpc)}, ${q(p1)}, ${q(p2)}, ${PATTERN_MODES[p.mode]}),`
    })
    .join('\n')

  return `${HEADER}
package com.peartube.shared

import org.json.JSONObject
import java.net.URLDecoder

private val IPC_BOOL_QUERY_KEYS = setOf(${spec.queryTypes.bool.map(q).join(', ')})
private val IPC_INT_QUERY_KEYS = setOf(${spec.queryTypes.int.map(q).join(', ')})

// Mode: 0 = empty, 1 = body, 2 = query
private val IPC_EXACT_ROUTES: Map<String, Pair<String, Int>> = mapOf(
${exact}
)

private class IpcPatternRoute(
    val verb: String, val prefix: String, val suffix: String,
    val rpc: String, val p1: String, val p2: String, val mode: Int,
)

// Mode: 0 = only, 1 = wrapBody, 2 = mergeBody, 3 = mergeQuery, 4 = twoSeg
private val IPC_PATTERN_ROUTES: Array<IpcPatternRoute> = arrayOf(
${pats}
)

internal fun decodeUrlPart(raw: String): String =
    runCatching { URLDecoder.decode(raw, "UTF-8") }.getOrDefault(raw)

private fun parseIpcQueryParams(rawQuery: String): JSONObject {
    val out = JSONObject()
    if (rawQuery.isBlank()) return out
    for (pair in rawQuery.split('&')) {
        if (pair.isEmpty()) continue
        val eq = pair.indexOf('=')
        val k = decodeUrlPart(if (eq >= 0) pair.substring(0, eq) else pair)
        val v = decodeUrlPart(if (eq >= 0) pair.substring(eq + 1) else "")
        when {
            k in IPC_BOOL_QUERY_KEYS -> out.put(k, v == "1" || v.equals("true", ignoreCase = true))
            k in IPC_INT_QUERY_KEYS && v.toLongOrNull() != null -> out.put(k, v.toLong())
            else -> out.put(k, v)
        }
    }
    return out
}

/** Pure route mapper from local \`/v1/...\` peer routes onto HRPC \`controlCall\` methods and JSON params. */
fun mapLoopbackRouteToHrpc(
    method: String,
    rawPath: String,
    body: JSONObject? = null,
): Pair<String, JSONObject>? {
    val verb = method.uppercase()
    val qIdx = rawPath.indexOf('?')
    val path = (if (qIdx >= 0) rawPath.substring(0, qIdx) else rawPath).let { if (it.startsWith("/")) it else "/$it" }
    val queryStr = if (qIdx >= 0) rawPath.substring(qIdx + 1) else ""
    val payload = body ?: JSONObject()

    IPC_EXACT_ROUTES["$verb $path"]?.let { (rpc, mode) ->
        return when (mode) {
            0 -> rpc to JSONObject()
            1 -> rpc to payload
            else -> rpc to parseIpcQueryParams(queryStr)
        }
    }

    for (r in IPC_PATTERN_ROUTES) {
        if (verb != r.verb || !path.startsWith(r.prefix)) continue
        if (r.mode == 4) {
            val rest = path.substring(r.prefix.length)
            val slash = rest.indexOf('/')
            if (slash > 0) {
                val a = decodeUrlPart(rest.substring(0, slash))
                val b = decodeUrlPart(rest.substring(slash + 1))
                if (a.isNotEmpty() && b.isNotEmpty()) return r.rpc to JSONObject().put(r.p1, a).put(r.p2, b)
            }
            continue
        }
        if (r.suffix.isNotEmpty() && !path.endsWith(r.suffix)) continue
        if (path.length <= r.prefix.length + r.suffix.length) continue
        val raw = path.substring(r.prefix.length, path.length - r.suffix.length)
        if (raw.isEmpty() || (r.suffix.isNotEmpty() && raw.contains('/'))) continue
        val value = decodeUrlPart(raw)
        return when (r.mode) {
            0 -> r.rpc to JSONObject().put(r.p1, value)
            1 -> r.rpc to JSONObject().put(r.p1, value).put("params", payload)
            2 -> r.rpc to JSONObject(payload.toString()).put(r.p1, value)
            else -> r.rpc to parseIpcQueryParams(queryStr).put(r.p1, value)
        }
    }
    return null
}
`
}

function renderRust(spec) {
  const exact = spec.exact
    .map(([v, p, r, m]) => `    (${q(v)}, ${q(p)}, ${q(r)}, ${RUST_EXACT[m]}),`)
    .join('\n')
  const pats = spec.patterns
    .map((p) => {
      const [p1, p2] = patArgs(p)
      return `    (${q(p.verb)}, ${q(p.prefix)}, ${q(p.suffix || '')}, ${q(p.rpc)}, ${q(p1)}, ${q(p2)}, ${RUST_PAT[p.mode]}),`
    })
    .join('\n')

  return `${HEADER}
#![forbid(unsafe_code)]

use crate::api::percent_decode;
use serde_json::{Map, Value, json};

#[derive(Clone, Copy)]
enum ExactMode { Empty, Body, Query }

#[derive(Clone, Copy)]
enum PatternMode { Only, WrapBody, MergeBody, MergeQuery, TwoSeg }

const EXACT_ROUTES: &[(&str, &str, &str, ExactMode)] = &[
${exact}
];

const PATTERN_ROUTES: &[(&str, &str, &str, &str, &str, &str, PatternMode)] = &[
${pats}
];

pub fn parse_query_params(raw_query: &str) -> Map<String, Value> {
    let mut map = Map::new();
    for pair in raw_query.split('&').filter(|p| !p.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let (key, val) = (percent_decode(k), percent_decode(v));
        if matches!(key.as_str(), ${spec.queryTypes.bool.map(q).join(' | ')}) {
            map.insert(key, Value::Bool(val == "1" || val.eq_ignore_ascii_case("true")));
        } else if matches!(key.as_str(), ${spec.queryTypes.int.map(q).join(' | ')}) && let Ok(n) = val.parse::<u64>() {
            map.insert(key, Value::Number(n.into()));
        } else {
            map.insert(key, Value::String(val));
        }
    }
    map
}

pub fn map_route_to_hrpc(method: &str, raw_path: &str, body: Option<&Value>) -> Option<(&'static str, Value)> {
    let verb = method.to_ascii_uppercase();
    let (raw_base, query_str) = raw_path.split_once('?').unwrap_or((raw_path, ""));
    let owned_path;
    let path = if raw_base.starts_with('/') { raw_base } else { owned_path = format!("/{raw_base}"); owned_path.as_str() };
    let payload = body.cloned().unwrap_or_else(|| json!({}));

    for &(m, p, rpc, mode) in EXACT_ROUTES {
        if verb == m && path == p {
            return Some((rpc, match mode {
                ExactMode::Empty => json!({}),
                ExactMode::Body => payload,
                ExactMode::Query => Value::Object(parse_query_params(query_str)),
            }));
        }
    }

    for &(m, prefix, suffix, rpc, p1, p2, mode) in PATTERN_ROUTES {
        if verb != m { continue; }
        let Some(rest) = path.strip_prefix(prefix) else { continue; };
        if matches!(mode, PatternMode::TwoSeg) {
            if let Some((a, b)) = rest.split_once('/') && !a.is_empty() && !b.is_empty() {
                return Some((rpc, json!({ p1: percent_decode(a), p2: percent_decode(b) })));
            }
            continue;
        }
        let raw = if suffix.is_empty() {
            rest
        } else if let Some(trimmed) = rest.strip_suffix(suffix) && !trimmed.contains('/') {
            trimmed
        } else {
            continue;
        };
        if raw.is_empty() { continue; }
        let val = percent_decode(raw);
        return Some((rpc, match mode {
            PatternMode::Only => json!({ p1: val }),
            PatternMode::WrapBody => json!({ p1: val, "params": payload }),
            PatternMode::MergeBody => {
                let mut map = match payload { Value::Object(m) => m, _ => Map::new() };
                map.insert(p1.into(), Value::String(val));
                Value::Object(map)
            }
            PatternMode::MergeQuery => {
                let mut map = parse_query_params(query_str);
                map.insert(p1.into(), Value::String(val));
                Value::Object(map)
            }
            PatternMode::TwoSeg => unreachable!(),
        }));
    }
    None
}
`
}

function syncFile(relPath, nextContent, diffs) {
  const abs = join(ROOT, relPath)
  let current = ''
  try {
    current = readFileSync(abs, 'utf8')
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  if (current === nextContent) return
  if (CHECK) {
    diffs.push(relPath)
    return
  }
  writeFileSync(abs, nextContent)
}

const spec = JSON.parse(readFileSync(join(ROOT, 'spec/ipc-routes.json'), 'utf8'))
validateSpec(spec)

const diffs = []
syncFile('ios/App/GeneratedIpcRoutes.swift', renderSwift(spec), diffs)
syncFile(
  'android/app/src/main/kotlin/com/peartube/shared/GeneratedIpcRoutes.kt',
  renderKotlin(spec),
  diffs
)
syncFile('desktop/src/ipc_routes_gen.rs', renderRust(spec), diffs)

if (CHECK && diffs.length > 0) {
  process.stderr.write(
    `IPC route drift detected:\n${diffs.map((d) => `  - ${d}`).join('\n')}\nRun \`node scripts/gen-ipc-routes.mjs\` to sync.\n`
  )
  process.exit(1)
}
process.stdout.write(CHECK ? 'ipc-routes:check ok\n' : 'ipc-routes:gen ok\n')
