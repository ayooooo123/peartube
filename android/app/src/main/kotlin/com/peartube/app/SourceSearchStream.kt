package com.peartube.app

import org.json.JSONArray
import org.json.JSONObject

/**
 * Folds the frames of one `search.sources` stream (src/peer-commands.js) into the list shown: a `source` frame per
 * source as it answers, fastest first, then `done` with every row. Rows keep the summary's order (the sources in the
 * order asked, each source's rows in its own ranking), so the list grows in place and the last source leaves it equal
 * to `done`. `done` replaces the merged rows, so no row shows twice. Each source answers or fails under the engine's
 * own deadline (src/mirror.js searchSources), so a slow source holds back only its own rows.
 */
class SourceSearchStream(private val query: String, sources: List<String>) {
    private val asked = sources.distinct()
    private val parts = HashMap<String, JSONObject>()

    /** The `done` summary, once it arrived. */
    var done: SourceSearchResult? = null
        private set

    /** The sources asked that have not answered yet. */
    val pending: Set<String>
        get() = if (done != null) emptySet() else asked.filterTo(LinkedHashSet()) { it !in parts }

    /** The rows so far after [frame], or null when the frame changes nothing. */
    fun apply(frame: JSONObject): SourceSearchResult? {
        val data = frame.optJSONObject("data") ?: return null
        return when (frame.optString("event")) {
            "source" -> {
                val source = data.optString("source")
                if (source.isBlank()) return null
                parts[source] = data
                SourceSearchResult.from(merged())
            }
            "done" -> SourceSearchResult.from(data).also { done = it }
            else -> null
        }
    }

    private fun merged(): JSONObject {
        val results = JSONArray()
        val errors = JSONArray()
        for (source in asked + parts.keys.filter { it !in asked }) {
            val part = parts[source] ?: continue
            part.optJSONArray("results")?.let { rows -> for (i in 0 until rows.length()) results.put(rows.get(i)) }
            part.optJSONObject("error")?.let { errors.put(it) }
        }
        return JSONObject()
            .put("query", query)
            .put("sources", JSONArray(asked))
            .put("results", results)
            .put("errors", errors)
    }
}

/** The status line while sources search: how many are still out and which, once some answered. */
fun SourceSearchState.searchingLabel(): String {
    val left = requestedSources.filter { it.id in pending }
    if (left.isEmpty()) return "Searching sources…"
    val count = if (left.size == 1) "1 source" else "${left.size} sources"
    val names = left.joinToString(", ") { it.label }
    return if (left.size == requestedSources.size) "Searching $count: $names…" else "Still searching $count: $names…"
}
