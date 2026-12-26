import process from 'node:process'
import { monotonicNow } from '../src/external/catalog.js'

// The control line proves the harness ran before any reading is trusted.
console.log('control 1+1 =', 1 + 1)
console.log('typeof performance =', typeof performance)
console.log('typeof process.hrtime.bigint =', typeof process.hrtime?.bigint)

const t0 = monotonicNow()
const wall = Date.now()
let spins = 0
while (Date.now() - wall < 30) spins++
const t1 = monotonicNow()

console.log('monotonicNow() first =', t0)
console.log('advanced =', t1 - t0, 'ms over ~30 ms of real time')
console.log('same source as Date.now?', Math.abs(t1 - wall - 30) < 5 ? 'YES - wall clock' : 'no - monotonic')
