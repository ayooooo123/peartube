// Shared in-process ubit addon registration so BareKit worklets can register
// `peartube-ubit-bare` without importing relay-only `src/identify.js`.
let registeredUbitAddon = null

export function registerUbitAddon (mod) {
  const resolved = mod?.info || mod?.download ? mod : mod?.default
  if (resolved && (typeof resolved.info === 'function' || typeof resolved.download === 'function')) {
    registeredUbitAddon = resolved
  }
}

export function getRegisteredUbitAddon () {
  return registeredUbitAddon
}
