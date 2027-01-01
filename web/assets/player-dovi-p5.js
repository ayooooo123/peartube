// Dolby Vision profile 5 colour pass. Profile 5 has no compatible base layer: the HEVC picture holds reshaped
// IPT-PQ-c2 codes. The worker hands the stream to MSE as plain HEVC tagged BT.601 full range and sends each frame's
// RPU parameters (layout: web/src/dovi_p5.rs). This pass inverts the carrier matrix to recover the codes, then follows
// libplacebo 7.360 (pl_shader_dovi_reshape, the DV decode in pl_shader_decode_color, and pl_shader_color_map_ex with
// bt2390 tone mapping in IPT) to SDR BT.709 sRGB through WebGL2, or on an HDR screen through WebGPU to extended linear
// BT.709 (1 = 203 nits, Chromium's SDR white for PQ video) with highlights mapped into DOVI_HDR_PEAK nits.
// doviP5Shade is the same math in JS for tests.
export const DOVI_P5_HEADER = 28
// HDR target peak: the common HDR10 mastering peak. Displays with less headroom clip above their own peak.
export const DOVI_HDR_PEAK = 1000
export const DOVI_P5_COMP = 234
export const DOVI_P5_LEN = DOVI_P5_HEADER + 3 * DOVI_P5_COMP
const DOVI_PQ_M1 = 2610 / 16384
const DOVI_PQ_M2 = (2523 / 4096) * 128
const DOVI_PQ_C1 = 3424 / 4096
const DOVI_PQ_C2 = (2413 / 4096) * 32
const DOVI_PQ_C3 = (2392 / 4096) * 32
// Row-major 3x3 matrices. DOVI_LMS2RGB is libplacebo's dovi_lms2rgb; the IPT matrices are pl_ipt_lms2ipt and
// pl_ipt_ipt2lms; RGB2020_LMS is pl_ipt_rgb2lms(BT.2020) and LMS_RGB709 is pl_ipt_lms2rgb(BT.709).
const DOVI_LMS2RGB = [3.06441879, -2.16597676, 0.10155818, -0.65612108, 1.78554118, -0.12943749, 0.01736321, -0.04725154, 1.03004253]
const DOVI_RGB2020_LMS = [0.412036387, 0.523911912, 0.0640549816, 0.166660219, 0.720395213, 0.112946123, 0.0241123586, 0.0754749628, 0.900407937]
const DOVI_LMS_RGB709 = [6.17353266, -5.32089882, 0.147354885, -1.32403191, 2.56026977, -0.236238618, -0.0115983879, -0.264921447, 1.27652634]
const DOVI_LMS2IPT = [0.4, 0.4, 0.2, 4.455, -4.851, 0.396, 0.8056, 0.3572, -1.1628]
const DOVI_IPT2LMS = [1, 0.0975689, 0.205226, 1, -0.113876, 0.133217, 1, 0.0326151, -0.676887]
// Carrier tag: BT.601 full range. Chromium's decoded RGB has chroma centred at 128/255, not 512/1023 (measured in
// Brave); inverting with 512/1023 shifts every pixel by about 1.5 10-bit chroma codes.
const DOVI_CARRIER_KR = 0.299
const DOVI_CARRIER_KB = 0.114
const DOVI_CARRIER_MID = 128 / 255

export function doviPqEotf (x) {
  const p = Math.pow(Math.max(x, 0), 1 / DOVI_PQ_M2)
  return Math.pow(Math.max(p - DOVI_PQ_C1, 0) / (DOVI_PQ_C2 - DOVI_PQ_C3 * p), 1 / DOVI_PQ_M1)
}
export function doviPqOetf (y) {
  const p = Math.pow(Math.max(y, 0), DOVI_PQ_M1)
  return Math.pow((DOVI_PQ_C1 + DOVI_PQ_C2 * p) / (1 + DOVI_PQ_C3 * p), DOVI_PQ_M2)
}
function doviMul (m, v) {
  return [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]]
}
function doviMatMul (a, b) {
  const o = new Array(9)
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c]
  return o
}

