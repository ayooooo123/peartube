package com.peartube.receiver

import com.peartube.app.Entry
import com.peartube.app.LibraryCatalog
import com.peartube.app.Settings
import com.peartube.app.Status
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext

/**
 * What the library screen knows about its list. `loaded`: a list has arrived since start. `refreshing`: a search
 * runs now. `failed`: the last search that ended failed; the list shown, if any, is from before it. `unlinked`: a
 * link flow changed the account of the node and ended without its list; no list shows until a link settles the
 * account or a status shows the node on the saved account again.
 */
data class TvLibraryLoad(
    val loaded: Boolean = false,
    val refreshing: Boolean = false,
    val failed: Boolean = false,
    val unlinked: Boolean = false,
)

/** What the library screen shows where its tiles go. */
enum class TvLibraryView { Loading, Failed, Empty, Tiles, Unlinked }

/**
 * Tiles stay on screen while a refresh runs or after it fails. With no tiles: "failed" after a failure, also while
 * its retry runs (the screen keeps its Retry, and the focus on it); else "loading" until the first list arrives;
 * else "empty". A refresh of a list that is empty does not show "loading" again.
 */
fun TvLibraryLoad.view(hasTiles: Boolean): TvLibraryView = when {
    unlinked -> TvLibraryView.Unlinked
    hasTiles -> TvLibraryView.Tiles
    failed -> TvLibraryView.Failed
    !loaded -> TvLibraryView.Loading
    else -> TvLibraryView.Empty
}

/**
 * Loads the library list with `search` and gives each list to `publish`, with its catalog. Only the newest search
 * may publish or change the state: a search that a newer one replaced, or whose coroutine was cancelled, ends with
 * no effect, even when its answer or its error comes later.
 *
 * After `publish`, `shown` gets the number of the list: a list with a number above mark() comes from a search that
 * started after that mark() call. `shown` gets each list, also a list equal to the one on screen. The empty list of
 * an account change is not a search result and does not go to `shown`.
 */
