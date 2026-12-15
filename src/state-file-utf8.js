/**
 * Strictly validates UTF-8 bytes per RFC 3629 (rejecting invalid bytes, overlong encodings,
 * UTF-16 surrogates, >U+10FFFF, and truncated sequences) before decoding to a JS string.
 * Pure JS so it works identically in both Node and Bare (where global TextDecoder is absent).
 */
export function decodeUtf8Strict(bytes) {
  let i = 0
  const len = bytes.length
  while (i < len) {
    const b0 = bytes[i]
    if (b0 <= 0x7f) {
      i += 1
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= len || (bytes[i + 1] & 0xc0) !== 0x80) {
        throw new Error(`Invalid UTF-8 sequence at byte offset ${i}`)
      }
      i += 2
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= len) {
        throw new Error(`Truncated UTF-8 sequence at byte offset ${i}`)
      }
      const b1 = bytes[i + 1]
      const b2 = bytes[i + 2]
      let okB1 = b1 >= 0x80 && b1 <= 0xbf
      if (b0 === 0xe0) {
        okB1 = b1 >= 0xa0 && b1 <= 0xbf
      } else if (b0 === 0xed) {
        okB1 = b1 >= 0x80 && b1 <= 0x9f
      }
      if (!okB1 || (b2 & 0xc0) !== 0x80) {
        throw new Error(`Invalid UTF-8 sequence at byte offset ${i}`)
      }
      i += 3
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= len) {
        throw new Error(`Truncated UTF-8 sequence at byte offset ${i}`)
      }
      const b1 = bytes[i + 1]
      const b2 = bytes[i + 2]
      const b3 = bytes[i + 3]
      let okB1 = b1 >= 0x80 && b1 <= 0xbf
      if (b0 === 0xf0) {
        okB1 = b1 >= 0x90 && b1 <= 0xbf
      } else if (b0 === 0xf4) {
        okB1 = b1 >= 0x80 && b1 <= 0x8f
      }
      if (!okB1 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        throw new Error(`Invalid UTF-8 sequence at byte offset ${i}`)
      }
      i += 4
    } else {
      throw new Error(`Invalid UTF-8 leading byte 0x${b0.toString(16)} at byte offset ${i}`)
    }
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8')
}

export function isDirSyncUnsupported(err) {
  return (
    err?.code === 'EINVAL' ||
    err?.code === 'EBADF' ||
    err?.code === 'EPERM' ||
    err?.code === 'EISDIR' ||
    err?.code === 'ENOSYS'
  )
}

export function isHardLinkUnsupported(err) {
  return (
    err?.code === 'EPERM' ||
    err?.code === 'EXDEV' ||
    err?.code === 'ENOSYS' ||
    err?.code === 'ENOTSUP' ||
    err?.code === 'EINVAL'
  )
}

export function sameFileIdentity(a, b) {
  if (!a || !b) return false
  if (a.ino !== 0 && b.ino !== 0) return a.dev === b.dev && a.ino === b.ino
  return a.size === b.size && a.mtimeMs === b.mtimeMs
}