// Worker message layout (f64): [setCount, frameCount, setCount x DOVI_P5_LEN params, frameCount x (ptsSecs, setIndex)].
export function doviP5Parse (buf) {
  if (!buf || buf.byteLength < 16 || buf.byteLength % 8) return null
  const f = new Float64Array(buf)
  const nSets = f[0]
  const nFrames = f[1]
  if (!(nSets > 0) || !(nFrames > 0) || f.length !== 2 + nSets * DOVI_P5_LEN + nFrames * 2) return null
  const sets = []
  for (let i = 0; i < nSets; i++) sets.push(Float32Array.from(f.subarray(2 + i * DOVI_P5_LEN, 2 + (i + 1) * DOVI_P5_LEN)))
  const frames = []
  const at = 2 + nSets * DOVI_P5_LEN
  for (let j = 0; j < nFrames; j++) {
    const set = sets[f[at + j * 2 + 1]]
    if (set) frames.push({ pts: f[at + j * 2], set })
  }
  return frames
}

// Shader inputs for one parameter set: reshape tables, colour matrices, and bt2390 constants (pl_tone_map_params_infer).
// hdr targets DOVI_HDR_PEAK nits with HDR black; otherwise SDR 203 nits at 1000:1 contrast.
export function doviP5Uniforms (params, hdr) {
  const piv = new Float32Array(24).fill(1e9)
  const rng = new Float32Array(6)
  const coef = new Float32Array(96)
  const mmr = new Float32Array(576)
  for (let c = 0; c < 3; c++) {
    const b = DOVI_P5_HEADER + c * DOVI_P5_COMP
    const n = params[b]
    if (n >= 2) {
      for (let i = 1; i < n - 1; i++) piv[c * 8 + i - 1] = params[b + i + 1]
      rng[c * 2] = params[b + 1]
      rng[c * 2 + 1] = params[b + n]
      coef.set(params.subarray(b + 10, b + 42), c * 32)
      mmr.set(params.subarray(b + 42, b + 234), c * 192)
    } else {
      rng[c * 2 + 1] = 1
      coef[c * 32 + 1] = 1
    }
  }
  const pq = nits => doviPqOetf(nits / 10000)
  const inMin = pq(1e-6)
  let inMax = params[23] > 0 ? params[23] : params[22]
  if (!(inMax > 0)) inMax = 1
  let outMax = pq(hdr ? DOVI_HDR_PEAK : 203)
  const outMin = hdr ? inMin : pq(0.203)
  inMax = Math.max(inMax, Math.min(outMax, pq(100)))
  outMax = Math.min(outMax, inMax)
  const span = inMax - inMin
  const minL = (outMin - inMin) / span
  const maxL = (outMax - inMin) / span
  const bp = minL > 0 ? Math.min(1 / minL, 4) : 4
  const gain = maxL < 1 ? 1 / (1 + (minL / maxL) * Math.pow(1 - maxL, bp)) : 1
  return {
    piv,
    rng,
    coef,
    mmr,
    nl: Array.from(params.subarray(0, 9)),
    off: Array.from(params.subarray(9, 12)),
    lms2rgb: doviMatMul(DOVI_LMS2RGB, Array.from(params.subarray(12, 21))),
    scale: params[25] || 1,
    tone: [inMin, inMax, outMin, outMax],
    knee: [minL, maxL, 2 * maxL - 1, bp],
    gain,
    hdr: Boolean(hdr)
  }
}

export function doviP5ToneMap (u, x) {
  const [inMin, inMax, outMin, outMax] = u.tone
  const [minL, maxL, ks, bp] = u.knee
  x = (Math.min(Math.max(x, inMin), inMax) - inMin) / (inMax - inMin)
  if (ks < 1 && x >= ks) {
    const t = (x - ks) / (1 - ks)
    const t2 = t * t
    const t3 = t2 * t
    x = (2 * t3 - 3 * t2 + 1) * ks + (t3 - 2 * t2 + t) * (1 - ks) + (-2 * t3 + 3 * t2) * maxL
  }
  if (x < 1) {
    x += minL * Math.pow(1 - x, bp)
    x = u.gain * (x - minL) + minL
  }
  return Math.min(Math.max(x * (inMax - inMin) + inMin, outMin), outMax)
}

