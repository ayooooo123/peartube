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

  private fun append(data: ByteArray) {
    if (data.isEmpty()) return
    val unread = writePos - readPos
    if (buffer.size - writePos < data.size) {
      if (readPos > 0 && buffer.size - unread >= data.size) {
        System.arraycopy(buffer, readPos, buffer, 0, unread)
        readPos = 0
        writePos = unread
      } else {
        val needed = unread + data.size
        val nextCap = max(needed, max(buffer.size * 2, 4096))
        val grown = ByteArray(nextCap)
        if (unread > 0) System.arraycopy(buffer, readPos, grown, 0, unread)
        buffer = grown
        readPos = 0
        writePos = unread
      }
    }
    System.arraycopy(data, 0, buffer, writePos, data.size)
    writePos += data.size
  }

  /** Feeds [data] to the decoder and returns the frames it completes, as their tag and payload. */
  public fun feed(data: ByteArray): List<Pair<Byte, ByteArray>> {
    append(data)

    val frames = mutableListOf<Pair<Byte, ByteArray>>()

    while (writePos - readPos >= 4) {
      val length =
        (buffer[readPos].toInt() and 0xff) or
          ((buffer[readPos + 1].toInt() and 0xff) shl 8) or
          ((buffer[readPos + 2].toInt() and 0xff) shl 16) or
          ((buffer[readPos + 3].toInt() and 0xff) shl 24)

      if (length < 0) break
      val start = readPos + 4
      val end = start + length
      if (end > writePos || end < start) break

      if (length > 0) {
        val payload = ByteArray(length - 1)
        if (payload.isNotEmpty()) {
          System.arraycopy(buffer, start + 1, payload, 0, payload.size)
        }
        frames += buffer[start] to payload
      }

      readPos = end
    }

    if (readPos == writePos) {
      readPos = 0
      writePos = 0
      if (buffer.size > SHRINK_THRESHOLD) {
        buffer = ByteArray(4096)
      }
    } else if (readPos > buffer.size / 2) {
      val unread = writePos - readPos
      System.arraycopy(buffer, readPos, buffer, 0, unread)
      readPos = 0
      writePos = unread
    }

    return frames
  }

  private companion object {
    const val SHRINK_THRESHOLD = 256 * 1024
  }
}

/** Decodes the JSON object of a control frame, or returns `null` if it isn't one. */
public fun decodeControl(payload: ByteArray): JsonObject? =
  try {
    Json.parseToJsonElement(payload.decodeToString()) as? JsonObject
  } catch (error: IllegalArgumentException) {
    null
  }
