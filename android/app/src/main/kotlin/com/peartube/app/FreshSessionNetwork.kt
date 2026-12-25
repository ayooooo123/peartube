package com.peartube.app

import com.peartube.shared.openNetworkConnection
import java.net.HttpURLConnection
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Proxy
import java.net.ProxySelector
import java.net.Socket
import java.net.URL
import java.util.Locale
import java.security.SecureRandom
import java.util.Collections
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLSocketFactory

/**
 * Fresh-session networking for clearnet visitor requests.
 *
 * Large media sites sometimes answer shared or rotating egress IPs with a
 * visitor sign-in wall even though the client behaves normally. Instead of
 * changing networks, the phone presents a fresh,
 * realistic session each time:
 *
 *  1. **Fresh session rotation** — every attempt opens brand-new sockets
 *     (no keep-alive, no cookie jar, `Connection: close`) and mints fresh
 *     visitor data, so the site sees an unseen session rather than a repeat
 *     offender on a warmed connection.
 *  2. **Rotating source address** — when the phone has IPv6 privacy-extension
 *     temporary addresses, each request binds to the next one; the site reads
 *     a different host/prefix per request. On IPv4-only routes this is a no-op.
 *
 * Stream URLs are IP-tied, so media bytes must ride the same source address
 * the player API call used: the chosen address is remembered and reused for
 * [HOLD_MS] so LocalStreamProxy/AudioStreamCache fetches keep working.
 */
internal object FreshSessionNetwork {

    /** How long the last-chosen source address stays pinned for media fetches. */
    internal const val HOLD_MS = 5 * 60_000L

    private val rotationCounter = AtomicLong(0L)

    @Volatile
    private var pinnedAddress: InetAddress? = null

    @Volatile
    private var pinnedUntilMs: Long = 0L

    /**
     * Test seam: when set, every fresh-session open goes through this factory
     * instead of the platform connection. The second argument is the source
     * address chosen for this request (null = default route).
     */
    @Volatile
    var connectionFactoryForTesting: ((URL, InetAddress?) -> HttpURLConnection)? = null

    /** Test seam: fixed list of rotatable source addresses; null in production. */
    @Volatile
    internal var addressesForTesting: List<Inet6Address>? = null

    /** IPv6 temporary (privacy-extension) addresses available for rotation. */
    internal fun ipv6TemporaryAddresses(): List<Inet6Address> {
        addressesForTesting?.let { return it }
        val found = ArrayList<Inet6Address>()
        val scan = runCatching {
            val nets: List<NetworkInterface> = Collections.list(NetworkInterface.getNetworkInterfaces())
            for (net in nets) {
                if (!net.isUp) continue
                for (addr in Collections.list(net.inetAddresses)) {
                    if (addr is Inet6Address && addr.isTemporaryAddress()) found.add(addr)
                }
            }
        }
        if (scan.isFailure) return addressesForTesting.orEmpty()
        return found
    }

    private fun Inet6Address.isTemporaryAddress(): Boolean {
        // RFC 4941 temporary addresses are preferred for outbound connections with
        // a finite preferred lifetime; Android's in6_ifstat / per-address flags are
        // not exposed via java.net, so use the NetworkInterface-derived heuristic:
        // any global-scope IPv6 address is treated as rotatable (Android generates
        // a new privacy-extension temporary address every few hours and cycles through
        // them for new connections).
        // Unique-local (fc00::/7) addresses never reach the internet.
        val uniqueLocal = (address[0].toInt() and 0xfe) == 0xfc
        return !isLinkLocalAddress && !isLoopbackAddress && !isMulticastAddress && !uniqueLocal
    }

    /**
     * Picks the next IPv6 temporary address, cycling through the list; returns
     * null when no IPv6 source is available. When a pin is held (recent player
     * API call), the pinned address is returned so media bytes follow it.
     */
    internal fun nextSourceAddress(): InetAddress? {
        val now = System.currentTimeMillis()
        if (now < pinnedUntilMs) return pinnedAddress
        val addresses = ipv6TemporaryAddresses()
        if (addresses.isEmpty()) return null
        val pick = addresses[(rotationCounter.getAndIncrement().toInt().mod(addresses.size))]
        pinnedAddress = pick
        pinnedUntilMs = now + HOLD_MS
        return pick
    }