export function doviP5Reshape (u, c, sig) {
  const s = sig[c]
  let i = 0
  for (let k = 0; k < 8; k++) if (s >= u.piv[c * 8 + k]) i++
  const k = c * 32 + i * 4
  let v
  if (u.coef[k + 3] === 0) {
    v = (u.coef[k + 2] * s + u.coef[k + 1]) * s + u.coef[k]
  } else {
    const m = c * 192 + u.coef[k + 1] * 4
    const x = [sig[0] * sig[1], sig[0] * sig[2], sig[1] * sig[2], sig[0] * sig[1] * sig[2]]
    v = u.coef[k]
    for (let o = 0; o < u.coef[k + 3]; o++) {
      const at = m + o * 8
      const p = o + 1
      for (let j = 0; j < 3; j++) v += u.mmr[at + j] * Math.pow(sig[j], p)
      for (let j = 0; j < 4; j++) v += u.mmr[at + 4 + j] * Math.pow(x[j], p)
    }
  }
  return Math.min(Math.max(v, u.rng[c * 2]), u.rng[c * 2 + 1])
}

// One pixel: carrier RGB as the browser decodes it (0..1) to display sRGB (0..1), or with u.hdr to extended linear
// BT.709. Mirrors DOVI_P5_FS and DOVI_P5_WGSL line by line.
export function doviP5Shade (u, rgb) {
  const y = DOVI_CARRIER_KR * rgb[0] + (1 - DOVI_CARRIER_KR - DOVI_CARRIER_KB) * rgb[1] + DOVI_CARRIER_KB * rgb[2]
  const code = [y, (rgb[2] - y) / (2 - 2 * DOVI_CARRIER_KB) + DOVI_CARRIER_MID, (rgb[0] - y) / (2 - 2 * DOVI_CARRIER_KR) + DOVI_CARRIER_MID]
  const sig = code.map(v => Math.min(Math.max(v * u.scale, 0), 1))
  const shaped = [doviP5Reshape(u, 0, sig), doviP5Reshape(u, 1, sig), doviP5Reshape(u, 2, sig)]
  const lms = doviMul(u.nl, shaped.map((v, i) => v - u.off[i])).map(doviPqEotf)
  const lin = doviMul(u.lms2rgb, lms).map(v => (Math.max(v, 0) * 10000) / 203)
  const ipt = doviMul(DOVI_LMS2IPT, doviMul(DOVI_RGB2020_LMS, lin).map(v => doviPqOetf((v * 203) / 10000)))
  const i0 = ipt[0]
  const i1 = doviP5ToneMap(u, i0)
  const h0 = ((i0 - 6) * i0 + 9) * i0
  const h1 = ((i1 - 6) * i1 + 9) * i1
  const k = Math.min(i0 / i1, h1 / h0)
  const lms2 = doviMul(DOVI_IPT2LMS, [i1, ipt[1] * k, ipt[2] * k]).map(v => (doviPqEotf(v) * 10000) / 203)
  const out = doviMul(DOVI_LMS_RGB709, lms2)
  if (u.hdr) return out
  return out.map(v => {
    v = Math.max((v - 0.001) / 0.999, 0)
    return Math.min(v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055, 1)
  })
}

