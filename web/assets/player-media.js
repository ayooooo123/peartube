// Shared media formatting, chapter boundaries, WebGL/2D video renderer, subtitles & video queue.

const CODEC_LABELS = {
  h264: 'H.264', hevc: 'HEVC', h265: 'HEVC', av1: 'AV1', vp9: 'VP9', vp8: 'VP8',
  mpeg4: 'MPEG-4', mpeg4video: 'MPEG-4', mpeg2video: 'MPEG-2', vc1: 'VC-1', wmv3: 'WMV3',
  eac3: 'E-AC-3', ac3: 'AC-3', truehd: 'TrueHD', mlp: 'MLP', dts: 'DTS', aac: 'AAC',
  opus: 'Opus', flac: 'FLAC', mp3: 'MP3', vorbis: 'Vorbis',
  pcm_bluray: 'LPCM (BD)', pcm_dvd: 'LPCM (DVD)', pcm_s16le: 'PCM',
  hdmv_pgs_subtitle: 'PGS', pgs: 'PGS', dvd_subtitle: 'VobSub', dvdsub: 'VobSub',
  dvb_subtitle: 'DVB', subrip: 'SRT', srt: 'SRT', ass: 'ASS', ssa: 'SSA',
  webvtt: 'WebVTT', mov_text: 'tx3g'
}

export function formatCodec(id) {
  return id ? CODEC_LABELS[String(id).toLowerCase()] || String(id).toUpperCase() : ''
}

