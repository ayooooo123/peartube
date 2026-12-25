package com.peartube.app

import com.peartube.shared.mapLoopbackRouteToHrpc
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Every `requestJson` route needs an engine command: with the engine in process, a route without one
 * cannot be answered. The scan reads the sources, so a new call is covered without a change here.
 */
class IpcRouteCoverageTest {
    private class Call(val where: String, val method: String?, val path: String?)

    private fun mainSources(): File =
        listOf(File("src/main/kotlin"), File("app/src/main/kotlin"), File("android/app/src/main/kotlin"))
            .firstOrNull { it.resolve("com/peartube/app/LoopbackApi.kt").isFile }
            ?: error("Could not locate the app sources from ${File(".").absolutePath}")

    @Test
    fun everyRequestJsonRouteHasAnEngineCommand() {
        val root = mainSources()
        val calls = root.walkTopDown().filter { it.isFile && it.extension == "kt" }
            .flatMap { callsIn(it.relativeTo(root).path, it.readText()) }
            .toList()

        val unresolved = calls.filter { it.method == null || it.path == null }.map { it.where }
        assertEquals("Write method and path as string literals in these requestJson calls", emptyList<String>(), unresolved)

        val routes = calls.map { it.method!! to it.path!! }.toSet()
        assertTrue("Expected at least 50 routes, found ${routes.size}", routes.size >= 50)

        val unmapped = routes.filter { (method, path) -> mapLoopbackRouteToHrpc(method, path) == null }
            .map { (method, path) -> "$method $path" }
            .toSet()
        // requestJson streams this one route itself, over controlStream.
        assertEquals("Routes without an engine command", setOf("POST /v1/search/sources"), unmapped)
    }

    @Test
    fun scanResolvesLiteralsAndReportsRuntimeRoutes() {
        val src = """
            |/** Calls `requestJson` later. */
            |internal suspend fun requestJson(method: String, path: String) = Unit
            |fun a() = requestJson(method = "GET", path = "/v1/a/${'$'}{parts.joinToString("&") { "(" }}/b?q=${'$'}q")
            |fun b() = requestJson("POST", "/v1/b", readTimeoutMs = if (x) 1 else 2)
            |fun c() = requestJson(method = "GET", path = route)
            |fun d() = requestJson(method = verb, path = "/v1/d")
            |fun e() = requestJson(method = "GET", path = "/v1/" + route)
        """.trimMargin()
        val calls = callsIn("Sample.kt", src)
        assertEquals(listOf("GET", "POST", "GET", null, "GET"), calls.map { it.method })
        assertEquals(listOf("/v1/a/sample/b?q=sample", "/v1/b", null, "/v1/d", null), calls.map { it.path })
        assertEquals("Sample.kt:5", calls[2].where)
    }

    private fun callsIn(file: String, src: String): List<Call> =
        Regex("\\brequestJson\\b").findAll(src).mapNotNull { match ->
            val before = src.substring(src.lastIndexOf('\n', match.range.first) + 1, match.range.first)
            val comment = before.trimStart().let { it.startsWith("//") || it.startsWith("*") || it.startsWith("/*") }
            if (comment || before.trimEnd().endsWith("fun")) return@mapNotNull null
            val args = arguments(src, match.range.last + 1)
            Call(
                where = "$file:${src.substring(0, match.range.first).count { it == '\n' } + 1}",
                method = literal(args, "method", 0),
                path = literal(args, "path", 1),
            )
        }.toList()

    /** The top-level arguments of the call whose `(` is at [open]; empty when it is not a plain call. */
    private fun arguments(src: String, open: Int): List<String> {
        if (src.getOrNull(open) != '(') return emptyList()
        val args = mutableListOf<String>()
        var depth = 0
        var start = open + 1
        var i = open
        while (i < src.length) {
            when (src[i]) {
                '"' -> {
                    i = stringEnd(src, i)
                    continue
                }
                '(', '{', '[' -> depth++
                ')', '}', ']' -> if (--depth == 0) return args + src.substring(start, i).trim()
                ',' -> if (depth == 1) {
                    args += src.substring(start, i).trim()
                    start = i + 1
                }
            }
            i++
        }
        return emptyList()
    }

    /** The value of argument [name] (or of position [index]) with templates replaced; null unless it is one literal. */
    private fun literal(args: List<String>, name: String, index: Int): String? {
        val named = Regex("^$name\\s*=\\s*")
        val value = args.firstOrNull { named.containsMatchIn(it) }?.replaceFirst(named, "")
            ?: args.getOrNull(index)
            ?: return null
        if (!value.startsWith('"') || value.startsWith("\"\"\"") || stringEnd(value, 0) != value.length) return null
        val out = StringBuilder()
        var i = 1
        while (i < value.length - 1) {
            val next = value[i + 1]
            if (value[i] == '$' && next == '{') {
                out.append(SAMPLE)
                i = templateEnd(value, i + 1)
            } else if (value[i] == '$' && (next.isLetter() || next == '_')) {
                out.append(SAMPLE)
                i++
                while (value[i].isLetterOrDigit() || value[i] == '_') i++
            } else {
                out.append(value[i++])
            }
        }
        return out.toString()
    }

    /** The index after the string literal that starts at [start]; templates can hold more literals. */
    private fun stringEnd(src: String, start: Int): Int {
        var i = start + 1
        while (i < src.length) {
            when {
                src[i] == '\\' -> i += 2
                src[i] == '"' -> return i + 1
                src.startsWith("\${", i) -> i = templateEnd(src, i + 1)
                else -> i++
            }
        }
        return src.length
    }

    /** The index after the `}` that closes the `{` at [open]. */
    private fun templateEnd(src: String, open: Int): Int {
        var depth = 0
        var i = open
        while (i < src.length) {
            when (src[i]) {
                '"' -> {
                    i = stringEnd(src, i)
                    continue
                }
                '{' -> depth++
                '}' -> if (--depth == 0) return i + 1
            }
            i++
        }
        return src.length
    }

    private companion object {
        const val SAMPLE = "sample"
    }
}