const doviGlMat = m => 'mat3(' + [0, 3, 6, 1, 4, 7, 2, 5, 8].map(i => m[i].toFixed(10)).join(',') + ')'
export const DOVI_P5_FS = [
  '#version 300 es',
  'precision highp float;in vec2 v_uv;out vec4 o;uniform sampler2D u_tex;uniform float u_scale;',
  'uniform vec4 u_piv[6];uniform vec2 u_rng[3];uniform vec4 u_coef[24];uniform vec4 u_mmr[144];',
  'uniform mat3 u_nl;uniform vec3 u_off;uniform mat3 u_lms2rgb;uniform vec4 u_tone;uniform vec4 u_knee;uniform float u_gain;',
  'const float M1=' + DOVI_PQ_M1.toFixed(10) + ',M2=' + DOVI_PQ_M2.toFixed(10) + ',C1=' + DOVI_PQ_C1.toFixed(10) + ',C2=' + DOVI_PQ_C2.toFixed(10) + ',C3=' + DOVI_PQ_C3.toFixed(10) + ';',
  'vec3 eotf(vec3 x){x=pow(max(x,0.0),vec3(1.0/M2));return pow(max(x-C1,0.0)/(C2-C3*x),vec3(1.0/M1));}',
  'vec3 oetf(vec3 y){y=pow(max(y,0.0),vec3(M1));return pow((C1+C2*y)/(1.0+C3*y),vec3(M2));}',
  'float reshape(int c,vec3 sig){float s=sig[c];',
  'int i=int(dot(vec4(greaterThanEqual(vec4(s),u_piv[2*c])),vec4(1.0))+dot(vec4(greaterThanEqual(vec4(s),u_piv[2*c+1])),vec4(1.0)));',
  'vec4 k=u_coef[c*8+i];float v;',
  'if(k.w==0.0){v=(k.z*s+k.y)*s+k.x;}else{int m=c*48+int(k.y);vec4 x=vec4(sig.x*sig.y,sig.x*sig.z,sig.y*sig.z,sig.x*sig.y*sig.z);',
  'v=k.x+dot(u_mmr[m].xyz,sig)+dot(u_mmr[m+1],x);',
  'if(k.w>=2.0){v+=dot(u_mmr[m+2].xyz,sig*sig)+dot(u_mmr[m+3],x*x);}',
  'if(k.w>=3.0){v+=dot(u_mmr[m+4].xyz,sig*sig*sig)+dot(u_mmr[m+5],x*x*x);}}',
  'return clamp(v,u_rng[c].x,u_rng[c].y);}',
  'float tone(float x){x=(clamp(x,u_tone.x,u_tone.y)-u_tone.x)/(u_tone.y-u_tone.x);float ks=u_knee.z;',
  'if(ks<1.0&&x>=ks){float t=(x-ks)/(1.0-ks);float t2=t*t;float t3=t2*t;x=(2.0*t3-3.0*t2+1.0)*ks+(t3-2.0*t2+t)*(1.0-ks)+(-2.0*t3+3.0*t2)*u_knee.y;}',
  'if(x<1.0){x+=u_knee.x*pow(1.0-x,u_knee.w);x=u_gain*(x-u_knee.x)+u_knee.x;}',
  'return clamp(x*(u_tone.y-u_tone.x)+u_tone.x,u_tone.z,u_tone.w);}',
  'void main(){vec3 c=texture(u_tex,v_uv).rgb;',
  'float y=dot(c,vec3(' + DOVI_CARRIER_KR + ',' + (1 - DOVI_CARRIER_KR - DOVI_CARRIER_KB).toFixed(10) + ',' + DOVI_CARRIER_KB + '));',
  'vec3 sig=clamp(vec3(y,(c.b-y)/' + (2 - 2 * DOVI_CARRIER_KB).toFixed(10) + '+' + DOVI_CARRIER_MID.toFixed(10) + ',(c.r-y)/' + (2 - 2 * DOVI_CARRIER_KR).toFixed(10) + '+' + DOVI_CARRIER_MID.toFixed(10) + ')*u_scale,0.0,1.0);',
  'vec3 lms=eotf(u_nl*(vec3(reshape(0,sig),reshape(1,sig),reshape(2,sig))-u_off));',
  'vec3 lin=max(u_lms2rgb*lms,0.0)*(10000.0/203.0);',
  'vec3 ipt=' + doviGlMat(DOVI_LMS2IPT) + '*oetf(' + doviGlMat(DOVI_RGB2020_LMS) + '*lin*(203.0/10000.0));',
  'float i0=ipt.x;float i1=tone(i0);vec2 h=vec2(i0,i1);h=((h-6.0)*h+9.0)*h;ipt.yz*=min(i0/i1,h.y/h.x);ipt.x=i1;',
  'vec3 rgb=' + doviGlMat(DOVI_LMS_RGB709) + '*(eotf(' + doviGlMat(DOVI_IPT2LMS) + '*ipt)*(10000.0/203.0));',
  'rgb=max((rgb-0.001)/0.999,0.0);',
  'o=vec4(min(mix(12.92*rgb,1.055*pow(rgb,vec3(1.0/2.4))-0.055,step(vec3(0.0031308),rgb)),1.0),1.0);}'
].join(String.fromCharCode(10))

