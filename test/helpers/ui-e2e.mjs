import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
    '1f15c4890000000d49444154789c6360f8ffff3f0005fe02fea7d6a4a40000000049454e44ae426082',
  'hex'
)

export function bytesFor(name, size = 200_000) {
  const out = Buffer.alloc(size)
  let block = createHash('sha256').update(name).digest()
  for (let i = 0; i < size; i += 32) {
    block.copy(out, i)
    block = createHash('sha256').update(block).digest()
  }
  return out
}

export function writeFlacTone(file, { artist, album, title, trackNo, hz, secs = 8 }) {
  execFileSync('ffmpeg', [
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=${hz}:sample_rate=44100:duration=${secs}`,
    '-metadata',
    'title=' + title,
    '-metadata',
    'artist=' + artist,
    '-metadata',
    'album=' + album,
    '-metadata',
    'track=' + String(trackNo),
    file
  ])
}

export function makeFlacBytes({ artist, album, title, trackNo, hz, secs = 30 }) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-e2e-flac-'))
  const file = join(dir, `0${trackNo}.flac`)
  try {
    writeFlacTone(file, { artist, album, title, trackNo, hz, secs })
    return readFileSync(file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function flacAlbum(dir, artist, album, tracks, secs = 8) {
  mkdirSync(dir, { recursive: true })
  tracks.forEach(([title, hz, file = title], i) => {
    writeFlacTone(join(dir, `0${i + 1} - ${file}.flac`), {
      artist,
      album,
      title,
      trackNo: i + 1,
      hz,
      secs
    })
  })
}

export async function setViewport(send, width, height, scheme) {
  await send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width < 600
  })
  if (scheme) {
    await send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: scheme }]
    })
  }
}

const KEY_DEFS = {
  Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Escape: { code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { code: 'Backspace', windowsVirtualKeyCode: 8 },
  ' ': { code: 'Space', windowsVirtualKeyCode: 32, text: ' ' }
}

export async function pressKey(send, key) {
  const def = KEY_DEFS[key] || { text: key, unmodifiedText: key }
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key, ...def })
  const up = { type: 'keyUp', key }
  if (def.code) up.code = def.code
  if (def.windowsVirtualKeyCode) up.windowsVirtualKeyCode = def.windowsVirtualKeyCode
  await send('Input.dispatchKeyEvent', up)
}
