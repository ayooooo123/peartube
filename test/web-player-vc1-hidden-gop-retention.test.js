import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const LIB_RS = fs.readFileSync(path.join(ROOT, 'web/src/lib.rs'), 'utf8')
const UI_JS = fs.readFileSync(path.join(ROOT, 'src/ui.js'), 'utf8')

test('Hidden GOP stash supports dense short-GOP Blu-ray VC-1 windows without evicting active GOP', () => {
  const gopsMatch = LIB_RS.match(/pub const MAX_HIDDEN_GOPS:\s*usize\s*=\s*(\d+)/)
  assert.ok(gopsMatch, 'MAX_HIDDEN_GOPS constant defined')
  assert.ok(
    Number(gopsMatch[1]) >= 128,
    `MAX_HIDDEN_GOPS (${gopsMatch[1]}) must be >= 128 so 6.5s audio lookahead on 0.125-0.58s VC-1 GOPs never evicts the active GOP`
  )
})

test('Software mode retains active visible GOP into hide and avoids wiping stashed GOPs on hidden overflow', () => {
  const handleStart = LIB_RS.indexOf('fn handle_video_packet(&mut self, pkt: Packet)')
  const handleEnd = LIB_RS.indexOf('fn handle_audio_packet(&mut self, pkt: Packet)', handleStart)
  assert.ok(handleStart > 0 && handleEnd > handleStart, 'found handle_video_packet')
  const handleBody = LIB_RS.slice(handleStart, handleEnd)
  assert.match(
    handleBody,
    /self\.stash_visible_sw_gop_packet\(pkt\)/,
    'visible software decode retains active GOP (zero-clone move after send_packet) so mid-GOP hide never drops the tail'
  )

  const setHiddenStart = LIB_RS.indexOf('fn set_hidden(&mut self, hidden: bool)')
  const setHiddenEnd = LIB_RS.indexOf('fn skip_stale_hidden_replay_gops(&mut self)', setHiddenStart)
  assert.ok(setHiddenStart > 0 && setHiddenEnd > setHiddenStart, 'found set_hidden')
  const setHiddenBody = LIB_RS.slice(setHiddenStart, setHiddenEnd)
  assert.doesNotMatch(
    setHiddenBody.slice(
      0,
      setHiddenBody.indexOf('if self.video_mode == VideoOutputMode::WebCodecs')
    ),
    /self\.hidden_gops\.clear\(\)/,
    'set_hidden(true) must NOT wipe the active visible GOP already stored in hidden_gops'
  )
  assert.match(
    setHiddenBody,
    /if\s+self\.video_mode\s*==\s*VideoOutputMode::Software\s*&&\s*!self\.hidden_skipped_video/,
    'set_hidden(false) skips redundant decoder flush/replay when no video packets were skipped while hidden'
  )

  const convStart = LIB_RS.indexOf('fn convert_and_push_video(')
  const convEnd = LIB_RS.indexOf('fn handle_video_packet(', convStart)
  assert.ok(convStart > 0 && convEnd > convStart, 'found convert_and_push_video')
  assert.match(
    LIB_RS.slice(convStart, convEnd),
    /self\.replaying_hidden_gop\s*&&\s*self\.last_emitted_video_pts\.is_some_and/,
    'convert_and_push_video suppresses already-emitted pre-hide frames during active-GOP tail replay'
  )
})

test('resyncOnReturn still clears hidden state immediately when returnSyncPending is already in flight', () => {
  const start = UI_JS.indexOf('function resyncOnReturn (fromHidden = false)')
  const end = UI_JS.indexOf("addEventListener('visibilitychange'", start)
  assert.ok(start > 0 && end > start, 'found resyncOnReturn in src/ui.js')
  const body = UI_JS.slice(start, end)
  assert.match(
    body,
    /if\s*\(p\.returnSyncPending\)\s*\{\s*if\s*\(wasHidden\)\s*p\.syncWorkerClock\?\.\(audio,\s*true\)\s*return\s*\}/,
    'resyncOnReturn notifies worker hidden=false immediately even if an earlier focus returnSync is in flight'
  )
})
