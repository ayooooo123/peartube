import { logger } from '#logger'

// Logical holds outlive discovery sessions. Retiring sessions still occupy capacity.
export function channelSlots(swarm, capacity = 8, deadline = 3000) {
  const held = new Map()
  const retiring = new Set()
  let paused = false
  let closed = false
  let clock = 0
  async function destroySession(session) {
    try {
      await session.destroy()
    } catch (err) {
      logger.warn('Channel discovery retirement failed:', err?.message || err)
    }
  }
  function retire(slot) {
    const session = slot.session
    if (!session) return
    slot.session = null
    const done = destroySession(session)
      .then(() => {
        retiring.delete(done)
        balance()
      })
      .catch((err) => logger.warn('Channel discovery rebalance failed:', err?.message || err))
    retiring.add(done)
  }
  function balance() {
    if (closed || paused) return
    const ordered = [...held.values()].sort(
      (a, b) => b.pins - a.pins || b.score - a.score || a.turn - b.turn,
    )
    for (const slot of ordered.slice(capacity)) retire(slot)
    let free = capacity - retiring.size
    for (const slot of ordered) if (slot.session) free--
    for (const slot of ordered.slice(0, capacity)) {
      if (!free) break
      if (!slot.session) {
        slot.session = swarm.join(slot.topic, { server: true, client: true })
        free--
      }
    }
  }
  const timer = setInterval(() => {
    if (paused) return
    for (const slot of held.values())
      if (slot.session && !slot.pins) {
        slot.score = Math.max(0, slot.score - 1)
        slot.turn = ++clock
      }
    balance()
  }, 60000)
  timer.unref?.()
  async function suspend() {
    paused = true
    for (const slot of held.values()) retire(slot)
    let timeout
    try {
      await Promise.race([
        Promise.all(retiring),
        new Promise((resolve) => {
          timeout = setTimeout(resolve, deadline)
        }),
      ])
    } finally {
      clearTimeout(timeout)
    }
  }
  return {
    hold(key, topic, pin) {
      if (closed) throw new Error('closed discovery')
      let slot = held.get(key)
      if (!slot) {
        slot = { topic, pins: 0, refs: 0, score: 0, turn: ++clock, session: null }
        held.set(key, slot)
      }
      slot.refs++
      if (pin) slot.pins++
      balance()
      let live = true
      return {
        async refresh(promote = true) {
          if (!live || closed || paused) return
          if (promote) {
            slot.score++
            balance()
          }
          await slot.session?.refresh()
        },
        async destroy() {
          if (!live) return
          live = false
          if (pin) slot.pins--
          if (!--slot.refs) {
            held.delete(key)
            retire(slot)
          }
          balance()
        },
      }
    },
    allows(key) {
      return !closed && (!held.has(key) || Boolean(held.get(key).session))
    },
    suspend,
    resume() {
      paused = false
      balance()
    },
    async close() {
      closed = true
      clearInterval(timer)
      await suspend()
      held.clear()
    },
  }
}
