package com.peartube.shared

import java.io.EOFException
import kotlin.math.max

/**
 * Wire-compatible implementation of Holepunch `compact-encoding` primitives
 * (`uint`, zigzag `int`, `bool`, `uint32`, `utf8`, `buffer`) for PearTube IPC.
 */
class CompactEncoder(initialCapacity: Int = 128) {
    private var buf = ByteArray(max(initialCapacity, 16))
    private var pos = 0

    private fun ensure(extra: Int) {
        val needed = pos + extra
        if (needed <= buf.size) return
        val next = max(needed, buf.size * 2)
        buf = buf.copyOf(next)
    }

    fun u8(v: Int) {
        ensure(1)
        buf[pos++] = v.toByte()
    }

    fun bool(v: Boolean) {
        u8(if (v) 1 else 0)
    }

    fun uint16(v: Int) {
        ensure(2)
        buf[pos++] = (v and 0xff).toByte()
        buf[pos++] = ((v ushr 8) and 0xff).toByte()
    }

    fun uint32(v: Long) {
        ensure(4)
        buf[pos++] = (v and 0xffL).toByte()
        buf[pos++] = ((v ushr 8) and 0xffL).toByte()
        buf[pos++] = ((v ushr 16) and 0xffL).toByte()
        buf[pos++] = ((v ushr 24) and 0xffL).toByte()
    }

    fun uint64(v: Long) {
        ensure(8)
        for (shift in 0 until 64 step 8) {
            buf[pos++] = ((v ushr shift) and 0xffL).toByte()
        }
    }

    fun uint(v: Long) {
        require(v >= 0L) { "compact-encoding uint must be non-negative: $v" }
        when {
            v <= 0xfcL -> u8(v.toInt())
            v <= 0xffffL -> {
                u8(0xfd)
                uint16(v.toInt())
            }
            v <= 0xffff_ffffL -> {
                u8(0xfe)
                uint32(v)
            }
            else -> {
                u8(0xff)
                uint64(v)
            }
        }
    }

    fun int(v: Long) {
        // ZigZag mapping: 0 -> 0, -1 -> 1, 1 -> 2, -2 -> 3, ...
        val encoded = if (v >= 0L) v * 2L else -(v * 2L) - 1L
        uint(encoded)
    }

    fun raw(bytes: ByteArray, offset: Int = 0, length: Int = bytes.size - offset) {
        if (length <= 0) return
        ensure(length)
        System.arraycopy(bytes, offset, buf, pos, length)
        pos += length
    }

    fun buffer(bytes: ByteArray) {
        uint(bytes.size.toLong())
        raw(bytes)
    }

    fun utf8(text: String) {
        buffer(text.toByteArray(Charsets.UTF_8))
    }

    fun toByteArray(): ByteArray = buf.copyOf(pos)
}

class CompactDecoder(
    private val buf: ByteArray,
    private var pos: Int = 0,
    private val end: Int = buf.size,
) {
    val remaining: Int get() = end - pos

    private fun requireBytes(n: Int) {
        if (n < 0 || pos + n > end) throw EOFException("Truncated compact-encoding buffer")
    }

    fun u8(): Int {
        requireBytes(1)
        return buf[pos++].toInt() and 0xff
    }

    fun bool(): Boolean = u8() != 0

    fun uint16(): Int {
        requireBytes(2)
        val lo = buf[pos++].toInt() and 0xff
        val hi = buf[pos++].toInt() and 0xff
        return lo or (hi shl 8)
    }

    fun uint32(): Long {
        requireBytes(4)
        var out = 0L
        for (i in 0 until 4) {
            out = out or ((buf[pos++].toLong() and 0xffL) shl (8 * i))
        }
        return out
    }

    fun uint64(): Long {
        requireBytes(8)
        var out = 0L
        for (i in 0 until 8) {
            out = out or ((buf[pos++].toLong() and 0xffL) shl (8 * i))
        }
        return out
    }

    fun uint(): Long {
        val tag = u8()
        return when {
            tag <= 0xfc -> tag.toLong()
            tag == 0xfd -> uint16().toLong()
            tag == 0xfe -> uint32()
            else -> uint64()
        }
    }

    fun int(): Long {
        val u = uint()
        return (u ushr 1) xor -(u and 1L)
    }

    /**
     * Reads a compact-encoded buffer length and advances past its bytes without copying.
     * Returns `(startOffset shl 32) or (length and 0xffffffffL)` into the backing array.
     */
    fun bufferSpan(): Long {
        val lenLong = uint()
        if (lenLong > Int.MAX_VALUE.toLong() || lenLong > remaining.toLong()) {
            throw EOFException("Buffer length $lenLong exceeds remaining $remaining")
        }
        val len = lenLong.toInt()
        val start = pos
        pos += len
        return (start.toLong() shl 32) or (len.toLong() and 0xffff_ffffL)
    }

    fun buffer(): ByteArray {
        val span = bufferSpan()
        val start = (span ushr 32).toInt()
        val len = (span and 0xffff_ffffL).toInt()
        val out = ByteArray(len)
        if (len > 0) {
            System.arraycopy(buf, start, out, 0, len)
        }
        return out
    }

    fun utf8(): String {
        val span = bufferSpan()
        val start = (span ushr 32).toInt()
        val len = (span and 0xffff_ffffL).toInt()
        return if (len == 0) "" else String(buf, start, len, Charsets.UTF_8)
    }
}
