package com.peartube.app

import java.util.Locale

/**
 * One channel the user follows: a native PearTube channel (a source the node subscribes to), an external creator
 * (a followed creator on another platform), or both at once for a PearTube channel followed both ways.
 */
data class FollowedChannel(
    val name: String,
    val source: String,
    val handle: String = "",
    val avatar: String = "",
    /** The native channel key, lowercase; "" for an external creator. */
    val nativeKey: String = "",
    /** The followed-creator record; null for a channel followed only natively. */
    val creator: DiscoverCreator? = null,
)

/** The one list of followed channels. Every place that shows follows (Creators, Music's Porch) reads [of]. */
object FollowedChannels {
    /**
     * Every followed channel once. Native follows come first in follow order: the saved sources plus the node's
     * subscriptions, minus the user's own channels. External creators follow, except a PearTube creator whose
     * channel key is already a native follow: that is the same channel and keeps the native row, with the creator
     * attached.
     */
    fun of(settings: Settings, status: Status?, creators: List<DiscoverCreator>): List<FollowedChannel> {
        val own = ownKeys(settings, status)
        val aliasByKey = LinkedHashMap<String, String>()
        fun addNative(key: String, alias: String) {
            val k = key.trim().lowercase(Locale.ROOT)
            if (k.isEmpty() || k in own) return
            val prior = aliasByKey[k]
            if (prior == null || (prior.isBlank() && alias.isNotBlank())) aliasByKey[k] = alias.trim()
        }
        settings.sources.forEach { addNative(it.key, it.alias) }
        status?.sources.orEmpty().filter { !it.primary }.forEach { addNative(it.key, it.alias) }

        val creatorByNativeKey = HashMap<String, DiscoverCreator>()
        val external = ArrayList<FollowedChannel>()
        val seenExternal = HashSet<String>()
        for (c in creators) {
            val key = nativeKeyOf(c)
            if (key.isNotEmpty() && key in aliasByKey) {
                creatorByNativeKey.putIfAbsent(key, c)
                continue
            }
            val source = c.source.trim().lowercase(Locale.ROOT)
            val dedup = "$source:" + c.id.trim().ifBlank { c.url.trim() }.ifBlank { c.displayName.trim() }.lowercase(Locale.ROOT)
            if (!seenExternal.add(dedup)) continue
            external += FollowedChannel(
                name = c.displayName,
                source = source,
                handle = c.handle,
                avatar = c.avatar,
                nativeKey = key,
                creator = c,
            )
        }
        val native = aliasByKey.map { (key, alias) ->
            val creator = creatorByNativeKey[key]
            FollowedChannel(
                name = alias.ifBlank { creator?.displayName.orEmpty() }.ifBlank { "Channel ${key.take(6)}" },
                source = CreatorsShelfLogic.PEARTUBE_SOURCE,
                handle = creator?.handle.orEmpty(),
                avatar = creator?.avatar.orEmpty(),
                nativeKey = key,
                creator = creator,
            )
        }
        return native + external
    }

    /**
     * The user's own channel keys (the saved tracker, and the node's channel, tracker and primary sources); never
     * follows, also before the node reports its status.
     */
    fun ownKeys(settings: Settings, status: Status?): Set<String> {
        val own = HashSet<String>()
        settings.tracker.trim().lowercase(Locale.ROOT).takeIf { it.isNotEmpty() }?.let { own.add(it) }
        status?.channel?.trim()?.lowercase(Locale.ROOT)?.takeIf { it.isNotEmpty() }?.let { own.add(it) }
        status?.tracker?.trim()?.lowercase(Locale.ROOT)?.takeIf { it.isNotEmpty() }?.let { own.add(it) }
        status?.sources.orEmpty()
            .filter { it.primary && it.key.isNotBlank() }
            .forEach { own.add(it.key.trim().lowercase(Locale.ROOT)) }
        return own
    }

    /** The native channel key of a followed PearTube creator; "" for any other platform. */
    private fun nativeKeyOf(c: DiscoverCreator): String {
        if (!c.source.trim().equals(CreatorsShelfLogic.PEARTUBE_SOURCE, ignoreCase = true)) return ""
        val fromUrl = c.url.trim().takeIf { it.startsWith(PEARTUBE_CHANNEL_URL, ignoreCase = true) }
            ?.substring(PEARTUBE_CHANNEL_URL.length)?.substringBefore('/')?.substringBefore('?')
        return (c.channelId.ifBlank { fromUrl.orEmpty() }.ifBlank { c.id.removePrefix("peartube:") })
            .trim().lowercase(Locale.ROOT)
    }

    private const val PEARTUBE_CHANNEL_URL = "peartube://channel/"
}

/** Where the followed-creator list stands; native follows are known locally whatever this says. */
enum class FollowsLoad { Loaded, Loading, Offline, Error }

/** [FollowsLoad] from the model's flags: a finished load wins; then a failure; then a load under way or pending. */
fun followsLoad(loaded: Boolean, loading: Boolean, error: String?, connected: Boolean): FollowsLoad = when {
    loaded -> FollowsLoad.Loaded
    error != null -> FollowsLoad.Error
    loading || connected -> FollowsLoad.Loading
    else -> FollowsLoad.Offline
}
