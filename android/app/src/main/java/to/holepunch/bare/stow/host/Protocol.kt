package to.holepunch.bare.stow.host

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlin.math.max

/**
 * The framing of the control and user data channels, wire-compatible with the JavaScript
 * `bare-stow-protocol`.
 */
public object Frame {
  /** The tag of a control frame. */
  public const val CONTROL: Byte = 0x00

  /** The tag of a user data frame. */
  public const val USER: Byte = 0x01

  /** Encodes a frame of [tag] carrying [payload]. */
  public fun encode(tag: Byte, payload: ByteArray): ByteArray {
    val length = payload.size + 1
    val out = ByteArray(5 + payload.size)
    out[0] = length.toByte()
    out[1] = (length shr 8).toByte()
    out[2] = (length shr 16).toByte()
    out[3] = (length shr 24).toByte()
    out[4] = tag
    System.arraycopy(payload, 0, out, 5, payload.size)
    return out
  }

  /** Encodes a control frame of [type] with integer [fields], in order. */
  public fun control(type: String, fields: Map<String, Int> = emptyMap()): ByteArray {
    val message = buildJsonObject {
      put("type", JsonPrimitive(type))

      for ((key, value) in fields) put(key, JsonPrimitive(value))
    }

    return encode(CONTROL, message.toString().encodeToByteArray())
  }
}

/**
 * Decodes frames from a stream of bytes using an amortized growable buffer so
 * multi-chunk frames do not trigger quadratic `ByteArray` reallocations.
 */
public class FrameDecoder {
  private var buffer = ByteArray(4096)
  private var readPos = 0
  private var writePos = 0

  private fun append(data: ByteArray, offset: Int, length: Int) {
    if (length <= 0) return
    val unread = writePos - readPos
    if (buffer.size - writePos < length) {
      if (readPos > 0 && buffer.size - unread >= length) {
        System.arraycopy(buffer, readPos, buffer, 0, unread)
        readPos = 0
        writePos = unread
      } else {
        val needed = unread + length
        val nextCap = max(needed, max(buffer.size * 2, 4096))
        val grown = ByteArray(nextCap)
        if (unread > 0) System.arraycopy(buffer, readPos, grown, 0, unread)
        buffer = grown
        readPos = 0
        writePos = unread
      }
    }
    System.arraycopy(data, offset, buffer, writePos, length)
    writePos += length
  }

  /**
   * Feeds a slice of [data] to the decoder and delivers each completed frame directly to
   * [onFrame] as a zero-allocation view `(tag, bytes, payloadOffset, payloadLength)` valid
   * for the duration of the callback.
   */
  public fun feedSlices(
    data: ByteArray,
    offset: Int = 0,
    length: Int = data.size - offset,
    onFrame: (tag: Byte, bytes: ByteArray, payloadOffset: Int, payloadLength: Int) -> Unit,
  ) {
    if (length <= 0) return

    // Fast path: staging buffer is empty, so decode any complete frames straight out of `data`
    // without copying into `buffer`.
    if (readPos == writePos) {
      var cur = offset
      val limit = offset + length
      while (limit - cur >= 4) {
        val frameLen =
          (data[cur].toInt() and 0xff) or
            ((data[cur + 1].toInt() and 0xff) shl 8) or
            ((data[cur + 2].toInt() and 0xff) shl 16) or
            ((data[cur + 3].toInt() and 0xff) shl 24)

        if (frameLen < 0) break
        val start = cur + 4
        val end = start + frameLen
        if (end > limit || end < start) break

        if (frameLen > 0) {
          onFrame(data[start], data, start + 1, frameLen - 1)
        }
        cur = end
      }
      if (cur < limit) {
        append(data, cur, limit - cur)
      }
      return
    }

    append(data, offset, length)

    while (writePos - readPos >= 4) {
      val frameLen =
        (buffer[readPos].toInt() and 0xff) or
          ((buffer[readPos + 1].toInt() and 0xff) shl 8) or
          ((buffer[readPos + 2].toInt() and 0xff) shl 16) or
          ((buffer[readPos + 3].toInt() and 0xff) shl 24)

      if (frameLen < 0) break
      val start = readPos + 4
      val end = start + frameLen
      if (end > writePos || end < start) break

      readPos = end
      if (frameLen > 0) {
        onFrame(buffer[start], buffer, start + 1, frameLen - 1)
      }
    }

    if (readPos == writePos) {
      readPos = 0
      writePos = 0
      if (buffer.size > SHRINK_THRESHOLD) {
        buffer = ByteArray(STEADY_CAPACITY)
      }
    } else if (readPos > buffer.size / 2) {
      val unread = writePos - readPos
      System.arraycopy(buffer, readPos, buffer, 0, unread)
      readPos = 0
      writePos = unread
    }
  }

  /** Feeds [data] to the decoder and returns the frames it completes, as their tag and payload. */
  public fun feed(data: ByteArray): List<Pair<Byte, ByteArray>> {
    val frames = mutableListOf<Pair<Byte, ByteArray>>()
    feedSlices(data, 0, data.size) { tag, bytes, payloadOffset, payloadLength ->
      val payload =
        if (payloadLength == 0) ByteArray(0)
        else bytes.copyOfRange(payloadOffset, payloadOffset + payloadLength)
      frames += tag to payload
    }
    return frames
  }

  private companion object {
    const val SHRINK_THRESHOLD = 256 * 1024
    const val STEADY_CAPACITY = 64 * 1024
  }
}

/** Decodes the JSON object of a control frame, or returns `null` if it isn't one. */
public fun decodeControl(payload: ByteArray): JsonObject? = decodeControl(payload, 0, payload.size)

/** Decodes the JSON object of a control frame slice, or returns `null` if it isn't one. */
public fun decodeControl(bytes: ByteArray, offset: Int, length: Int): JsonObject? =
  try {
    Json.parseToJsonElement(bytes.decodeToString(offset, offset + length)) as? JsonObject
  } catch (error: IllegalArgumentException) {
    null
  }