// The HDR pass in WGSL: DOVI_P5_FS up to the tone map, then extended linear BT.709 out. Uniforms: doviP5Pack.
const doviWgslMat = m => 'mat3x3f(' + [0, 3, 6, 1, 4, 7, 2, 5, 8].map(i => m[i].toFixed(10)).join(',') + ')'
export const DOVI_P5_WGSL = [
  'struct P{piv:array<vec4f,6>,rng:array<vec4f,3>,coef:array<vec4f,24>,mmr:array<vec4f,144>,nl:mat3x3f,lms2rgb:mat3x3f,off:vec4f,tone:vec4f,knee:vec4f,misc:vec4f};',
  '@group(0) @binding(0) var smp:sampler;@group(0) @binding(1) var tex:texture_external;@group(0) @binding(2) var<uniform> u:P;',
  'struct V{@builtin(position) pos:vec4f,@location(0) uv:vec2f};',
  '@vertex fn vs(@builtin(vertex_index) i:u32)->V{let p=vec2f(f32((i<<1u)&2u),f32(i&2u));var o:V;o.pos=vec4f(p*2.0-1.0,0.0,1.0);o.uv=vec2f(p.x,1.0-p.y);return o;}',
  'const M1=' + DOVI_PQ_M1.toFixed(10) + ';const M2=' + DOVI_PQ_M2.toFixed(10) + ';const C1=' + DOVI_PQ_C1.toFixed(10) + ';const C2=' + DOVI_PQ_C2.toFixed(10) + ';const C3=' + DOVI_PQ_C3.toFixed(10) + ';',
  'fn eotf(x:vec3f)->vec3f{let p=pow(max(x,vec3f(0.0)),vec3f(1.0/M2));return pow(max(p-C1,vec3f(0.0))/(C2-C3*p),vec3f(1.0/M1));}',
  'fn oetf(y:vec3f)->vec3f{let p=pow(max(y,vec3f(0.0)),vec3f(M1));return pow((C1+C2*p)/(1.0+C3*p),vec3f(M2));}',
  'fn reshape(c:i32,sig:vec3f)->f32{let s=sig[c];let one=vec4f(1.0);let z=vec4f(0.0);',
  'let i=i32(dot(select(z,one,vec4f(s)>=u.piv[2*c]),one)+dot(select(z,one,vec4f(s)>=u.piv[2*c+1]),one));',
  'let k=u.coef[c*8+i];var v:f32;',
  'if(k.w==0.0){v=(k.z*s+k.y)*s+k.x;}else{let m=c*48+i32(k.y);let x=vec4f(sig.x*sig.y,sig.x*sig.z,sig.y*sig.z,sig.x*sig.y*sig.z);',
  'v=k.x+dot(u.mmr[m].xyz,sig)+dot(u.mmr[m+1],x);',
  'if(k.w>=2.0){v+=dot(u.mmr[m+2].xyz,sig*sig)+dot(u.mmr[m+3],x*x);}',
  'if(k.w>=3.0){v+=dot(u.mmr[m+4].xyz,sig*sig*sig)+dot(u.mmr[m+5],x*x*x);}}',
  'return clamp(v,u.rng[c].x,u.rng[c].y);}',
  'fn tone(x0:f32)->f32{var x=(clamp(x0,u.tone.x,u.tone.y)-u.tone.x)/(u.tone.y-u.tone.x);let ks=u.knee.z;',
  'if(ks<1.0&&x>=ks){let t=(x-ks)/(1.0-ks);let t2=t*t;let t3=t2*t;x=(2.0*t3-3.0*t2+1.0)*ks+(t3-2.0*t2+t)*(1.0-ks)+(-2.0*t3+3.0*t2)*u.knee.y;}',
  'if(x<1.0){x+=u.knee.x*pow(1.0-x,u.knee.w);x=u.misc.y*(x-u.knee.x)+u.knee.x;}',
  'return clamp(x*(u.tone.y-u.tone.x)+u.tone.x,u.tone.z,u.tone.w);}',
  '@fragment fn fs(f:V)->@location(0) vec4f{let c=textureSampleBaseClampToEdge(tex,smp,f.uv).rgb;',
  'let y=dot(c,vec3f(' + DOVI_CARRIER_KR + ',' + (1 - DOVI_CARRIER_KR - DOVI_CARRIER_KB).toFixed(10) + ',' + DOVI_CARRIER_KB + '));',
  'let sig=clamp(vec3f(y,(c.b-y)/' + (2 - 2 * DOVI_CARRIER_KB).toFixed(10) + '+' + DOVI_CARRIER_MID.toFixed(10) + ',(c.r-y)/' + (2 - 2 * DOVI_CARRIER_KR).toFixed(10) + '+' + DOVI_CARRIER_MID.toFixed(10) + ')*u.misc.x,vec3f(0.0),vec3f(1.0));',
  'let lms=eotf(u.nl*(vec3f(reshape(0,sig),reshape(1,sig),reshape(2,sig))-u.off.xyz));',
  'let lin=max(u.lms2rgb*lms,vec3f(0.0))*(10000.0/203.0);',
  'let ipt=' + doviWgslMat(DOVI_LMS2IPT) + '*oetf(' + doviWgslMat(DOVI_RGB2020_LMS) + '*lin*(203.0/10000.0));',
  'let i0=ipt.x;let i1=tone(i0);var h=vec2f(i0,i1);h=((h-6.0)*h+9.0)*h;',
  'let rgb=' + doviWgslMat(DOVI_LMS_RGB709) + '*(eotf(' + doviWgslMat(DOVI_IPT2LMS) + '*vec3f(i1,ipt.yz*min(i0/i1,h.y/h.x)))*(10000.0/203.0));',
  'return vec4f(rgb,1.0);}'
].join(String.fromCharCode(10))
export const DOVI_P5_WGSL_FLOATS = 748
// doviP5Uniforms in the DOVI_P5_WGSL struct layout: vec4 arrays, mat3x3f as three padded columns.
export function doviP5Pack (u) {
  const f = new Float32Array(DOVI_P5_WGSL_FLOATS)
  f.set(u.piv, 0)
  for (let c = 0; c < 3; c++) f.set(u.rng.subarray(c * 2, c * 2 + 2), 24 + c * 4)
  f.set(u.coef, 36)
  f.set(u.mmr, 132)
  for (let j = 0; j < 3; j++) {
    for (let r = 0; r < 3; r++) {
      f[708 + j * 4 + r] = u.nl[r * 3 + j]
      f[720 + j * 4 + r] = u.lms2rgb[r * 3 + j]
    }
  }
  f.set(u.off, 732)
  f.set(u.tone, 736)
  f.set(u.knee, 740)
  f[744] = u.scale
  f[745] = u.gain
  return f
}

