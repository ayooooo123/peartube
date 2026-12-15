package com.peartube.app

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import org.json.JSONArray
import org.json.JSONObject
import java.net.URL
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocketFactory
import org.junit.Before
import org.junit.Test

/**
 * Simulated-route tests for fresh-session networking: the first InnerTube
 * player call answers with a visitor sign-in wall, and the rotated retry
 * (fresh visitor data, new connection) resolves a stream.
 */
class FreshSessionNetworkTest {

    /**
     * Reaches FreshSessionNetwork by name, so a tree without it still compiles and every test
     * fails by assertion. Internal members carry Kotlin's `$module` suffix on the JVM.
     */
    private object Fsn {
        private val cls: Class<*>? =
            runCatching { Class.forName("com.peartube.app.FreshSessionNetwork") }.getOrNull()

        private fun call(name: String, vararg args: Any?): Any? {
            assertNotNull("FreshSessionNetwork is missing", cls)
            val method = cls!!.methods.firstOrNull {
                (it.name == name || it.name.startsWith("$name$")) && it.parameterCount == args.size
            }
            assertNotNull("FreshSessionNetwork.$name is missing", method)
            return method!!.invoke(cls.getField("INSTANCE").get(null), *args)
        }

        fun reset() { call("resetForTesting") }
        fun setAddresses(value: List<Inet6Address>?) { call("setAddressesForTesting", value) }
        fun setFactory(value: ((URL, InetAddress?) -> HttpURLConnection)?) {
            call("setConnectionFactoryForTesting", value)
        }
        fun held(): InetAddress? = call("heldSourceAddress") as InetAddress?
        fun next(): InetAddress? = call("nextSourceAddress") as InetAddress?
        fun open(url: URL): HttpURLConnection = call("openFreshSessionConnection", url) as HttpURLConnection
        fun rebind(
            connected: Socket,
            host: String,
            port: Int,
            source: InetAddress,
            resolve: (String) -> List<InetAddress>,
            onRoute: (InetAddress, InetAddress) -> Boolean,
        ): Socket = call("rebindConnected", connected, host, port, source, resolve, onRoute) as Socket

        /** The SSL factory Android's HttpsURLConnection gets for a held source address. */
        fun bindingFactory(source: InetAddress): SSLSocketFactory {
            val factory = runCatching { Class.forName("com.peartube.app.BindingSSLSocketFactory") }.getOrNull()
            assertNotNull("BindingSSLSocketFactory is missing", factory)
            return factory!!.getDeclaredConstructor(SSLSocketFactory::class.java, InetAddress::class.java)
                .newInstance(SSLContext.getDefault().socketFactory, source) as SSLSocketFactory
        }
    }

    /** The second connection [server] sees within a short wait, or null when none arrives. */
    private fun nextPeer(server: ServerSocket): Socket? {
        server.soTimeout = 3_000
        return runCatching { server.accept() }.getOrNull()
    }

    /** Opens a socket the way HttpsURLConnection does, then asks for the rebound replacement. */
    private fun rebindThroughServer(
        server: ServerSocket,
        connectTo: InetAddress,
        source: InetAddress,
        resolve: (String) -> List<InetAddress>,
    ): Triple<Socket, Socket, Socket?> {
        server.soTimeout = 5_000
        val connected = Socket(connectTo, server.localPort)
        server.accept().close()
        val rebound = Fsn.rebind(connected, "media.test", server.localPort, source, resolve) { _, _ -> true }
        return Triple(connected, rebound, nextPeer(server))
    }

    private class StubConnection(
        private val body: String,
    ) : HttpURLConnection(URL("https://www.youtube.com/youtubei/v1/player")) {
        var connectionCloseHeader: String? = null
        var visitorHeader: String? = null

        override fun connect() {}

        override fun disconnect() {}

        override fun usingProxy(): Boolean = false

        override fun getResponseCode(): Int = 200

        override fun getInputStream() = ByteArrayInputStream(body.toByteArray(Charsets.UTF_8))

        override fun getOutputStream(): ByteArrayOutputStream = ByteArrayOutputStream()

        override fun setRequestProperty(key: String?, value: String?) {
            when (key?.lowercase()) {
                "connection" -> connectionCloseHeader = value
                "x-goog-visitor-id" -> visitorHeader = value
            }
            super.setRequestProperty(key, value)
        }
    }