export function formatClock(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0
  const t = Math.floor(sec), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = String(t % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

export function formatChannels(ch) {
  return ch === 1 ? 'Mono' : ch === 2 ? 'Stereo' : ch === 6 ? '5.1' : ch === 8 ? '7.1' : ch ? `${ch}ch` : ''
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function languageName(code) {
  if (!code || code === 'und') return ''
  try {
    return new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' }).of(code) || code
  } catch (err) {
    console.debug('languageName fallback:', err)
    return code
  }
}

export function formatTrackOption(track, idx, kind) {
  const fallback = kind === 'audio' ? `Audio ${idx + 1}` : `Subtitle ${idx + 1}`
  const title = String(track.title || track.name || '').trim()
  const lang = languageName(track.language) || (!title ? fallback : '')
  return [title, lang, kind === 'audio' ? formatChannels(track.channels) : '', formatCodec(track.codec)]
    .filter(Boolean)
    .join(' · ')
}

export function validateMediaUrl(raw, baseHref) {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return { ok: false, error: 'Enter a media URL.' }
  let parsed
  try {
    parsed = new URL(trimmed, baseHref)
  } catch (err) {
    console.debug('validateMediaUrl parse:', err)
    return { ok: false, error: 'Invalid media URL.' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `Unsupported URL scheme (${parsed.protocol}). Only http:// and https:// URLs are allowed.` }
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && baseHref) {
    try {
      if (parsed.origin !== new URL(baseHref).origin) {
        return { ok: false, error: 'Relative media paths must resolve to the same origin.' }
      }
    } catch (err) {
      console.debug('validateMediaUrl base:', err)
      return { ok: false, error: 'Invalid base origin for relative URL.' }
    }
  }
  return { ok: true, href: parsed.href }
}

export function formatColorSignal(vc) {
  if (!vc || typeof vc !== 'object') return 'SDR'
  const tr = String(vc.transfer || '').toLowerCase()
  const pr = String(vc.primaries || '').toLowerCase()
  if (vc.dovi || vc.dolbyVision) return 'Dolby Vision'
  if (tr === 'pq' || tr === 'smpte2084') return 'HDR10 (PQ)'
  if (tr === 'hlg' || tr === 'arib-std-b67') return 'HLG'
  return pr === 'bt2020' ? 'BT.2020' : 'SDR'
}

export function chapterList(chapters, durSec) {
  const raw = []
  for (const ch of Array.isArray(chapters) ? chapters : []) {
    if (!ch || typeof ch !== 'object') continue
    const start = Number(ch.start ?? ch.startSec ?? ch.start_sec)
    if (!Number.isFinite(start) || start < 0 || (durSec > 0 && start >= durSec)) continue
    raw.push({ title: String(ch.title || ch.name || '').trim(), start, end: Number(ch.end ?? ch.endSec ?? ch.end_sec) })
  }
  raw.sort((a, b) => a.start - b.start)
  const kept = raw.filter((ch, i) => i === 0 || ch.start > raw[i - 1].start)
  const out = []
  for (let i = 0; i < kept.length; i++) {
    const ch = kept[i]
    const limit = Math.min(i + 1 < kept.length ? kept[i + 1].start : Infinity, durSec > 0 ? durSec : Infinity)
    const end = Number.isFinite(ch.end) && ch.end > ch.start ? Math.min(ch.end, limit) : limit
    if (!(end > ch.start)) continue
    out.push({ index: out.length, title: ch.title || `Chapter ${out.length + 1}`, start: ch.start, end })
  }
  return out
}

export function chapterGaps(list, durSec) {
  if (!(durSec > 0) || list.length < 2) return []
  const at = []
  for (let i = 0; i < list.length; i++) {
    const ch = list[i]
    if (ch.start > 0) at.push(ch.start / durSec)
    const next = list[i + 1]
    if (ch.end < durSec && (!next || ch.end < next.start)) at.push(ch.end / durSec)
  }
  return at
}

export function fileExt(nameOrUrl) {
  const clean = String(nameOrUrl || '').split('?')[0].split('#')[0]
  const dot = clean.lastIndexOf('.')
  if (dot < 0) return ''
  const ext = clean.slice(dot + 1).toLowerCase()
  return ext.length <= 5 ? ext : ''
}

export function glCoreKit() {
  const VERT_SRC =
    'precision highp float;attribute vec2 a_pos;varying vec2 v_uv;uniform vec4 u_crop;' +
    'void main(){vec2 uv=vec2(a_pos.x*0.5+0.5,0.5-a_pos.y*0.5);v_uv=mix(u_crop.xy,u_crop.zw,uv);gl_Position=vec4(a_pos,0.0,1.0);}'
  const FRAG_BODY =
    'varying vec2 v_uv;uniform int u_mode;uniform int u_matrix;uniform int u_full;' +
    'uniform sampler2D u_y;uniform sampler2D u_u;uniform sampler2D u_v;' +
    'void main(){if(u_mode==1){gl_FragColor=vec4(texture2D(u_y,v_uv).rgb,1.0);return;}' +
    'float y=texture2D(u_y,v_uv).r;float u=texture2D(u_u,v_uv).r-(128.0/255.0);float v=texture2D(u_v,v_uv).r-(128.0/255.0);' +
    'if(u_full==0){y=(y-(16.0/255.0))*(255.0/219.0);u*=255.0/224.0;v*=255.0/224.0;}vec3 rgb;' +
    'if(u_matrix==1){rgb=vec3(y+1.402*v,y-0.34413629*u-0.71413629*v,y+1.772*u);}' +
    'else if(u_matrix==2){rgb=vec3(y+1.4746*v,y-0.16455313*u-0.57135313*v,y+1.8814*u);}' +
    'else{rgb=vec3(y+1.5748*v,y-0.18732427*u-0.46812427*v,y+1.8556*u);}' +
    'gl_FragColor=vec4(clamp(rgb,0.0,1.0),1.0);}'

  function yuv420pToRgba({ src, width, height, matrix = 0, fullRange = false, dst }) {
    const cw = (width + 1) >> 1, ch = (height + 1) >> 1, yLen = width * height, cLen = cw * ch
    if (src.byteLength < yLen + cLen * 2 || dst.byteLength < yLen * 4) return false
    const c = matrix === 1 ? [1.402, 0.34413629, 0.71413629, 1.772] : matrix === 2 ? [1.4746, 0.16455313, 0.57135313, 1.8814] : [1.5748, 0.18732427, 0.46812427, 1.8556]
    const yScale = fullRange ? 1 : 255 / 219, cScale = fullRange ? 1 : 255 / 224, yOff = fullRange ? 0 : 16
    const uBase = yLen, vBase = yLen + cLen
    const clamp = (v) => (v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v))
    for (let row = 0; row < height; row++) {
      const yRow = row * width, cRow = (row >> 1) * cw
      for (let col = 0; col < width; col++) {
        const y = (src[yRow + col] - yOff) * yScale, ci = cRow + (col >> 1)
        const u = (src[uBase + ci] - 128) * cScale, v = (src[vBase + ci] - 128) * cScale, out = (yRow + col) * 4
        dst[out] = clamp(y + c[0] * v)
        dst[out + 1] = clamp(y - c[1] * u - c[2] * v)
        dst[out + 2] = clamp(y + c[3] * u)
        dst[out + 3] = 255
      }
    }
    return true
  }

  function initGlContext(glCanvas) {
    const opts = { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false }
    const gl = glCanvas.getContext('webgl2', opts) || glCanvas.getContext('webgl', opts)
    if (!gl) return { status: 'unavailable' }
    if (gl.isContextLost?.()) return { status: 'lost' }
    const isGl2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext
    const compile = (type, src) => {
      const sh = gl.createShader(type)
      if (!sh) return null
      gl.shaderSource(sh, src)
      gl.compileShader(sh)
      if (gl.getShaderParameter && !gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        gl.deleteShader(sh)
        return null
      }
      return sh
    }
    const vs = compile(gl.VERTEX_SHADER, VERT_SRC)
    const highPrec = gl.getShaderPrecisionFormat?.(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT)?.precision
    const fs = compile(gl.FRAGMENT_SHADER, (highPrec ? 'precision highp float;' : 'precision mediump float;') + FRAG_BODY)
    const prog = vs && fs ? gl.createProgram() : null
    if (!vs || !fs || !prog) return { status: gl.isContextLost?.() ? 'lost' : 'unavailable' }
    gl.attachShader(prog, vs)
    gl.attachShader(prog, fs)
    gl.linkProgram(prog)
    if (gl.getProgramParameter && !gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      return { status: gl.isContextLost?.() ? 'lost' : 'unavailable' }
    }
    gl.useProgram(prog)
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
    const posLoc = gl.getAttribLocation(prog, 'a_pos')
    gl.enableVertexAttribArray(posLoc)
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    const mkTex = (unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit)
      const tex = gl.createTexture()
      gl.bindTexture(gl.TEXTURE_2D, tex)
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) {
        gl.texParameteri(gl.TEXTURE_2D, k, v)
      }
      return tex
    }
    const [texY, texU, texV] = [0, 1, 2].map(mkTex)
    ;['u_y', 'u_u', 'u_v'].forEach((n, i) => gl.uniform1i(gl.getUniformLocation(prog, n), i))
    const [modeLoc, matrixLoc, fullLoc, cropLoc] = ['u_mode', 'u_matrix', 'u_full', 'u_crop'].map((n) => gl.getUniformLocation(prog, n))
    gl.uniform1i(modeLoc, 0); gl.uniform1i(matrixLoc, 0); gl.uniform1i(fullLoc, 0); gl.uniform4f(cropLoc, 0, 0, 1, 1)
    return {
      status: 'ready',
      state: {
        gl, canvas: glCanvas, isGl2, texY, texU, texV,
        texInternalFmt: isGl2 ? gl.R8 : gl.LUMINANCE, texFmt: isGl2 ? gl.RED : gl.LUMINANCE,
        modeLoc, matrixLoc, fullLoc, cropLoc, mode: 0, matrix: 0, full: 0, cs: 'srgb', w: 0, h: 0
      }
    }
  }

  function drawVideoFrameOn(targets, r, f, meta) {
    const { glCanvas, canvas2d, ctx2d, imgCache } = targets
    const { videoCrop, videoColor } = meta || {}
    const fw = f.hwFrame ? f.w || f.hwFrame.displayWidth || f.hwFrame.codedWidth || 0 : f.w
    const fh = f.hwFrame ? f.h || f.hwFrame.displayHeight || f.hwFrame.codedHeight || 0 : f.h
    if (fw <= 0 || fh <= 0) return false
    const crop = videoCrop && videoCrop.w > 0 && videoCrop.cw === fw && videoCrop.ch === fh ? videoCrop : null
    const ow = crop ? crop.w : fw, oh = crop ? crop.h : fh
    if (r) {
      if (glCanvas.style.display !== 'block') { glCanvas.style.display = 'block'; canvas2d.style.display = 'none' }
      const { gl } = r
      const prim = f.hwFrame ? f.hwFrame.colorSpace?.primaries || videoColor?.primaries || '' : ''
      const targetCs = prim === 'bt2020' || prim === 'smpte432' ? 'display-p3' : 'srgb'
      if (r.cs !== targetCs) {
        r.cs = targetCs
        try {
          if ('drawingBufferColorSpace' in gl) gl.drawingBufferColorSpace = targetCs
          if ('unpackColorSpace' in gl) gl.unpackColorSpace = targetCs
        } catch (err) {
          console.debug('gl colorSpace ignored:', err)
        }
      }
      const nextMode = f.hwFrame ? 1 : 0, modeChanged = r.mode !== nextMode
      if (modeChanged) { r.mode = nextMode; gl.uniform1i(r.modeLoc, nextMode) }
      const resized = r.w !== ow || r.h !== oh || modeChanged
      if (r.w !== ow || r.h !== oh) { r.w = ow; r.h = oh; glCanvas.width = ow; glCanvas.height = oh; gl.viewport(0, 0, ow, oh) }
      gl.uniform4f(r.cropLoc, crop ? crop.x / fw : 0, crop ? crop.y / fh : 0, crop ? (crop.x + crop.w) / fw : 1, crop ? (crop.y + crop.h) / fh : 1)
      if (f.hwFrame) {
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, r.texY)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, f.hwFrame)
      } else {
        const nextMat = typeof f.matrix === 'number' ? f.matrix : videoColor?.matrix || 0
        const nextFull = (typeof f.full === 'boolean' ? f.full : Boolean(videoColor?.fullRange)) ? 1 : 0
        if (r.matrix !== nextMat) { r.matrix = nextMat; gl.uniform1i(r.matrixLoc, nextMat) }
        if (r.full !== nextFull) { r.full = nextFull; gl.uniform1i(r.fullLoc, nextFull) }
        const cw = (f.w + 1) >> 1, ch = (f.h + 1) >> 1, u8 = new Uint8Array(f.buf, 0, f.byteLen || f.buf.byteLength)
        const yLen = f.w * f.h, cLen = cw * ch, intFmt = r.texInternalFmt ?? gl.LUMINANCE, fmt = r.texFmt ?? gl.LUMINANCE
        const up = (unit, tex, tw, th, data) => {
          gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex)
          if (resized) gl.texImage2D(gl.TEXTURE_2D, 0, intFmt, tw, th, 0, fmt, gl.UNSIGNED_BYTE, data)
          else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, tw, th, fmt, gl.UNSIGNED_BYTE, data)
        }
        up(0, r.texY, f.w, f.h, u8.subarray(0, yLen))
        up(1, r.texU, cw, ch, u8.subarray(yLen, yLen + cLen))
        up(2, r.texV, cw, ch, u8.subarray(yLen + cLen, yLen + cLen * 2))
      }
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      return true
    }
    if (!ctx2d) return false
    if (canvas2d.style.display !== 'block') { canvas2d.style.display = 'block'; glCanvas.style.display = 'none' }
    if (f.hwFrame) {
      if (canvas2d.width !== ow || canvas2d.height !== oh) { canvas2d.width = ow; canvas2d.height = oh }
      ctx2d.drawImage(f.hwFrame, crop ? crop.x : 0, crop ? crop.y : 0, ow, oh, 0, 0, ow, oh)
      return true
    }
    if (!f.buf) return false
    if (canvas2d.width !== f.w || canvas2d.height !== f.h || !imgCache.imgData) {
      canvas2d.width = f.w; canvas2d.height = f.h; imgCache.imgData = ctx2d.createImageData(f.w, f.h)
    }
    const byteLen = f.byteLen || f.buf.byteLength
    if (f.yuv) {
      const ok = yuv420pToRgba({
        src: new Uint8Array(f.buf, 0, byteLen), width: f.w, height: f.h,
        matrix: typeof f.matrix === 'number' ? f.matrix : videoColor?.matrix || 0,
        fullRange: typeof f.full === 'boolean' ? f.full : Boolean(videoColor?.fullRange),
        dst: imgCache.imgData.data
      })
      if (!ok) return false
    } else {
      const rgbaLen = f.w * f.h * 4
      if (byteLen < rgbaLen) return false
      imgCache.imgData.data.set(new Uint8ClampedArray(f.buf, 0, rgbaLen))
    }
    ctx2d.putImageData(imgCache.imgData, 0, 0)
    return true
  }

  return { yuv420pToRgba, initGlContext, drawVideoFrameOn }
}

