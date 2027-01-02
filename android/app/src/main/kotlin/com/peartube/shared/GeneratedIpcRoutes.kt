// Generated from spec/ipc-routes.json.
// Do not edit by hand; run `node scripts/gen-ipc-routes.mjs`.
package com.peartube.shared

import org.json.JSONObject
import java.net.URLDecoder

private val IPC_BOOL_QUERY_KEYS = setOf("refresh", "specsOnly", "skipLocalMeta")
private val IPC_INT_QUERY_KEYS = setOf("limit", "skip", "offset", "itemLimit")

// Mode: 0 = empty, 1 = body, 2 = query
private val IPC_EXACT_ROUTES: Map<String, Pair<String, Int>> = mapOf(
    "GET /v1/settings" to ("settings.get" to 0),
    "PUT /v1/settings" to ("settings.update" to 1),
    "POST /v1/identify" to ("identify" to 1),
    "POST /v1/acquire" to ("acquire" to 1),
    "GET /v1/jobs" to ("jobs.list" to 0),
    "POST /v1/jobs/resume" to ("jobs.resume" to 0),
    "GET /v1/plugins" to ("plugins.list" to 0),
    "POST /v1/mirror" to ("mirror.run" to 1),
    "GET /v1/discover/creators" to ("discover.creators.list" to 0),
    "GET /v1/discover/creators/search" to ("discover.creators.search" to 2),
    "POST /v1/discover/creators" to ("discover.creators.add" to 1),
    "GET /v1/discover/feed" to ("discover.feed" to 2),
    "POST /v1/discover/browse" to ("discover.browse" to 1),
    "POST /v1/discover/watch" to ("discover.watch" to 1),
    "POST /v1/discover/audio" to ("discover.audio" to 1),
    "POST /v1/discover/channel" to ("discover.channel" to 1),
    "GET /v1/discover/album-art" to ("discover.albumArt" to 2),
    "POST /v1/discover/album-art" to ("discover.albumArt" to 1),
    "GET /v1/discover/music" to ("discover.music" to 2),
    "POST /v1/discover/music" to ("discover.music" to 1),
    "GET /v1/discover/music/artist" to ("discover.music.artist" to 2),
    "GET /v1/discover/music/album" to ("discover.music.album" to 2),
    "POST /v1/discover/music/radio" to ("discover.music.radio" to 1),
    "GET /v1/discover/music/track-meta" to ("discover.music.trackMeta" to 2),
    "GET /v1/discover/spelling" to ("discover.spelling" to 2),
    "GET /v1/discover/actor-headshot" to ("discover.actorHeadshot" to 2),
    "GET /v1/external/config" to ("external.config.get" to 0),
    "PUT /v1/external/config" to ("external.config.put" to 1),
    "POST /v1/external/test" to ("external.test" to 1),
    "POST /v1/external/search" to ("external.search" to 1),
    "POST /v1/external/resolve" to ("external.resolve" to 1),
    "POST /v1/external/refresh" to ("external.refresh" to 1),
    "POST /v1/external/play" to ("external.play" to 1),
    "POST /v1/external/prewarm" to ("external.prewarm" to 1),
    "POST /v1/external/save" to ("external.save" to 1),
    "GET /v1/catalog/browse" to ("catalog.browse" to 2),
    "GET /v1/catalog/shelves" to ("catalog.shelves" to 2),
    "POST /v1/catalog/shelves" to ("catalog.shelves" to 1),
    "GET /v1/meta/sources" to ("meta.sources.list" to 0),
    "POST /v1/meta/sources" to ("meta.sources.add" to 1),
    "GET /v1/meta/search" to ("meta.search" to 2),
    "GET /v1/meta/segments" to ("meta.segments" to 2),
    "POST /v1/meta/cache" to ("meta.cache" to 1),
    "GET /v1/chromecast/devices" to ("chromecast.devices" to 0),
    "POST /v1/chromecast/discover" to ("chromecast.discover" to 1),
    "GET /v1/chromecast/status" to ("chromecast.status" to 0),
    "POST /v1/chromecast/play" to ("chromecast.play" to 1),
    "POST /v1/chromecast/control" to ("chromecast.control" to 1),
    "POST /v1/chromecast/stop" to ("chromecast.stop" to 0),
    "GET /v1/identity" to ("identity.get" to 0),
    "POST /v1/identity/ensure-vault" to ("identity.ensureVault" to 0),
    "GET /v1/pair/status" to ("pair.status" to 0),
    "POST /v1/pair/start" to ("pair.start" to 1),
    "POST /v1/pair/cancel" to ("pair.cancel" to 1),
    "POST /v1/pair/accept" to ("pair.accept" to 1),
    "POST /v1/pair/approve" to ("pair.approve" to 1),
    "POST /v1/pair/deny" to ("pair.deny" to 1),
    "POST /v1/pair/join" to ("pair.join" to 1),
)

private class IpcPatternRoute(
    val verb: String, val prefix: String, val suffix: String,
    val rpc: String, val p1: String, val p2: String, val mode: Int,
)

// Mode: 0 = only, 1 = wrapBody, 2 = mergeBody, 3 = mergeQuery, 4 = twoSeg
private val IPC_PATTERN_ROUTES: Array<IpcPatternRoute> = arrayOf(
    IpcPatternRoute("GET", "/v1/jobs/", "", "jobs.get", "id", "", 0),
    IpcPatternRoute("DELETE", "/v1/jobs/", "", "jobs.delete", "id", "", 0),
    IpcPatternRoute("POST", "/v1/jobs/", "/retry", "jobs.retry", "id", "", 0),
    IpcPatternRoute("POST", "/v1/plugins/", "/run", "plugins.run", "name", "", 1),
    IpcPatternRoute("POST", "/v1/providers/", "/search", "providers.search", "name", "", 2),
    IpcPatternRoute("POST", "/v1/providers/", "/browse", "providers.browse", "name", "", 2),
    IpcPatternRoute("POST", "/v1/providers/", "/mirror", "providers.mirror", "name", "", 2),
    IpcPatternRoute("DELETE", "/v1/discover/creators/", "", "discover.creators.delete", "id", "", 0),
    IpcPatternRoute("GET", "/v1/catalog/title/", "", "catalog.title", "id", "", 3),
    IpcPatternRoute("GET", "/v1/catalog/similar/", "", "catalog.similar", "id", "", 3),
    IpcPatternRoute("DELETE", "/v1/meta/sources/", "", "meta.sources.delete", "key", "", 0),
    IpcPatternRoute("GET", "/v1/meta/card/", "", "meta.card", "id", "", 0),
    IpcPatternRoute("GET", "/v1/meta/detail/", "", "meta.detail", "id", "", 0),
    IpcPatternRoute("GET", "/v1/meta/list/", "", "meta.list", "kind", "slug", 4),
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

/** Pure route mapper from local `/v1/...` peer routes onto HRPC `controlCall` methods and JSON params. */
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