    /** [url, freshSession, visitorId] per player call; freshSession=true after rotation. */
    private val playerCalls = CopyOnWriteArrayList<Triple<String, Boolean, String>>()
    private val visitorIds = CopyOnWriteArrayList<String>()
    private var visitorMintCount = 0

    @Before
    fun setUp() {
        AudioStreamBalancer.clearCooldowns()
        ExternalDiscoveryApi.clearVisitorDataCacheForTesting()
        Fsn.reset()
        Fsn.setAddresses(
            listOf(
                InetAddress.getByName("2001:db8:1::10") as Inet6Address,
                InetAddress.getByName("2001:db8:2::20") as Inet6Address,
            ),
        )
        Fsn.setFactory { url, _ ->
            if (url.toString().contains("/youtubei/v1/player")) {
                val freshSession = Fsn.held() != null
                playerCalls.add(Triple(url.toString(), freshSession, latestVisitorId))
                StubConnection(if (freshSession) okBody else visitorCheckBody)
            } else if (url.toString().contains("/youtubei/v1/visitor_id")) {
                visitorMintCount++
                latestVisitorId = "Cgt0ZXN0LXZpc2l0b3It$visitorMintCount"
                StubConnection(
                    """{"responseContext":{"visitorData":"$latestVisitorId"}}""",
                )
            } else {
                StubConnection("""{"responseContext":{"visitorData":"Cgt0ZXN0LXZpc2l0b3I"}}""")
            }
        }
    }

    @After
    fun tearDown() {
        Fsn.setFactory(null)
        Fsn.reset()
        Fsn.setAddresses(null)
        AudioStreamBalancer.clearCooldowns()
        ExternalDiscoveryApi.clearVisitorDataCacheForTesting()
        ExternalDiscoveryApi.clearnetRequestHook = null
        ExternalDiscoveryApi.configureLocalMeta(null, false)
    }

    /** Visitor id seen by the most recent visitor_id endpoint call. */
    @Volatile
    private var latestVisitorId: String = ""

    private val visitorCheckBody = JSONObject()
        .put(
            "playabilityStatus",
            JSONObject()
                .put("status", "LOGIN_REQUIRED")
                .put("reason", "Sign in to confirm you're not a bot."),
        )
        .toString()

    private val okBody = JSONObject()
        .put("playabilityStatus", JSONObject().put("status", "OK"))
        .put(
            "streamingData",
            JSONObject().put(
                "adaptiveFormats",
                JSONArray().put(
                    JSONObject()
                        .put("mimeType", "audio/mp4; codecs=\"mp4a.40.2\"")
                        .put("bitrate", 131_072)
                        .put("approxDurationMs", "245000")
                        .put("contentLength", "5818745")
                        .put("url", "https://rr1.googlevideo.com/aac128"),
                ),
            ),
        )
        .toString()

    @Test
    fun playerRetriesWithFreshSessionWhenActiveRouteSeesVisitorCheck() = runBlocking {
        val outcome = ExternalDiscoveryApi.resolveYouTubeAudioStreamOutcome("abc123XYZ89")

        assertNotNull("Expected a stream after the fresh-session retry", outcome.stream)
        // The resolver appends a per-playback `cpn` to googlevideo URLs.
        assertEquals("https://rr1.googlevideo.com/aac128", outcome.stream!!.streamUrl.substringBefore("?cpn="))
        assertEquals(
            "The visitor check must be answered by a fresh session, not surfaced to the user",
            false,
            outcome.networkBlocked,
        )
        assertTrue(
            "Expected at least two player calls (flagged first, fresh retry), got ${playerCalls.size}",
            playerCalls.size >= 2,
        )
        assertEquals(
            "First player call must be the initial session",
            false,
            playerCalls.first().second,
        )
        assertEquals(
            "Retry player call must present a fresh session",
            true,
            playerCalls[1].second,
        )
        // Fresh-session retry mints brand-new visitor data instead of reusing the flagged one.
        assertTrue("Expected a second visitor_id mint, got $visitorMintCount", visitorMintCount >= 2)
        assertTrue(
            "Retry player call must carry a different visitor id than the flagged call",
            playerCalls[1].third.isNotEmpty() && playerCalls[0].third.isNotEmpty() &&
                playerCalls[1].third != playerCalls[0].third,
        )
        assertTrue(
            "Retry must ride a rotated source identity (held address after rotation)",
            Fsn.held() != null,
        )
    }

