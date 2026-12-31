// Shortens one timer of the product while a test runs: the calls of `name` for exactly `ms` made from `caller` (a
// function or file name in the stack). Every other timer keeps its time. `used()` counts the shortened calls.
export function fastTimer(t, name, ms, fast, caller) {
  const real = globalThis[name]
  let used = 0
  const timer = (fn, delay, ...args) => {
    const hit = delay === ms && new Error().stack.includes(caller)
    if (hit) used++
    return real(fn, hit ? fast : delay, ...args)
  }
  // Keeps what hangs on the real one, such as its promise form.
  globalThis[name] = Object.setPrototypeOf(timer, real)
  t.after(() => {
    globalThis[name] = real
  })
  return () => used
}