export const { yuv420pToRgba, initGlContext, drawVideoFrameOn } = glCoreKit()

export function createVideoRenderer(glCanvas, canvas2d) {
  const ctx2d = canvas2d.getContext('2d', { alpha: false, desynchronized: true }) || canvas2d.getContext('2d')
  let glState = null, glUnavailable = false, contextLost = false
  const targets = { glCanvas, canvas2d, ctx2d, imgCache: { imgData: null } }
  glCanvas.addEventListener('webglcontextlost', (ev) => { ev.preventDefault(); contextLost = true; glState = null })
  glCanvas.addEventListener('webglcontextrestored', () => { contextLost = glUnavailable = false; glState = null })
  const ensureGl = () => {
    if (contextLost || glUnavailable) return null
    if (glState) {
      if (glState.gl.isContextLost?.()) { contextLost = true; glState = null; return null }
      return glState
    }
    const res = initGlContext(glCanvas)
    if (res.status === 'ready') return (glState = res.state)
    if (res.status === 'lost') contextLost = true
    else glUnavailable = true
    return null
  }
  return {
    hasWebGl: () => Boolean(ensureGl()),
    isWebGl2: () => Boolean(ensureGl()?.isGl2),
    hide: () => { glCanvas.style.display = canvas2d.style.display = 'none' },
    draw: (frame, videoCrop, videoColor) => drawVideoFrameOn(targets, frame.hwFrame || frame.yuv ? ensureGl() : null, frame, { videoCrop, videoColor })
  }
}

