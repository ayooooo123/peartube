// Fast-forward lands only on views stamped by the channel owner (makeIsTrusted); every other writer's
// nodes still go through apply here. A landing needs a connected peer that holds the owner's own
// system and view cores: the owner itself, or a node that landed on them before. A landing leaves
// those cores sparse here, so keep them whole and live: this node can then hand the landing on
// when the owner is unreachable, and never stalls on a block only the owner holds.
// Landings are held per channel. A channel that lands again on new keys closes its old cores. A sleeping
// channel keeps its landed cores open only until they are whole, so this node can still hand the landing
// on, then closes them; it reopens them when it wakes. An unfollowed channel has them purged.
// `landedCores` is the flat view of open sessions the relay seeds from and the node closes wholesale.
import b4a from 'b4a'

export function createLandingTracker(ctx, { isWorklet = false } = {}) {
  const landedCores = new Map() // core hex -> open session
  const landedByChannel = new Map() // channel hex -> Map<'system'|'view', { hex, held }>

  function heldElsewhere(hex, channelHex) {
    for (const [ch, recs] of landedByChannel) {
      if (ch === channelHex) continue
      for (const rec of recs.values()) if (rec.held && rec.hex === hex) return true
    }
    return false
  }

  function openLanding(hex, channelHex) {
    ctx.replication.registerKey(hex, `channel:${channelHex}`)
    // Phones and desktop worklets keep landed system/view cores sparse so large channels
    // and metadata mirrors never download wholesale onto client devices.
    if (isWorklet || landedCores.has(hex)) return
    const core = ctx.storage.store.get({ key: b4a.from(hex, 'hex') })
    ctx.replication.registerCore(core, `channel:${channelHex}`)
    landedCores.set(hex, core)
    core
      .ready()
      .then(() => core.download({ start: 0, end: -1 }))
      .catch(() => {})
  }

  function dropLanding(hex) {
    const core = landedCores.get(hex)
    if (!core) return
    landedCores.delete(hex)
    return core.close().catch(() => {})
  }

  function closeWhenWhole(hex) {
    const core = landedCores.get(hex)
    if (!core) return
    core
      .ready()
      .then(async () => {
        if (!(await core.has(0, core.length)))
          await core.download({ start: 0, end: core.length }).done()
      })
      .catch(() => {})
      .then(() => {
        if (landedCores.get(hex) === core && !heldElsewhere(hex, null)) dropLanding(hex)
      })
  }

  async function releaseLanding(channelHex, { purge = false } = {}) {
    const recs = landedByChannel.get(channelHex)
    if (!recs) return
    if (purge) landedByChannel.delete(channelHex)
    for (const rec of recs.values()) {
      rec.held = false
      if (heldElsewhere(rec.hex, channelHex)) continue
      if (!purge) {
        closeWhenWhole(rec.hex)
        continue
      }
      const key = b4a.from(rec.hex, 'hex')
      await ctx.replication
        .withCoreHeld(key, async () => {
          await dropLanding(rec.hex)
          await ctx.storage.store.purge(key, { force: true })
          ctx.net?.stopAnnouncing?.(rec.hex)
        })
        .catch(() => {})
    }
  }

  function mirrorLanding(changes, channelHex) {
    let recs = landedByChannel.get(channelHex)
    if (!recs) {
      recs = new Map()
      landedByChannel.set(channelHex, recs)
    }
    // an update means the channel is awake: a landing it let close while asleep follows the owner again
    for (const rec of recs.values()) {
      if (!rec.held) {
        rec.held = true
        openLanding(rec.hex, channelHex)
      }
    }
    for (const name of ['system', 'view']) {
      const c = changes?.get(name)
      if (!c?.to?.key || c.incremental) continue
      const hex = b4a.toString(c.to.key, 'hex')
      const prev = recs.get(name)
      if (prev?.hex === hex) continue
      openLanding(hex, channelHex)
      recs.set(name, { hex, held: true })
      if (prev && !heldElsewhere(prev.hex, channelHex)) dropLanding(prev.hex)
    }
  }

  async function close() {
    for (const c of landedCores.values()) await c.close().catch(() => {})
    landedCores.clear()
  }

  return { landedCores, mirrorLanding, releaseLanding, close }
}