class TvLibraryLoader(
    private val search: suspend () -> List<Entry>,
    private val publish: (List<Entry>, LibraryCatalog) -> Unit,
    private val buildDispatcher: CoroutineDispatcher = Dispatchers.Default,
    private val shown: (Long) -> Unit = {},
) {
    private val _state = MutableStateFlow(TvLibraryLoad())
    val state: StateFlow<TvLibraryLoad> = _state.asStateFlow()

    // The number of the newest search. The main thread alone changes these numbers.
    private var generation = 0L

    // The number of the list on screen: the number of its search, or for apply() the number at its mark().
    private var published = 0L

    // True from the start of an account change until a link settles it (apply) or a status confirms the node on the
    // account of this TV (recoverWith). No search publishes then: its list can be of an account that is not verified.
    @Volatile private var switching = false

    // True while the link flow of the account change runs. Only a status that started after the flow ended without
    // its list may confirm the saved account.
    private var settling = false

    // Changes at each account change; a status that started before the newest change confirms nothing.
    @Volatile private var epoch = 0L

    // The newest list that a search gave while switching; apply() shows it if it is newer than the link list.
    private var withheld: Withheld? = null

    private class Withheld(val number: Long, val list: List<Entry>, val built: LibraryCatalog)

    suspend fun refresh() {
        // A search that starts cancelled must not take the number of a newer search that still runs.
        currentCoroutineContext().ensureActive()
        val mine = ++generation
        _state.value = _state.value.copy(refreshing = true)
        try {
            val list = search()
            currentCoroutineContext().ensureActive()
            val built = withContext(buildDispatcher) { LibraryCatalog.build(list) }
            if (mine != generation) return
            if (switching) {
                withheld = Withheld(mine, list, built)
                _state.value = _state.value.copy(refreshing = false)
            } else {
                show(mine, list, built, refreshing = false)
            }
        } catch (e: Exception) {
            // A search that ends after its cancel ends as a cancel, also when the engine throws its own error.
            val cancelled = e is CancellationException || !currentCoroutineContext().isActive
            if (mine == generation) {
                // While switching, a failure is of an account that is not verified: the screen stays on Loading.
                val failed = _state.value.failed || (!cancelled && !switching)
                _state.value = _state.value.copy(refreshing = false, failed = failed)
            }
            if (e is CancellationException) throw e
            currentCoroutineContext().ensureActive()
        }
    }

    /**
     * The node starts to change to another account. The list of the previous account goes off screen and the state
     * is Loading again. No search publishes until a link settles the change (apply) or confirm().
     */
    fun switchAccount() {
        switching = true
        settling = true
        ++epoch
        withheld = null
        publish(emptyList(), LibraryCatalog.Empty)
        _state.value = TvLibraryLoad()
    }

    /**
     * The link flow of the account change ended. If it did not apply its list, the state is unlinked: a new link
     * can settle the account (apply), or recoverWith() can end the change.
     */
    fun settlementEnded() {
        if (!switching || !settling) return
        settling = false
        _state.value = _state.value.copy(unlinked = true)
    }

    /**
     * Gets a node status with `status`. If the link flow of an account change ended without its list before this
     * status started, and `serves` shows the node on the account of this TV, the account change ends: lists from
     * before are dropped, and a search that starts from now on publishes.
     */
    suspend fun <S : Any> recoverWith(status: suspend () -> S?, serves: (S) -> Boolean): S? {
        val ticket = if (switching && !settling) epoch else null
        val st = status()
        // `status` can catch a cancel; a cancelled call ends here.
        currentCoroutineContext().ensureActive()
        if (st != null && ticket == epoch && switching && serves(st)) {
            switching = false
            withheld = null
            ++generation
            _state.value = _state.value.copy(refreshing = false, unlinked = false)
        }
        return st
    }

    /**
     * The search start number: each search that starts from now on takes a number above it, so its list goes to
     * `shown` with a number above it. Also the number to give apply() for a list whose fetch starts now.
     */
    fun mark(): Long = generation

    /**
     * A mark of the settled account; null while an account change runs or ended without its link. Another answer of
     * the engine belongs to the account on screen only if this mark is the same, not null, before the call and after.
     */
    fun settledAccount(): Long? = if (switching) null else epoch

    /**
     * The list of a verified and saved link, whose fetch started at mark() `since`, after the node opened the
     * account. A search that started after `since` is newer and of the same account: its list (also one withheld
     * while switching) stays or goes on screen, or replaces this one when it arrives. A search that started before
     * `since` can hold the list of the old account: its answer is dropped, and this list replaces the list on screen.
     */
    suspend fun apply(list: List<Entry>, since: Long) {
        currentCoroutineContext().ensureActive()
        val built = withContext(buildDispatcher) { LibraryCatalog.build(list) }
        val newer = withheld?.takeIf { it.number > since }
        if (!switching && published > since) return
        // The link is verified and saved: the account change ends here.
        switching = false
        settling = false
        withheld = null
        val newerRuns = generation > (newer?.number ?: since) && _state.value.refreshing
        if (generation <= since) ++generation
        if (newer != null) {
            show(newer.number, newer.list, newer.built, refreshing = newerRuns)
        } else {
            show(since, list, built, refreshing = newerRuns)
        }
    }

    private fun show(number: Long, list: List<Entry>, built: LibraryCatalog, refreshing: Boolean) {
        published = number
        publish(list, built)
        shown(number)
        _state.value = TvLibraryLoad(loaded = true, refreshing = refreshing)
    }
}

/**
 * Connects `library` to the link flow of TvLinkingAndSyncWiring. TvModel gives the wiring the engine of engine(),
 * and its linking callbacks call the other functions.
 */
internal class TvLibraryLinking(private val library: TvLibraryLoader) {
    // The library mark() when the link flow last started its fetch of the library list.
    private var since = 0L

    /**
     * The link flow fetches the library list with search() before it saves the link; a refresh that starts after
     * that fetch is newer, and onApplied() must not replace its list.
     */
    fun engine(base: TvLinkingEngine): TvLinkingEngine = object : TvLinkingEngine by base {
        override suspend fun search(id: String?): List<Entry> {
            since = library.mark()
            return base.search(id)
        }
    }

    /** The node starts to open the account of a link that is not verified yet. */
    fun onReopening() = library.switchAccount()

    /** The link flow that reopened the node ended: applied, failed, stopped, or cancelled. */
    fun onReopenEnded() = library.settlementEnded()

    /** The link is verified and saved, with the library list that it fetched. */
    suspend fun onApplied(entries: List<Entry>) = library.apply(entries, since)
}

/**
 * True when the node status `st` is of the account that this TV has saved: the guest node for a guest TV, else the
 * channel of `settings`.
 */
fun servesSavedAccount(st: Status, settings: Settings, guestMode: Boolean): Boolean =
    if (guestMode) {
        st.guest
    } else {
        !st.guest && settings.tracker.isNotBlank() && st.channel.equals(settings.tracker.trim(), ignoreCase = true)
    }