export function createSubtitleOverlay(subCanvas, subText) {
  const subCtx = subCanvas.getContext('2d')
  let cues = [], bmpDrawn = false
  const clearCanvas = () => { subCtx.clearRect(0, 0, subCanvas.width, subCanvas.height); bmpDrawn = false }
  return {
    clear() { cues = []; subText.textContent = ''; if (bmpDrawn || subCanvas.width > 0) clearCanvas() },
    pushText: (start, end, text) => cues.push({ kind: 'text', start, end, text }),
    pushBitmap: (cue) => cues.push({ kind: 'bitmap', ...cue }),
    render(now) {
      if (cues.length === 0) return
      cues = cues.filter((c) => c.end >= now - 2)
      const activeTexts = []
      let activeBmp = null
      for (const c of cues) {
        if (now < c.start || now > c.end) continue
        if (c.kind === 'text') activeTexts.push(c.text)
        else activeBmp = c
      }
      const joined = activeTexts.join('\n')
      if (subText.textContent !== joined) subText.textContent = joined
      if (!activeBmp) { if (bmpDrawn) clearCanvas(); return }
      if (subCanvas.width !== activeBmp.cw || subCanvas.height !== activeBmp.ch) {
        subCanvas.width = activeBmp.cw; subCanvas.height = activeBmp.ch
      }
      subCtx.clearRect(0, 0, subCanvas.width, subCanvas.height)
      if (activeBmp.w > 0 && activeBmp.h > 0) {
        subCtx.putImageData(new ImageData(new Uint8ClampedArray(activeBmp.buf), activeBmp.w, activeBmp.h), activeBmp.x, activeBmp.y)
        bmpDrawn = true
      }
    }
  }
}

