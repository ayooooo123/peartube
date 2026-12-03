// Standard Holepunch telemetry across Corestore, Hyperswarm, and HyperDHT.
import HypercoreStats from 'hypercore-stats'
import HyperswarmStats from 'hyperswarm-stats'
import HyperdhtStats from 'hyperdht-stats'

function safeCall (fn, fallback = null) {
  try {
    return fn()
  } catch (err) {
    return err ? fallback : fallback
  }
}

export function createTelemetry (ctx) {
  const coreStats = HypercoreStats.fromCorestore(ctx.storage.store)
  // Private overlay swarms do not expose the stock Hyperswarm/HyperDHT internals.
  const swarm = ctx.net.swarm
  const hasStockSwarm = Boolean(swarm && swarm.dht && typeof swarm.on === 'function')
  const swarmStats = hasStockSwarm ? new HyperswarmStats(swarm) : null
  const dhtStats = hasStockSwarm ? new HyperdhtStats(swarm.dht) : null

  function snapshot () {
    const core = safeCall(() => ({
      totalCores: coreStats.totalCores,
      fullyDownloadedCores: coreStats.totalFullyDownloadedCores,
      totalPeers: coreStats.getTotalPeers(),
      inflightBlocks: coreStats.getTotalInflightBlocks(),
      maxInflightBlocks: coreStats.getTotalMaxInflightBlocks(),
      avgRttMs: Math.round(coreStats.getAvgRoundTripTimeMs() || 0),
      hotswaps: coreStats.totalHotswaps,
      invalidData: coreStats.invalidData,
      invalidRequests: coreStats.invalidRequests
    }))
    const swarmView = swarmStats
      ? safeCall(() => ({
          peers: swarmStats.nrPeers,
          connections: swarmStats.nrConnections,
          connects: swarmStats.connects,
          retransmits: swarmStats.getRetransmitsAcrossAllStreams(),
          fastRecoveries: swarmStats.getFastRecoveriesAcrossAllStreams(),
          rtoCount: swarmStats.getRTOCountAcrossAllStreams(),
          avgCwnd: Math.round(swarmStats.getAvgCongestionWindow() || 0),
          avgMtu: Math.round(swarmStats.getAvgMTU() || 0)
        }))
      : null
    const dhtView = dhtStats
      ? safeCall(() => ({
          firewalled: Boolean(dhtStats.isFirewalled),
          nodes: dhtStats.nrNodes,
          punches: dhtStats.punches,
          relaying: dhtStats.relaying,
          udxPacketsDropped: dhtStats.udxPacketsDropped
        }))
      : null
    return { core, swarm: swarmView, dht: dhtView }
  }

  return {
    coreStats,
    swarmStats,
    dhtStats,
    snapshot
  }
}