    @Test
    fun onlyYoutubeHostsFollowTheHeldSourceAddress() {
        // Engage a held IPv6 address, then check host routing: googlevideo binds,
        // unrelated discovery hosts (iTunes) stay on the default route.
        Fsn.setAddresses(listOf(InetAddress.getByName("2001:db8:1::10") as Inet6Address))
        val bound = Fsn.next()
        assertNotNull("Expected a held source address after rotation", bound)
        // The JVM's URLConnection impl for https is not castable in unit tests, so
        // observe routing through the test factory: record whether each host was
        // offered the held source address (second argument).
        var googlevideoOffered: InetAddress? = null
        var itunesOffered: InetAddress? = null
        Fsn.setFactory { url, src ->
            if (url.host.endsWith(".googlevideo.com")) googlevideoOffered = src
            if (url.host == "itunes.apple.com") itunesOffered = src
            StubConnection("{}")
        }
        Fsn.open(URL("https://rr3---sn-x.googlevideo.com/videoplayback"))
        Fsn.open(URL("https://itunes.apple.com/search?term=jazz"))
        assertEquals(
            "googlevideo must follow the held source address",
            bound,
            googlevideoOffered,
        )
        assertEquals(
            "iTunes must keep the default route (no held source offered)",
            null,
            itunesOffered,
        )
    }

    @Test
    fun connectedSocketIsReplacedByOneFromTheSourceAddress() {
        // 127.0.0.2 is a loopback address the kernel never picks on its own for 127.0.0.1,
        // so the server sees it only if the replacement socket was bound before connect.
        val loopback = InetAddress.getByName("127.0.0.1")
        val source = InetAddress.getByName("127.0.0.2")
        Fsn.rebind(Socket(), "media.test", 1, loopback, { emptyList() }) { _, _ -> true }
        assertTrue(
            "This test needs 127.0.0.2 as a loopback address (Linux)",
            runCatching { Socket().use { it.bind(InetSocketAddress(source, 0)) } }.isSuccess,
        )
        ServerSocket(0, 50, loopback).use { server ->
            val (connected, rebound, seen) = rebindThroughServer(server, loopback, source) { emptyList() }
            seen.use {
                rebound.use {
                    assertEquals("The server must see the source address", source, seen?.inetAddress)
                    assertEquals("The replacement must leave from the source", source, rebound.localAddress)
                    assertTrue("The default-route socket must be closed", connected.isClosed)
                }
            }
        }
    }

    @Test
    fun ipv6SourceReachesAnIpv6AddressWhenTheDefaultRoutePickedIpv4() {
        // Android may connect over IPv4 first; the IPv6 source then needs an IPv6 address of the host.
        val v6 = InetAddress.getByName("::1")
        assertTrue(
            "This test needs the IPv6 loopback address",
            runCatching { Socket().use { it.bind(InetSocketAddress(v6, 0)) } }.isSuccess,
        )
        ServerSocket(0, 50, InetAddress.getByName("::")).use { server ->
            val (connected, rebound, seen) = rebindThroughServer(
                server,
                InetAddress.getByName("127.0.0.1"),
                v6,
            ) { listOf(InetAddress.getByName("127.0.0.1"), v6) }
            seen.use {
                rebound.use {
                    assertEquals("The server must see the IPv6 source", v6, seen?.inetAddress)
                    assertTrue("The IPv4 socket must be closed", connected.isClosed)
                }
            }
        }
    }