export function createVideoQueue({ renderer, post, onRenderError }) {
  const frames = []
  let lastPts = null, drawn = 0
  function release(f) {
    if (!f) return
    if (f.hwFrame) {
      try { f.hwFrame.close() } catch (err) { console.debug('close hwFrame:', err) }
      f.hwFrame = null
      post({ cmd: 'releaseHwFrame', seq: f.seq })
    }
    if (f.buf?.byteLength > 0) { post({ cmd: 'recycleVideo', buf: f.buf }, [f.buf]); f.buf = null }
  }
  const clear = () => { while (frames.length > 0) release(frames.shift()); lastPts = null; drawn = 0 }
  return {
    release, clear, size: () => frames.length, drawnCount: () => drawn,
    push(frame, crop, videoColor) {
      let ins = frames.length
      while (ins > 0 && frames[ins - 1].pts > frame.pts) ins--
      frames.splice(ins, 0, frame)
      if (drawn === 0) {
        try { renderer.draw(frames[0], crop, videoColor); drawn++ }
        catch (err) { clear(); onRenderError?.(err) }
      }
    },
    step(now, crop, videoColor) {
      let pick = null, consumedSec = 0
      while (frames.length > 0 && frames[0].pts <= now + 0.015) {
        const f = frames.shift()
        if (pick) release(pick)
        consumedSec += lastPts !== null ? Math.max(0.01, Math.min(0.2, f.pts - lastPts)) : 1 / 30
        lastPts = f.pts
        pick = f
      }
      if (!pick) return consumedSec
      try { renderer.draw(pick, crop, videoColor); drawn++ }
      catch (err) { clear(); onRenderError?.(err) }
      finally { release(pick) }
      return consumedSec
    }
  }
}
