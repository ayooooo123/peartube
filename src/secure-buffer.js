// Guarded memory container for long-lived secret keys (vault master keys, seeds).
// Uses Holepunch's mprotect-native (guard pages, mlock, PROT_NONE at rest, zero on free)
// when the native addon loads, with a zeroed b4a fallback if the platform lacks a prebuild.
import b4a from 'b4a'
import sodium from 'sodium-native'
import mprotect from 'mprotect-native'

function asBuffer (view) {
  return b4a.from(view.buffer, view.byteOffset, view.byteLength)
}

export function createSecureSecret (source) {
  const bytes = b4a.isBuffer(source) ? source : b4a.from(source)
  const len = bytes.byteLength

  if (mprotect && typeof mprotect.alloc === 'function') {
    const guarded = mprotect.alloc(len)
    guarded.write(view => { view.set(bytes) })
    return {
      get byteLength () { return guarded.byteLength },
      get locked () { return guarded.locked },
      get guarded () { return true },
      get freed () { return guarded.freed },
      read (fn) {
        return guarded.read(view => fn(asBuffer(view)))
      },
      free () {
        if (!guarded.freed) guarded.free()
      }
    }
  }

  let raw = b4a.alloc(len)
  raw.set(bytes)
  return {
    get byteLength () { return raw ? raw.byteLength : 0 },
    get locked () { return false },
    get guarded () { return false },
    get freed () { return raw === null },
    read (fn) {
      if (!raw) throw new Error('Secure secret has been freed')
      return fn(raw)
    },
    free () {
      if (!raw) return
      sodium.sodium_memzero(raw)
      raw = null
    }
  }
}
