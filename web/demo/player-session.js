import { createDemoPlayer as createCoreDemoPlayer } from '../assets/player-session.js'
import { createTelemetryTracker } from './telemetry.js'

export function createDemoPlayer(opts) {
  return createCoreDemoPlayer({ ...opts, telemetry: createTelemetryTracker(opts.callbacks?.onTelemetry) })
}