// Parameter sets by presentation time, from the worker's per-segment messages.
export function createDoviP5Frames (video) {
  let frames = []
  return {
    ingest (buf) {
      const add = doviP5Parse(buf)
      if (!add || add.length === 0) return
      add.sort((a, b) => a.pts - b.pts)
      const lo = add[0].pts - 0.0005
      const hi = add[add.length - 1].pts + 0.0005
      const keepFrom = (video.currentTime || 0) - 30
      frames = frames.filter(f => f.pts >= keepFrom && (f.pts < lo || f.pts > hi)).concat(add)
      frames.sort((a, b) => a.pts - b.pts)
    },
    // The set of the last frame at or before t (1 ms slack for rounding of the 90 kHz clock).
    pick (t) {
      let lo = 0
      let hi = frames.length - 1
      if (hi < 0 || t < frames[0].pts - 0.001) return null
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        if (frames[mid].pts <= t + 0.001) lo = mid
        else hi = mid - 1
      }
      return frames[lo].set
    }
  }
}

// Draws each presented MSE frame keyed by requestVideoFrameCallback mediaTime: WebGPU HDR or WebGL2 SDR.
export function createDoviP5 (video, onFail) {
  if (typeof video.requestVideoFrameCallback !== 'function') throw new Error('no requestVideoFrameCallback')
  const getEl = id => (typeof globalThis.$ === 'function' ? globalThis.$(id) : document.getElementById(id))
  const frames = createDoviP5Frames(video), hdrQuery = window.matchMedia('(dynamic-range: high)')
  let out = null, gen = 0, cb = 0, lastTime = -1, stopped = false
  const fail = err => { if (!stopped) onFail(err) }
  const draw = t => { const set = frames.pick(t); if (!set || !out || !out.draw(set)) return false; lastTime = t; return true }
  const use = r => { out?.stop(); out = r; if (lastTime >= 0) draw(lastTime) }
  const useGl = () => use(createDoviP5Gl(video, getEl('pDoviCanvas'), () => fail(new Error('WebGL context lost'))))
  const choose = () => {
    const g = ++gen
    if (!hdrQuery.matches || !navigator.gpu) { if (!out || out.hdr) useGl(); return }
    const toSdr = err => {
      if (stopped || g !== gen) return
      gen++; console.warn('[peartube] dolby vision HDR pass, using SDR', err)
      try { useGl() } catch (e) { fail(e) }
    }
    createDoviP5Gpu(video, getEl('pDoviHdrCanvas'), toSdr, () => !stopped && g === gen).then(r => { if (r) { if (stopped || g !== gen) r.stop(); else use(r) } }, toSdr)
  }
  const onFrame = (now, meta) => { cb = video.requestVideoFrameCallback(onFrame); draw(meta.mediaTime) }
  choose()
  const onRange = () => { try { choose() } catch (e) { fail(e) } }
  hdrQuery.addEventListener('change', onRange)
  cb = video.requestVideoFrameCallback(onFrame)
  return {
    ingest (buf) { frames.ingest(buf) },
    stop () {
      stopped = true; gen++; hdrQuery.removeEventListener('change', onRange)
      if (cb) {
        try { video.cancelVideoFrameCallback(cb) }
        catch (err) { console.debug('cancelVideoFrameCallback:', err) }
        cb = 0
      }
      out?.stop(); out = null
    }
  }
}

