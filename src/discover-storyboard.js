// YouTube storyboards: sprite sheets of small frames at a fixed interval, used for chapter frames.
// Sheet URLs go through `registerThumb`, so clients fetch them via `/v1/discover/thumb/:token`.

// Parses the InnerTube `storyboards.playerStoryboardSpecRenderer.spec` string:
//   baseUrl|w#h#count#cols#rows#intervalMs#nameTemplate#sigh|w#h#...
// Level N (0-based, in spec order) fills `$L`; the name template (`$M` = sheet index) fills `$N`.
// Picks the largest level no wider than `maxWidth` whose sheet count fits `maxSheets`.
export function parseYoutubeStoryboard(
  spec,
  durationSec = 0,
  { maxWidth = 320, maxSheets = 200 } = {}
) {
  const parts = String(spec || '').split('|')
  const base = parts[0]
  if (!/^https?:\/\//i.test(base) || parts.length < 2) return null
  const levels = []
  for (let i = 1; i < parts.length; i++) {
    const [w, h, count, cols, rows, interval, name, sigh] = parts[i].split('#')
    const lv = {
      level: i - 1,
      width: Number(w),
      height: Number(h),
      count: Number(count),
      cols: Number(cols),
      rows: Number(rows),
      intervalMs: Number(interval),
      name: String(name || ''),
      sigh: String(sigh || '')
    }
    if (
      ![lv.width, lv.height, lv.count, lv.cols, lv.rows].every(
        (n) => Number.isInteger(n) && n > 0
      ) ||
      !lv.name
    )
      continue
    lv.sheetCount = lv.name.includes('$M') ? Math.ceil(lv.count / (lv.cols * lv.rows)) : 1
    if (lv.sheetCount === 1 && lv.count > lv.cols * lv.rows) continue
    levels.push(lv)
  }
  const fits = levels.filter((lv) => lv.width <= maxWidth && lv.sheetCount <= maxSheets)
  const pick = fits.sort((a, b) => b.width - a.width)[0]
  if (!pick) return null
  // A zero interval means the frames spread evenly over the whole duration.
  const intervalMs =
    pick.intervalMs > 0 ? pick.intervalMs : Math.round((durationSec * 1000) / pick.count)
  if (!(intervalMs > 0)) return null
  const levelBase = base.replace('$L', String(pick.level))
  const sheets = []
  for (let m = 0; m < pick.sheetCount; m++) {
    const url = levelBase.replace('$N', pick.name.replace('$M', String(m)))
    sheets.push(pick.sigh ? `${url}${url.includes('?') ? '&' : '?'}sigh=${pick.sigh}` : url)
  }
  return {
    width: pick.width,
    height: pick.height,
    cols: pick.cols,
    rows: pick.rows,
    count: pick.count,
    intervalMs,
    sheets
  }
}

export function youtubeStoryboardFromPlayer(playerData, durationSec, registerThumb) {
  const sb = parseYoutubeStoryboard(
    playerData?.storyboards?.playerStoryboardSpecRenderer?.spec,
    durationSec
  )
  if (!sb) return null
  const sheets = sb.sheets.map(registerThumb)
  return sheets.every(Boolean) ? { ...sb, sheets } : null
}

// Waits a short, bounded time for a parallel InnerTube player fetch so frames never delay the watch reply much.
export async function withYoutubeStoryboard(result, playerP, registerThumb, waitMs) {
  if (!playerP) return result
  let timer
  const playerData = await Promise.race([
    playerP,
    new Promise((resolve) => {
      timer = setTimeout(resolve, waitMs, null)
    })
  ])
  clearTimeout(timer)
  const storyboard = youtubeStoryboardFromPlayer(playerData, result.duration || 0, registerThumb)
  return storyboard ? { ...result, storyboard } : result
}
