// WebGL2 (R8) / WebGL1 (LUMINANCE) planar YUV420P & WebCodecs VideoFrame RGBA renderer,
// with 2D canvas fallback and WebGL context-loss recovery.

const VERT_SRC =
  'precision highp float;' +
  'attribute vec2 a_pos;' +
  'varying vec2 v_uv;' +
  'uniform vec4 u_crop;' +
  'void main(){' +
  'vec2 uv=vec2(a_pos.x*0.5+0.5,0.5-a_pos.y*0.5);' +
  'v_uv=mix(u_crop.xy,u_crop.zw,uv);' +
  'gl_Position=vec4(a_pos,0.0,1.0);}'

const FRAG_BODY =
  'varying vec2 v_uv;' +
  'uniform int u_mode;' +
  'uniform int u_matrix;' +
  'uniform int u_full;' +
  'uniform sampler2D u_y;' +
  'uniform sampler2D u_u;' +
  'uniform sampler2D u_v;' +
  'void main(){' +
  'if(u_mode==1){gl_FragColor=vec4(texture2D(u_y,v_uv).rgb,1.0);return;}' +
  'float y=texture2D(u_y,v_uv).r;' +
  'float u=texture2D(u_u,v_uv).r-(128.0/255.0);' +
  'float v=texture2D(u_v,v_uv).r-(128.0/255.0);' +
  'if(u_full==0){y=(y-(16.0/255.0))*(255.0/219.0);u*=255.0/224.0;v*=255.0/224.0;}' +
  'vec3 rgb;' +
  'if(u_matrix==1){rgb=vec3(y+1.402*v,y-0.34413629*u-0.71413629*v,y+1.772*u);}' +
  'else if(u_matrix==2){rgb=vec3(y+1.4746*v,y-0.16455313*u-0.57135313*v,y+1.8814*u);}' +
  'else{rgb=vec3(y+1.5748*v,y-0.18732427*u-0.46812427*v,y+1.8556*u);}' +
  'gl_FragColor=vec4(clamp(rgb,0.0,1.0),1.0);}'

function createTexture(gl, unit) {
  gl.activeTexture(gl.TEXTURE0 + unit)
  const tex = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, tex)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  return tex
}

function initGlContext(glCanvas) {
  const opts = {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: false
  }
  const gl = glCanvas.getContext('webgl2', opts) || glCanvas.getContext('webgl', opts)
  if (!gl) return false
  const isGl2 =
    typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext
  const vs = gl.createShader(gl.VERTEX_SHADER)
  gl.shaderSource(vs, VERT_SRC)
  gl.compileShader(vs)
  const fs = gl.createShader(gl.FRAGMENT_SHADER)
  const highPrec = gl.getShaderPrecisionFormat?.(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT)?.precision
  gl.shaderSource(fs, (highPrec ? 'precision highp float;' : 'precision mediump float;') + FRAG_BODY)
  gl.compileShader(fs)
  const prog = gl.createProgram()
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  gl.useProgram(prog)
  const quad = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, quad)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
  const posLoc = gl.getAttribLocation(prog, 'a_pos')
  gl.enableVertexAttribArray(posLoc)
  gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0)
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
  const texY = createTexture(gl, 0)
  const texU = createTexture(gl, 1)
  const texV = createTexture(gl, 2)
  gl.uniform1i(gl.getUniformLocation(prog, 'u_y'), 0)
  gl.uniform1i(gl.getUniformLocation(prog, 'u_u'), 1)
  gl.uniform1i(gl.getUniformLocation(prog, 'u_v'), 2)
  const modeLoc = gl.getUniformLocation(prog, 'u_mode')
  const matrixLoc = gl.getUniformLocation(prog, 'u_matrix')
  const fullLoc = gl.getUniformLocation(prog, 'u_full')
  const cropLoc = gl.getUniformLocation(prog, 'u_crop')
  gl.uniform1i(modeLoc, 0)
  gl.uniform1i(matrixLoc, 0)
  gl.uniform1i(fullLoc, 0)
  gl.uniform4f(cropLoc, 0, 0, 1, 1)
  return {
    gl,
    isGl2,
    texY,
    texU,
    texV,
    texInternalFmt: isGl2 ? gl.R8 : gl.LUMINANCE,
    texFmt: isGl2 ? gl.RED : gl.LUMINANCE,
    modeLoc,
    matrixLoc,
    fullLoc,
    cropLoc,
    mode: 0,
    matrix: 0,
    full: 0,
    cs: 'srgb',
    w: 0,
    h: 0
  }
}

