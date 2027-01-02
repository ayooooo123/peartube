import { spawn } from 'node:child_process'
import b4a from 'b4a'
import { logger } from '#logger'
import { MAX_ART_BYTES } from './meta-wire.js'
import { asBuffer, encodeThumbHash, sniffArtHeader } from './meta-image.js'

export const ART_TIERS = Object.freeze({
  poster: Object.freeze({ w: 300, h: 450, q: 80 }),
  cover: Object.freeze({ w: 500, h: 500, q: 82 }),
  backdrop: Object.freeze({ w: 1280, h: 720, q: 78 })
})

function thumbDims(width, height) {
  const scale = Math.min(1, 32 / Math.max(width, height))
  return {
    tw: Math.max(1, Math.round(width * scale)),
    th: Math.max(1, Math.round(height * scale))
  }
}

function killChild(child) {
  try {
    child.kill('SIGKILL')
  } catch (err) {
    logger.debug('ffmpeg kill skipped:', err?.message || err)
  }
}

function runFfmpeg(bin, args, input, { timeoutMs, maxBytes }) {
  if (timeoutMs <= 0) return Promise.reject(new Error('ffmpeg timed out'))
  return new Promise((resolve, reject) => {
    let settled = false
    const chunks = []
    let total = 0
    const child = spawn(bin, args, { shell: false, stdio: ['pipe', 'pipe', 'ignore'] })
    const done = (err, out) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(out)
    }
    const timer = setTimeout(() => {
      killChild(child)
      done(new Error('ffmpeg timed out'))
    }, timeoutMs)
    timer.unref?.()

    child.once('error', (err) => done(err))
    child.stdin.on('error', (err) => {
      logger.debug('ffmpeg stdin error:', err?.message || err)
    })
    child.stdout.on('data', (chunk) => {
      total += chunk.byteLength
      if (total > maxBytes) {
        killChild(child)
        done(new Error(`ffmpeg output exceeds ${maxBytes} bytes`))
        return
      }
      chunks.push(chunk)
    })
    child.once('close', (code) => {
      if (code === 0) done(null, b4a.concat(chunks))
      else done(new Error(`ffmpeg exited with code ${code}`))
    })
    child.stdin.end(input)
  })
}

export async function transcodeArtAndThumbHash(bytes, opts = {}) {
  const {
    tier = 'poster',
    ffmpegBin = process.env.PEARTUBE_FFMPEG_BIN || 'ffmpeg',
    timeoutMs = 15_000
  } = opts
  const buf = asBuffer(bytes)
  const sniffed = sniffArtHeader(buf)
  if (!sniffed) throw new Error('Invalid or oversized artwork bytes')

  const spec = Object.hasOwn(ART_TIERS, tier) ? ART_TIERS[tier] : ART_TIERS.poster
  const deadline = Date.now() + Math.max(100, Number(timeoutMs) || 15_000)
  const fallback = () => ({
    bytes: buf,
    mime: sniffed.mime,
    width: sniffed.width,
    height: sniffed.height,
    thumbHash: b4a.alloc(0),
    transcoded: false
  })

  try {
    const webpBytes = await runFfmpeg(
      ffmpegBin,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        'pipe:0',
        '-frames:v',
        '1',
        '-vf',
        `scale=${spec.w}:${spec.h}:force_original_aspect_ratio=decrease`,
        '-c:v',
        'libwebp',
        '-q:v',
        String(spec.q),
        '-f',
        'webp',
        'pipe:1'
      ],
      buf,
      { timeoutMs: deadline - Date.now(), maxBytes: MAX_ART_BYTES }
    )
    const outInfo = sniffArtHeader(webpBytes)
    if (!outInfo || outInfo.mime !== 'image/webp') return fallback()

    const { tw, th } = thumbDims(sniffed.width, sniffed.height)
    const expectedRgba = tw * th * 4
    const rgba = await runFfmpeg(
      ffmpegBin,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        'pipe:0',
        '-frames:v',
        '1',
        '-vf',
        `scale=${tw}:${th}`,
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgba',
        'pipe:1'
      ],
      buf,
      { timeoutMs: deadline - Date.now(), maxBytes: expectedRgba }
    )
    if (rgba.byteLength !== expectedRgba) return fallback()

    return {
      bytes: webpBytes,
      mime: outInfo.mime,
      width: outInfo.width,
      height: outInfo.height,
      thumbHash: encodeThumbHash(tw, th, rgba),
      transcoded: true
    }
  } catch (err) {
    logger.debug('art transcode fallback:', err?.message || err)
    return fallback()
  }
}
