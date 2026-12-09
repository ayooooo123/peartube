// Text (DOM) and bitmap (PGS / VobSub / DVB RGBA canvas) subtitle cue renderer.

export function createSubtitleOverlay(subCanvas, subText) {
  const subCtx = subCanvas.getContext('2d')
  let cues = []
  let bmpDrawn = false

  function clear() {
    cues = []
    subText.textContent = ''
    if (bmpDrawn || subCanvas.width > 0) {
      subCtx.clearRect(0, 0, subCanvas.width, subCanvas.height)
      bmpDrawn = false
    }
  }

  function pushText(start, end, text) {
    cues.push({ kind: 'text', start, end, text })
  }

  function pushBitmap(cue) {
    cues.push({ kind: 'bitmap', ...cue })
  }

  function render(now) {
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
    if (!activeBmp) {
      if (bmpDrawn) {
        subCtx.clearRect(0, 0, subCanvas.width, subCanvas.height)
        bmpDrawn = false
      }
      return
    }
    if (subCanvas.width !== activeBmp.cw || subCanvas.height !== activeBmp.ch) {
      subCanvas.width = activeBmp.cw
      subCanvas.height = activeBmp.ch
    }
    subCtx.clearRect(0, 0, subCanvas.width, subCanvas.height)
    if (activeBmp.w > 0 && activeBmp.h > 0) {
      subCtx.putImageData(
        new ImageData(new Uint8ClampedArray(activeBmp.buf), activeBmp.w, activeBmp.h),
        activeBmp.x,
        activeBmp.y
      )
      bmpDrawn = true
    }
  }

  return { clear, pushText, pushBitmap, render }
}
