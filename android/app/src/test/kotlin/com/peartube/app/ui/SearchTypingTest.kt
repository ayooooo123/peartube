package com.peartube.app.ui

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import com.peartube.app.AppModel
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.LibraryCatalog
import com.peartube.app.SearchRanking
import com.peartube.app.SearchScope
import com.peartube.app.ShadowNoEngineBridge
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.annotation.RealObject
import org.robolectric.shadow.api.Shadow
import org.robolectric.util.ReflectionHelpers.ClassParameter
import java.util.concurrent.ConcurrentHashMap

/** Counts how often each text is cleaned for matching, on any thread and on the main thread. */
@Implements(value = SearchRanking::class, isInAndroidSdk = false)
class ShadowCountingSearchRanking {
    @RealObject private lateinit var real: SearchRanking

    @Implementation
    fun normalize(raw: String): String {
        all.merge(raw, 1, Int::plus)
        if (Thread.currentThread() === mainThread) onMain.merge(raw, 1, Int::plus)
        return Shadow.directlyOn(real, SearchRanking::class.java, "normalize", ClassParameter.from(String::class.java, raw))
    }

    companion object {
        lateinit var mainThread: Thread
        val all = ConcurrentHashMap<String, Int>()
        val onMain = ConcurrentHashMap<String, Int>()
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h844dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class, ShadowCountingSearchRanking::class],
    instrumentedPackages = ["com.peartube.shared", "com.peartube.app.SearchRanking"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class SearchTypingTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true)
    private val activity = controller.get()
    private val model = AppModel(activity.application)
    private var catalog by mutableStateOf(LibraryCatalog.Empty)

    private fun film(i: Int, title: String) = Entry("k$i", "imdb:tt${1000 + i}", title, 500, "h$i", true, streamUrl = "",
        sourceKind = "channel", baseTitle = title)

    private val films = List(80) { film(it, "Quiet Harbour ${it + 100}") } + film(90, "Moonrise Kingdom")

    @Before fun start() {
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("offline") }
        ShadowCountingSearchRanking.mainThread = Thread.currentThread()
        ShadowCountingSearchRanking.all.clear()
        ShadowCountingSearchRanking.onMain.clear()
        model.searchScope.value = SearchScope.Library
        catalog = LibraryCatalog.build(films)
        activity.setContent { SearchScreen(model, catalog, {}, {}) }
        rule.waitForIdle()
    }

    private fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!

    @After fun dispose() {
        controller.pause().stop().destroy()
        model.onCleared()
        (model.field("scope") as CoroutineScope).cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
        ExternalDiscoveryApi.clearnetRequestHook = null
    }

    private fun shown(title: String) = rule.onAllNodes(hasText(title) and !hasSetTextAction()).fetchSemanticsNodes().isNotEmpty()

    private fun type(text: String) {
        model.query.value = text
        rule.waitForIdle()
    }

    private fun prepared(counts: Map<String, Int>) = films.take(80).sumOf { counts[it.title] ?: 0 }

    @Test fun typingPreparesEachTitleOnceAndNeverOnTheMainThread() {
        for (text in listOf("mo", "moo", "moon", "moonr", "moon", "moo", "moonrise")) type(text)
        rule.waitUntil(10_000) { shown("Moonrise Kingdom") }
        assertEquals("80 titles, 7 steps of typing and deleting", 80, prepared(ShadowCountingSearchRanking.all))
        assertEquals("on the main thread", 0, prepared(ShadowCountingSearchRanking.onMain))
    }

    @Test fun anUpdateWhileTypingPreparesOnlyTheChangedTitle() {
        type("moon")
        rule.waitUntil(10_000) { shown("Moonrise Kingdom") }
        ShadowCountingSearchRanking.all.clear()
        catalog = LibraryCatalog.build(films.map { if (it.key == "k90") it.copy(title = "Sunset Avenue", baseTitle = "Sunset Avenue") else it }, catalog)
        type("sunset")
        rule.waitUntil(10_000) { shown("Sunset Avenue") }
        type("moonrise")
        rule.waitUntil(10_000) { !shown("Moonrise Kingdom") && !shown("Sunset Avenue") }
        assertEquals("unchanged titles", 0, prepared(ShadowCountingSearchRanking.all))
    }

    /** A lock or an account switch empties or replaces the library: no row of the old one may stay. */
    @Test fun rowsOfTheOldLibraryLeaveWithIt() {
        type("moon")
        rule.waitUntil(10_000) { shown("Moonrise Kingdom") }
        catalog = LibraryCatalog.build(emptyList(), catalog)
        rule.waitForIdle()
        assertEquals(false, shown("Moonrise Kingdom"))
        catalog = LibraryCatalog.build(List(80) { film(it, "Moon Base ${it + 100}") }, catalog)
        rule.waitUntil(10_000) { shown("Moon Base 100") }
        assertEquals(false, shown("Moonrise Kingdom"))
    }
}
