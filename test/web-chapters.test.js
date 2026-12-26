// The web player's chapters come from the WASM engine's manifest (the normal playback path for library files).
// This test opens a small Matroska file with container chapters in the shipped engine, then runs the page's own
// chapter code on that manifest.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import b4a from 'b4a'
import { page } from '../src/ui.js'
import { encodeId, encodeUint, encodeVintSize } from '../src/virtual-webm.js'

const el = (id, payload) => b4a.concat([encodeId(id), encodeVintSize(payload.byteLength), payload])
const str = (s) => b4a.from(s, 'utf8')
function f64(v) {
  const b = b4a.alloc(8)
  new DataView(b.buffer, b.byteOffset, 8).setFloat64(0, v)
  return b
}
const NS = 1_000_000_000

// 10 s, one VP8 track, three chapters: 0-4 s with a stored end, 6 s with no end, 8 s with no end.
function chapteredMkv() {
  const ebml = el(
    0x1a45dfa3,
    b4a.concat([el(0x4286, encodeUint(1)), el(0x4282, str('matroska')), el(0x4287, encodeUint(4))])
  )
  const info = el(
    0x1549a966,
    b4a.concat([el(0x2ad7b1, encodeUint(1_000_000)), el(0x4489, f64(10_000))])
  )
  const video = el(0xe0, b4a.concat([el(0xb0, encodeUint(16)), el(0xba, encodeUint(16))]))
  const track = el(
    0xae,
    b4a.concat([
      el(0xd7, encodeUint(1)),
      el(0x73c5, encodeUint(1)),
      el(0x83, encodeUint(1)),
      el(0x86, str('V_VP8')),
      video
    ])
  )
  const atom = (uid, start, end, title) =>
    el(
      0xb6,
      b4a.concat([
        el(0x73c4, encodeUint(uid)),
        el(0x91, encodeUint(start * NS)),
        ...(end ? [el(0x92, encodeUint(end * NS))] : []),
        el(0x80, el(0x85, str(title)))
      ])
    )
  const chapters = el(
    0x1043a770,
    el(
      0x45b9,
      b4a.concat([atom(1, 0, 4, 'Opening'), atom(2, 6, 0, 'Middle'), atom(3, 8, 0, 'Finale')])
    )
  )
  const frame = b4a.from([0x9d, 0x01, 0x2a, 0x10, 0x00, 0x10, 0x00])
  const block = el(
    0xa3,
    b4a.concat([b4a.from([0x81, 0x00, 0x00, 0x80]), b4a.from([0x10, 0x02, 0x00]), frame])
  )
  const cluster = el(0x1f43b675, b4a.concat([el(0xe7, encodeUint(0)), block]))
  const segment = el(0x18538067, b4a.concat([info, el(0x1654ae6b, track), chapters, cluster]))
  return b4a.concat([ebml, segment])
}

async function openInEngine(bytes, ext) {
  let wasm = null
  const env = {
    host_stream_len: () => BigInt(bytes.byteLength),
    host_read_at: (offBig, dst, len) => {
      const off = Number(offBig)
      const n = Math.max(0, Math.min(len, bytes.byteLength - off))
      new Uint8Array(wasm.memory.buffer, dst, n).set(bytes.subarray(off, off + n))
      return n
    }
  }
  const bin = readFileSync(new URL('../web/assets/peartube_web.wasm', import.meta.url))
  wasm = (await WebAssembly.instantiate(bin, { env })).instance.exports
  wasm.pt_abi_json()
  const extBytes = str(ext)
  const ptr = wasm.pt_alloc(extBytes.byteLength) >>> 0
  new Uint8Array(wasm.memory.buffer, ptr, extBytes.byteLength).set(extBytes)
  const rc = wasm.pt_open(ptr, extBytes.byteLength)
  wasm.pt_free(ptr, extBytes.byteLength)
  const json = new Uint8Array(
    wasm.memory.buffer,
    wasm.pt_json_ptr() >>> 0,
    wasm.pt_json_len() >>> 0
  )
  return { rc, manifest: JSON.parse(b4a.toString(b4a.from(json), 'utf8')) }
}

function pageChapterNav() {
  const begin = page.indexOf('// chapter-nav:begin')
  const end = page.indexOf('// chapter-nav:end')
  const skipRes = page
    .split('\n')
    .filter((line) => /^const SKIP_(INTRO|RECAP|CREDITS)_RE = /.test(line))
  const out = {}
  vm.runInNewContext(
    skipRes.join('\n') +
      '\n' +
      page.slice(begin, end) +
      '\nObject.assign(globalThis.out, { chapterList, currentChapterIndex })',
    { out }
  )
  return out
}

test('a chaptered library file opened in the web engine gives the player its container chapters', async () => {
  const { rc, manifest } = await openInEngine(chapteredMkv(), 'mkv')
  assert.ok(rc >= 0, 'the engine opens the file: ' + (manifest.error || ''))
  assert.ok(Array.isArray(manifest.chapters), 'the manifest lists chapters')
  assert.deepEqual(
    manifest.chapters.map((c) => [c.title, c.start, c.end]),
    [
      ['Opening', 0, 4],
      ['Middle', 6, null],
      ['Finale', 8, null]
    ]
  )
  const { chapterList, currentChapterIndex } = pageChapterNav()
  const list = chapterList(manifest.chapters, manifest.duration)
  assert.deepEqual(
    JSON.parse(JSON.stringify(list.map((c) => [c.title, c.start, c.end]))),
    [
      ['Opening', 0, 4],
      ['Middle', 6, 8],
      ['Finale', 8, 10]
    ],
    'the stored end stays; missing ends come from the next start and the duration'
  )
  assert.equal(currentChapterIndex(list, 5), -1, '4-6 s is uncovered')
})