    /** Binds [factory]'s sockets to [address] before connecting (IPv6 rotation). */
    private fun boundFactory(factory: SSLSocketFactory, address: InetAddress?): SSLSocketFactory =
        if (address == null) factory else BindingSSLSocketFactory(factory, address)

    /**
     * Opens [url] as a brand-new session: no keep-alive, no cookie reuse, and
     * (for HTTPS media hosts) bound to the rotating IPv6 source address when one
     * is held. All YouTube-owned fetches (discovery HTTP, LocalStreamProxy
     * upstream, AudioStreamCache) must open through this helper.
     */
    fun openFreshSessionConnection(url: URL): HttpURLConnection {
        // Only hosts whose stream URLs are IP-tied follow the held source address;
        // unrelated discovery hosts (iTunes, Deezer, Odysee) keep the default route.
        val heldForHost = heldSourceAddress()?.takeIf { isSourceBoundHost(url.host) }
        connectionFactoryForTesting?.let { return it(url, heldForHost) }
        val conn = openNetworkConnection(url)
        conn.setRequestProperty("Connection", "close")
        // Through a proxy the TLS layer rides a tunnel, so a fresh direct socket would bypass it.
        if (heldForHost != null && !usesProxy(url)) {
            (conn as? HttpsURLConnection)?.let { https ->
                (heldForHost as? Inet6Address)?.let { addr ->
                    https.sslSocketFactory = boundFactory(https.sslSocketFactory, addr)
                }
            }
        }
        return conn
    }

    private fun usesProxy(url: URL): Boolean =
        runCatching { ProxySelector.getDefault()?.select(url.toURI()) }
            .getOrNull()
            .orEmpty()
            .any { it.type() != Proxy.Type.DIRECT }

    /**
     * Android's HttpsURLConnection connects the plain socket with the default factory and
     * only then asks the SSL factory to layer TLS over it, so the source address is already
     * fixed. This opens a replacement socket bound to [source], connected to the same port
     * (the peer [connected] reached when its family matches, else an address of [host] from
     * [resolve] in the family of [source]), and closes [connected]. It returns [connected]
     * unchanged when [onRoute] says [source] is not on the interface [connected] left from
     * (a VPN or the idle cellular link), or when no replacement connects within the budget,
     * so the request still goes out on the default route.
     */
    internal fun rebindConnected(
        connected: Socket,
        host: String,
        port: Int,
        source: InetAddress,
        resolve: (String) -> List<InetAddress>,
        onRoute: (InetAddress, InetAddress) -> Boolean,
    ): Socket {
        val local = connected.localAddress ?: return connected
        if (!onRoute(local, source)) return connected
        val deadline = System.currentTimeMillis() + REBIND_BUDGET_MS
        val sameFamily = { a: InetAddress -> (a is Inet6Address) == (source is Inet6Address) }
        val peer = (connected.remoteSocketAddress as? InetSocketAddress)?.address
        val targets = buildList {
            if (peer != null && sameFamily(peer)) add(peer)
            runCatching { resolve(host) }.getOrNull().orEmpty().filter(sameFamily).forEach {
                if (it != peer) add(it)
            }
        }
        for (target in targets) {
            val left = (deadline - System.currentTimeMillis()).toInt()
            if (left <= 0) break
            val fresh = Socket()
            val ok = runCatching {
                fresh.bind(InetSocketAddress(source, 0))
                fresh.connect(InetSocketAddress(target, port), left)
                fresh.soTimeout = connected.soTimeout
                fresh.tcpNoDelay = connected.tcpNoDelay
            }.isSuccess
            if (ok) {
                runCatching { connected.close() }
                return fresh
            }
            runCatching { fresh.close() }
        }
        return connected
    }

    /** Total time one request may spend reaching the host from the source address. */
    private const val REBIND_BUDGET_MS = 3_000

    /** True when [source] is an address of the interface that owns [local]. */
    internal fun sharesInterface(local: InetAddress, source: InetAddress): Boolean =
        runCatching {
            NetworkInterface.getByInetAddress(local)?.inetAddresses?.toList()?.contains(source) == true
        }.getOrDefault(false)

