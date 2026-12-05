// Tracks fast-forward landed system/view cores per channel so relays can hand landings on.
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
      await dropLanding(rec.hex)
      await ctx.storage.store.purge(b4a.from(rec.hex, 'hex'), { force: true }).catch(() => {})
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