export async function createDoviP5Gpu (video, canvas, onLost, current) {
  const adapter = await navigator.gpu.requestAdapter()
  if (!adapter) throw new Error('no WebGPU adapter')
  const device = await adapter.requestDevice()
  let stopped = false, ctx = null
  try {
    const module = device.createShaderModule({ code: DOVI_P5_WGSL })
    const errors = (await module.getCompilationInfo()).messages.filter(m => m.type === 'error')
    if (errors.length) throw new Error('dovi wgsl: ' + errors.map(m => m.lineNum + ': ' + m.message).join('; '))
    const pipeline = await device.createRenderPipelineAsync({
      layout: 'auto', vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
      primitive: { topology: 'triangle-list' }
    })
    if (!current()) { stopped = true; device.destroy(); return null }
    ctx = canvas.getContext('webgpu')
    if (!ctx) throw new Error('no WebGPU canvas context')
    ctx.configure({ device, format: 'rgba16float', colorSpace: 'srgb-linear', toneMapping: { mode: 'extended' }, alphaMode: 'opaque' })
    if (ctx.getConfiguration?.().toneMapping?.mode !== 'extended') throw new Error('no extended-range canvas')
    const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
    const gpuUsage = globalThis.GPUBufferUsage
    const ubuf = device.createBuffer({ size: DOVI_P5_WGSL_FLOATS * 4, usage: gpuUsage.UNIFORM | gpuUsage.COPY_DST })
    const packed = new WeakMap(); let bound = null
    device.lost.then(info => { if (!stopped) onLost(new Error('WebGPU device lost: ' + info.message)) })
    return {
      hdr: true,
      draw (set) {
        const w = video.videoWidth, h = video.videoHeight
        if (!w || !h) return false
        if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
        let f = packed.get(set)
        if (!f) { f = doviP5Pack(doviP5Uniforms(set, true)); packed.set(set, f) }
        if (f !== bound) { device.queue.writeBuffer(ubuf, 0, f); bound = f }
        const bindGroup = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: sampler }, { binding: 1, resource: device.importExternalTexture({ source: video }) }, { binding: 2, resource: { buffer: ubuf } }]
        })
        const enc = device.createCommandEncoder()
        const pass = enc.beginRenderPass({ colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }] })
        pass.setPipeline(pipeline); pass.setBindGroup(0, bindGroup); pass.draw(3); pass.end()
        device.queue.submit([enc.finish()])
        canvas.style.display = 'block'
        return true
      },
      stop () { stopped = true; canvas.style.display = 'none'; ctx.unconfigure(); device.destroy() }
    }
  } catch (err) { stopped = true; ctx?.unconfigure(); device.destroy(); throw err }
}