    /**
     * Ends the hold on [source] after it could not carry a request, so later fetches use
     * the default route at once instead of failing over again for the rest of the hold.
     */
    internal fun releaseSourceAddress(source: InetAddress) {
        if (pinnedAddress == source) pinnedUntilMs = 0L
    }

    private fun isSourceBoundHost(host: String?): Boolean {
        val clean = host?.lowercase(Locale.ROOT) ?: return false
        return clean == "www.youtube.com" ||
            clean == "music.youtube.com" ||
            clean == "youtube.com" ||
            clean.endsWith(".googlevideo.com") ||
            clean.endsWith(".youtube.com")
    }

    /**
     * The source address the current hold window uses, or null. Kept stable
     * across the player API call and the later media-byte fetches because
     * googlevideo URLs are IP-tied.
     */
    fun heldSourceAddress(): InetAddress? =
        if (System.currentTimeMillis() < pinnedUntilMs) pinnedAddress else null

    /** Rotates to a different source address for the next attempt. */
    fun rotateSourceAddress() {
        val addresses = ipv6TemporaryAddresses()
        if (addresses.isEmpty()) return
        val current = pinnedAddress
        val next = addresses.firstOrNull { it != current }
            ?: addresses[(rotationCounter.getAndIncrement().toInt().mod(addresses.size))]
        pinnedAddress = next
        pinnedUntilMs = System.currentTimeMillis() + HOLD_MS
    }

    internal fun resetForTesting() {
        rotationCounter.set(0L)
        pinnedAddress = null
        pinnedUntilMs = 0L
        addressesForTesting = null
    }
}

/**
 * Delegating [SSLSocketFactory] that binds every socket to a fixed IPv6 source
 * address before connect, so the remote site sees the rotated host.
 */
internal class BindingSSLSocketFactory(
    private val delegate: SSLSocketFactory,
    private val source: InetAddress,
) : SSLSocketFactory() {
    override fun getDefaultCipherSuites(): Array<String> = delegate.defaultCipherSuites

    override fun getSupportedCipherSuites(): Array<String> = delegate.supportedCipherSuites

    // Every TLS socket must leave from the rotated source address. The layered variant is
    // the one HttpsURLConnection calls, with a socket that is already connected: replace it
    // with one bound to the source before TLS starts, so no request bytes use the old address.
    override fun createSocket(s: Socket, host: String, port: Int, autoClose: Boolean): javax.net.ssl.SSLSocket {
        val plain = if (s.isConnected) {
            FreshSessionNetwork.rebindConnected(
                s,
                host,
                port,
                source,
                { InetAddress.getAllByName(it).toList() },
                FreshSessionNetwork::sharesInterface,
            ).also { if (it === s) FreshSessionNetwork.releaseSourceAddress(source) }
        } else {
            s.also { if (!it.isBound) runCatching { it.bind(InetSocketAddress(source, 0)) } }
        }
        // A replacement socket belongs to this TLS socket alone, so closing TLS must close it.
        return delegate.createSocket(plain, host, port, autoClose || plain !== s) as javax.net.ssl.SSLSocket
    }

    // The JDK client asks for an unconnected socket first and connects it itself.
    override fun createSocket(): Socket =
        delegate.createSocket().also { runCatching { it.bind(InetSocketAddress(source, 0)) } }

    override fun createSocket(host: String, port: Int): javax.net.ssl.SSLSocket =
        delegate.createSocket(host, port, source, 0) as javax.net.ssl.SSLSocket

    override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int): javax.net.ssl.SSLSocket =
        delegate.createSocket(host, port, source, localPort) as javax.net.ssl.SSLSocket

    override fun createSocket(host: InetAddress, port: Int): javax.net.ssl.SSLSocket =
        delegate.createSocket(host, port, source, 0) as javax.net.ssl.SSLSocket

    override fun createSocket(address: InetAddress, port: Int, localAddress: InetAddress, localPort: Int): javax.net.ssl.SSLSocket =
        delegate.createSocket(address, port, source, localPort) as javax.net.ssl.SSLSocket
}
