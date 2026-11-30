package com.peartube.receiver

import com.peartube.app.LoopbackApi
import org.json.JSONObject
import java.util.Locale

data class TvExternalPrewarmResult(
    val ok: Boolean = false,
    val id: String = "",
    val mode: String = "",
    val cached: Boolean = false,
    val reason: String? = null,
) {
    companion object {
        fun from(json: JSONObject): TvExternalPrewarmResult {
            val reasonRaw = if (json.has("reason") && !json.isNull("reason")) {
                json.optString("reason").trim().takeIf { it.isNotEmpty() }
            } else {
                null
            }
            return TvExternalPrewarmResult(
                ok = json.optBoolean("ok", false),
                id = if (json.has("id") && !json.isNull("id")) json.optString("id").trim() else "",
                mode = if (json.has("mode") && !json.isNull("mode")) json.optString("mode").trim() else "",
                cached = json.optBoolean("cached", false),
                reason = reasonRaw,
            )
        }
    }
}

internal fun buildExternalPrewarmPayload(
    id: String = "",
    imdbId: String = "",
    type: String = "movie",
    title: String = "",
    year: Int? = null,
    season: Int? = null,
    episode: Int? = null,
    query: String = "",
    preferExternal: Boolean = false,
): JSONObject = JSONObject().apply {
    if (id.isNotBlank()) put("id", id.trim())
    if (imdbId.isNotBlank()) put("imdbId", imdbId.trim())
    if (type.isNotBlank()) put("type", type.trim().lowercase(Locale.ROOT))
    if (title.isNotBlank()) put("title", title.trim())
    if (year != null && year > 0) put("year", year)
    if (season != null && season >= 0) put("season", season)
    if (episode != null && episode >= 1) put("episode", episode)
    if (query.isNotBlank()) put("query", query.trim())
    if (preferExternal) put("preferExternal", true)
}

suspend fun LoopbackApi.prewarmExternalTitle(
    id: String = "",
    imdbId: String = "",
    type: String = "movie",
    title: String = "",
    year: Int? = null,
    season: Int? = null,
    episode: Int? = null,
    query: String = "",
    preferExternal: Boolean = false,
): Result<TvExternalPrewarmResult> {
    val payload = buildExternalPrewarmPayload(
        id = id,
        imdbId = imdbId,
        type = type,
        title = title,
        year = year,
        season = season,
        episode = episode,
        query = query,
        preferExternal = preferExternal,
    )
    return requestJson(
        method = "POST",
        path = "/v1/external/prewarm",
        body = payload,
        readTimeoutMs = 30_000,
    ).mapCatching { TvExternalPrewarmResult.from(it) }
}