export function createDoviP5Gl (video, canvas, onLost) {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false })
  if (!gl || gl.isContextLost()) throw new Error('no WebGL2 context')
  const compile = (type, src) => {
    const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('dovi shader: ' + gl.getShaderInfoLog(s))
    return s
  }
  const prog = gl.createProgram()
  const shaders = [compile(gl.VERTEX_SHADER, '#version 300 es' + String.fromCharCode(10) + 'in vec2 a_pos;out vec2 v_uv;void main(){v_uv=vec2(a_pos.x*0.5+0.5,0.5-a_pos.y*0.5);gl_Position=vec4(a_pos,0.0,1.0);}'), compile(gl.FRAGMENT_SHADER, DOVI_P5_FS)]
  for (const s of shaders) gl.attachShader(prog, s)
  gl.linkProgram(prog)
  for (const s of shaders) { gl.detachShader(prog, s); gl.deleteShader(s) }
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('dovi link: ' + gl.getProgramInfoLog(prog))
  gl.useProgram(prog)
  const quad = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, quad)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
  const aPos = gl.getAttribLocation(prog, 'a_pos')
  gl.enableVertexAttribArray(aPos); gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0)
  const tex = gl.createTexture()
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex)
  for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v)
  const loc = Object.fromEntries(['u_tex', 'u_scale', 'u_piv', 'u_rng', 'u_coef', 'u_mmr', 'u_nl', 'u_off', 'u_lms2rgb', 'u_tone', 'u_knee', 'u_gain'].map(n => [n, gl.getUniformLocation(prog, n)]))
  gl.uniform1i(loc.u_tex, 0)
  const uniformsOf = new WeakMap(); let bound = null
  const bind = set => {
    let u = uniformsOf.get(set)
    if (!u) { u = doviP5Uniforms(set); uniformsOf.set(set, u) }
    if (u === bound) return
    bound = u
    gl.uniform1f(loc.u_scale, u.scale); gl.uniform4fv(loc.u_piv, u.piv); gl.uniform2fv(loc.u_rng, u.rng)
    gl.uniform4fv(loc.u_coef, u.coef); gl.uniform4fv(loc.u_mmr, u.mmr); gl.uniformMatrix3fv(loc.u_nl, true, u.nl)
    gl.uniform3fv(loc.u_off, u.off); gl.uniformMatrix3fv(loc.u_lms2rgb, true, u.lms2rgb)
    gl.uniform4fv(loc.u_tone, u.tone); gl.uniform4fv(loc.u_knee, u.knee); gl.uniform1f(loc.u_gain, u.gain)
  }
  const lost = () => onLost()
  canvas.addEventListener('webglcontextlost', lost, { once: true })
  return {
    draw (set) {
      const w = video.videoWidth, h = video.videoHeight
      if (!w || !h) return false
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
      gl.viewport(0, 0, w, h); bind(set)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, video)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      canvas.style.display = 'block'
      return true
    },
    stop () {
      canvas.removeEventListener('webglcontextlost', lost); bound = null; canvas.style.display = 'none'
      gl.deleteTexture(tex); gl.deleteBuffer(quad); gl.deleteProgram(prog)
    }
  }
}
export function stopDoviP5 (p) {
  if (!p?.doviP5) return
  p.doviP5.stop()
  p.doviP5 = null
}
// Without the pass the carrier plays with wrong colours: say so once instead of retrying every segment.
export function failDoviP5 (p, err) {
  stopDoviP5(p)
  if (p.doviP5Failed) return
  p.doviP5Failed = true
  console.warn('[peartube] dolby vision pass', err)
  p.updateBadge?.()
  tellDoviP5Failure(p)
}
// Start-up statuses replace the toast, so it waits until playback runs; the next parameters message retries.
export function tellDoviP5Failure (p) {
  if (!p.doviP5Failed || p.doviP5Told || !p.primed) return
  p.doviP5Told = true
  globalThis.showStatus?.('Dolby Vision colours are not available in this browser', true)
}