function setColorSpace(state, targetCs) {
  if (state.cs === targetCs) return
  state.cs = targetCs
  try {
    if ('drawingBufferColorSpace' in state.gl) state.gl.drawingBufferColorSpace = targetCs
    if ('unpackColorSpace' in state.gl) state.gl.unpackColorSpace = targetCs
  } catch (err) {
    void err
  }
}

function matchCrop(crop, fw, fh) {
  return crop && crop.w > 0 && crop.cw === fw && crop.ch === fh ? crop : null
}

function uploadPlane(state, plane) {
  const { gl } = state
  gl.activeTexture(gl.TEXTURE0 + plane.unit)
  gl.bindTexture(gl.TEXTURE_2D, plane.tex)
  if (plane.resized) {
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      state.texInternalFmt,
      plane.tw,
      plane.th,
      0,
      state.texFmt,
      gl.UNSIGNED_BYTE,
      plane.data
    )
    return
  }
  gl.texSubImage2D(
    gl.TEXTURE_2D,
    0,
    0,
    0,
    plane.tw,
    plane.th,
    state.texFmt,
    gl.UNSIGNED_BYTE,
    plane.data
  )
}

export function createVideoRenderer(glCanvas, canvas2d) {
  const ctx2d =
    canvas2d.getContext('2d', { alpha: false, desynchronized: true }) || canvas2d.getContext('2d')
  let glState = null
  let imgData = null

  glCanvas.addEventListener('webglcontextlost', (ev) => {
    ev.preventDefault()
    glState = null
  })
  glCanvas.addEventListener('webglcontextrestored', () => {
    glState = null
  })

  function ensureGl() {
    if (glState === null) glState = initGlContext(glCanvas)
    return glState
  }

  function showCanvas(useGl) {
    glCanvas.style.display = useGl ? 'block' : 'none'
    canvas2d.style.display = useGl ? 'none' : 'block'
  }

  function drawHwFrame(frame, videoCrop, videoColor) {
    const fw = frame.w || frame.hwFrame.displayWidth || frame.hwFrame.codedWidth || 0
    const fh = frame.h || frame.hwFrame.displayHeight || frame.hwFrame.codedHeight || 0
    if (fw <= 0 || fh <= 0) return
    const crop = matchCrop(videoCrop, fw, fh)
    const ow = crop ? crop.w : fw
    const oh = crop ? crop.h : fh
    const r = ensureGl()
    if (!r) {
      showCanvas(false)
      if (canvas2d.width !== ow || canvas2d.height !== oh) {
        canvas2d.width = ow
        canvas2d.height = oh
      }
      ctx2d.drawImage(frame.hwFrame, crop ? crop.x : 0, crop ? crop.y : 0, ow, oh, 0, 0, ow, oh)
      return
    }
    showCanvas(true)
    const prim = frame.hwFrame.colorSpace?.primaries || videoColor?.primaries || ''
    setColorSpace(r, prim === 'bt2020' || prim === 'smpte432' ? 'display-p3' : 'srgb')
    if (r.w !== ow || r.h !== oh) {
      r.w = ow
      r.h = oh
      glCanvas.width = ow
      glCanvas.height = oh
      r.gl.viewport(0, 0, ow, oh)
    }
    if (r.mode !== 1) {
      r.mode = 1
      r.gl.uniform1i(r.modeLoc, 1)
    }
    r.gl.uniform4f(
      r.cropLoc,
      crop ? crop.x / fw : 0,
      crop ? crop.y / fh : 0,
      crop ? (crop.x + crop.w) / fw : 1,
      crop ? (crop.y + crop.h) / fh : 1
    )
    r.gl.activeTexture(r.gl.TEXTURE0)
    r.gl.bindTexture(r.gl.TEXTURE_2D, r.texY)
    r.gl.texImage2D(r.gl.TEXTURE_2D, 0, r.gl.RGBA, r.gl.RGBA, r.gl.UNSIGNED_BYTE, frame.hwFrame)
    r.gl.drawArrays(r.gl.TRIANGLE_STRIP, 0, 4)
  }

  function drawYuvFrame(frame, videoCrop, videoColor, r) {
    const crop = matchCrop(videoCrop, frame.w, frame.h)
    const ow = crop ? crop.w : frame.w
    const oh = crop ? crop.h : frame.h
    showCanvas(true)
    setColorSpace(r, 'srgb')
    const modeChanged = r.mode !== 0
    if (modeChanged) {
      r.mode = 0
      r.gl.uniform1i(r.modeLoc, 0)
    }
    const nextMat = typeof frame.matrix === 'number' ? frame.matrix : videoColor?.matrix || 0
    const nextFull = (
      typeof frame.full === 'boolean' ? frame.full : Boolean(videoColor?.fullRange)
    )
      ? 1
      : 0
    if (r.matrix !== nextMat) {
      r.matrix = nextMat
      r.gl.uniform1i(r.matrixLoc, nextMat)
    }
    if (r.full !== nextFull) {
      r.full = nextFull
      r.gl.uniform1i(r.fullLoc, nextFull)
    }
    const resized = r.w !== ow || r.h !== oh || modeChanged
    if (r.w !== ow || r.h !== oh) {
      r.w = ow
      r.h = oh
      glCanvas.width = ow
      glCanvas.height = oh
      r.gl.viewport(0, 0, ow, oh)
    }
    r.gl.uniform4f(
      r.cropLoc,
      crop ? crop.x / frame.w : 0,
      crop ? crop.y / frame.h : 0,
      crop ? (crop.x + crop.w) / frame.w : 1,
      crop ? (crop.y + crop.h) / frame.h : 1
    )
    const cw = (frame.w + 1) >> 1
    const ch = (frame.h + 1) >> 1
    const u8 = new Uint8Array(frame.buf, 0, frame.byteLen || frame.buf.byteLength)
    const yLen = frame.w * frame.h
    const cLen = cw * ch
    uploadPlane(r, {
      unit: 0,
      tex: r.texY,
      tw: frame.w,
      th: frame.h,
      data: u8.subarray(0, yLen),
      resized
    })
    uploadPlane(r, {
      unit: 1,
      tex: r.texU,
      tw: cw,
      th: ch,
      data: u8.subarray(yLen, yLen + cLen),
      resized
    })
    uploadPlane(r, {
      unit: 2,
      tex: r.texV,
      tw: cw,
      th: ch,
      data: u8.subarray(yLen + cLen, yLen + cLen * 2),
      resized
    })
    r.gl.drawArrays(r.gl.TRIANGLE_STRIP, 0, 4)
  }

  return {
    hasWebGl() {
      return Boolean(ensureGl())
    },
    isWebGl2() {
      return Boolean(ensureGl()?.isGl2)
    },
    hide() {
      glCanvas.style.display = 'none'
      canvas2d.style.display = 'none'
    },
    draw(frame, videoCrop, videoColor) {
      if (frame.hwFrame) {
        drawHwFrame(frame, videoCrop, videoColor)
        return
      }
      const r = frame.yuv ? ensureGl() : false
      if (r) {
        drawYuvFrame(frame, videoCrop, videoColor, r)
        return
      }
      showCanvas(false)
      if (canvas2d.width !== frame.w || canvas2d.height !== frame.h || !imgData) {
        canvas2d.width = frame.w
        canvas2d.height = frame.h
        imgData = ctx2d.createImageData(frame.w, frame.h)
      }
      imgData.data.set(new Uint8ClampedArray(frame.buf, 0, frame.w * frame.h * 4))
      ctx2d.putImageData(imgData, 0, 0)
    }
  }
}