    @Test
    fun androidTlsLayeringLeavesFromTheHeldSourceAddress() {
        // Android's HttpsURLConnection connects a plain socket itself, then calls the layered
        // createSocket(socket, host, port, true) of the connection's SSL factory.
        val v6 = InetAddress.getByName("::1")
        val factory = Fsn.bindingFactory(v6)
        assertTrue(
            "This test needs ::1 on the interface of 127.0.0.1",
            runCatching { Socket().use { it.bind(InetSocketAddress(v6, 0)) } }.isSuccess &&
                NetworkInterface.getByInetAddress(InetAddress.getByName("127.0.0.1"))
                    ?.inetAddresses?.toList()?.contains(v6) == true,
        )
        ServerSocket(0, 50, InetAddress.getByName("::")).use { server ->
            server.soTimeout = 5_000
            val connected = Socket(InetAddress.getByName("127.0.0.1"), server.localPort)
            server.accept().close()
            factory.createSocket(connected, "::1", server.localPort, true).use { tls ->
                nextPeer(server).use { seen ->
                    assertEquals("The server must see the held IPv6 source", v6, seen?.inetAddress)
                    assertEquals("TLS must ride the rebound socket", v6, tls.localAddress)
                    assertTrue("The default-route socket must be closed", connected.isClosed)
                }
            }
        }
    }

    @Test
    fun sourceOnAnotherInterfaceKeepsTheDefaultRouteAndEndsTheHold() {
        // A held address on a VPN or the idle cellular link cannot carry Wi-Fi traffic.
        val held = InetAddress.getByName("2001:db8:1::10") as Inet6Address
        Fsn.setAddresses(listOf(held))
        assertEquals("Expected the address to be held", held, Fsn.next())
        val factory = Fsn.bindingFactory(held)
        ServerSocket(0, 50, InetAddress.getByName("127.0.0.1")).use { server ->
            server.soTimeout = 5_000
            Socket(server.inetAddress, server.localPort).use { connected ->
                server.accept().close()
                factory.createSocket(connected, "127.0.0.1", server.localPort, true).use {
                    assertTrue("The request must keep its default-route socket", !connected.isClosed)
                    assertEquals("No second connection may be attempted", null, nextPeer(server))
                    assertEquals("A source that failed must stop being held", null, Fsn.held())
                }
            }
        }
    }

    @Test
    fun usableSourceOffTheRouteIsNeverTried() {
        val v6 = InetAddress.getByName("::1")
        Fsn.rebind(Socket(), "media.test", 1, v6, { emptyList() }) { _, _ -> true }
        assertTrue(
            "This test needs the IPv6 loopback address",
            runCatching { Socket().use { it.bind(InetSocketAddress(v6, 0)) } }.isSuccess,
        )
        ServerSocket(0, 50, InetAddress.getByName("::")).use { server ->
            server.soTimeout = 5_000
            Socket(InetAddress.getByName("127.0.0.1"), server.localPort).use { connected ->
                server.accept().close()
                val kept = Fsn.rebind(connected, "media.test", server.localPort, v6, { listOf(v6) }) { _, _ -> false }
                assertTrue("A source off the route must not replace the socket", kept === connected)
                assertEquals("No connection may leave from it", null, nextPeer(server))
            }
        }
    }

    @Test
    fun connectedSocketIsKeptWhenNoAddressMatchesTheSourceFamily() {
        ServerSocket(0, 50, InetAddress.getByName("127.0.0.1")).use { server ->
            Socket(server.inetAddress, server.localPort).use { connected ->
                val kept = Fsn.rebind(
                    connected,
                    "media.test",
                    server.localPort,
                    InetAddress.getByName("2001:db8:1::10"),
                    { emptyList() },
                ) { _, _ -> true }
                assertTrue("Without an IPv6 peer the request must keep its socket", kept === connected)
                assertTrue("The kept socket must stay open", !connected.isClosed)
            }
        }
    }

    @Test
    fun freshSessionConnectionsAreNeverReused() {
        // The production open path must set Connection: close on every fresh
        // connection so no keep-alive socket is reused across sessions.
        Fsn.setFactory(null)
        val real = Fsn.open(URL("https://www.youtube.com/youtubei/v1/visitor_id"))
        assertEquals(
            "Fresh-session connections must request Connection: close",
            "close",
            real.getRequestProperty("Connection"),
        )
    }
}
