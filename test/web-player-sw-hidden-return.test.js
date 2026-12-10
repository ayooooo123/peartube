import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const LIB_RS = fs.readFileSync(path.join(ROOT, 'web/src/lib.rs'), 'utf8')
const ABI_RS = fs.readFileSync(path.join(ROOT, 'web/src/abi.rs'), 'utf8')
const CTRL_RS = fs.readFileSync(path.join(ROOT, 'web/src/controller.rs'), 'utf8')
const UI_JS = fs.readFileSync(path.join(ROOT, 'src/ui.js'), 'utf8')

test('Software hidden return replays stashed GOPs incrementally instead of blocking inside set_hidden', () => {
  const start = LIB_RS.indexOf('fn set_hidden(&mut self, hidden: bool)')
  const end = LIB_RS.indexOf('fn skip_stale_hidden_replay_gops(&mut self)', start)
  assert.ok(start > 0 && end > start, 'found set_hidden body in web/src/lib.rs')
  const body = LIB_RS.slice(start, end)

  assert.doesNotMatch(
    body,
    /for\s+pkt\s+in\s+hidden\.into_iter\(\)\.flatten\(\)\s*\{\s*self\.handle_video_packet\(pkt\)/,
    'set_hidden must NOT decode all stashed software GOPs synchronously in one blocking call'
  )
  assert.match(
    body,
    /self\.hidden_replay_pkts\.push_back\(pkt\)/,
    'set_hidden enqueues stashed software packets into hidden_replay_pkts for incremental pt_step drain'
  )
  assert.match(
    body,
    /self\.controller\.hidden_replay_pending\s*=\s*self\.replaying_hidden_gop/,
    'set_hidden arms controller.hidden_replay_pending so buffered_ahead paces replay'
  )
  assert.match(
    body,
    /let\s+pending\s*=\s*std::mem::take\(&mut\s+self\.hidden_replay_pkts\)/,
    're-hiding during replay preserves complete future GOPs instead of dropping already-demuxed keyframes'
  )
})

test('run_step_inner drains hidden_replay_pkts before EOF with STEP_YIELD cap and pt_step_fast bypasses block yield', () => {
  const stepStart = ABI_RS.indexOf('fn run_step_inner(')
  const stepEnd = ABI_RS.indexOf('pub extern "C" fn pt_step()', stepStart)
  assert.ok(stepStart > 0 && stepEnd > stepStart, 'found run_step_inner in web/src/abi.rs')
  const stepBody = ABI_RS.slice(stepStart, stepEnd)

  const replayIdx = stepBody.indexOf('!sess.hidden_replay_pkts.is_empty()')
  const eofIdx = stepBody.indexOf('if sess.demux_eof {')
  assert.ok(replayIdx > 0 && eofIdx > replayIdx, 'hidden_replay_pkts drains before demux_eof flush')
  assert.match(stepBody, /MAX_HIDDEN_REPLAY_PER_STEP/, 'pre-clock hidden replay is capped per step')
  assert.match(
    stepBody,
    /if\s+sess\.demux_eof\s*&&\s*sess\.hidden_replay_pkts\.is_empty\(\)\s*\{\s*STEP_EOF\s*\}/,
    'bounded hidden replay yield never emits premature STEP_EOF while hidden_replay_pkts remain'
  )

  const fastStart = ABI_RS.indexOf('pub extern "C" fn pt_step_fast(')
  const fastEnd = ABI_RS.indexOf('st.step_slot = StepSlot', fastStart)
  assert.ok(fastStart > 0 && fastEnd > fastStart, 'found pt_step_fast in web/src/abi.rs')
  const fastBody = ABI_RS.slice(fastStart, fastEnd)
  assert.match(
    fastBody,
    /!s\.hidden_replay_pkts\.is_empty\(\)/,
    'pt_step_fast treats in-RAM hidden_replay_pkts as queued so it never yields on network blocks'
  )
})

test('controller paces hidden replay while audio cushion holds and resyncOnReturn resets lastDrawWall', () => {
  assert.match(
    CTRL_RS,
    /else\s+if\s+self\.hidden_replay_pending\s*\{\s*2\.0\s*\}/,
    'PlayerController::buffered_ahead lowers audio target to 2.0s during hidden_replay_pending'
  )
  const resyncStart = UI_JS.indexOf('function resyncOnReturn (fromHidden = false)')
  const resyncEnd = UI_JS.indexOf('addEventListener(\'visibilitychange\'', resyncStart)
  assert.ok(resyncStart > 0 && resyncEnd > resyncStart, 'found resyncOnReturn in src/ui.js')
  const resyncBody = UI_JS.slice(resyncStart, resyncEnd)
  assert.match(
    resyncBody,
    /if\s*\(wasHidden\)\s*p\.lastDrawWall\s*=\s*p\.lastTickWall/,
    'resyncOnReturn refreshes lastDrawWall on hidden/occluded return so Buffering... does not flash immediately'
  )
})
