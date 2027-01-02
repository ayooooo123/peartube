// Shared chapter navigation, skip-intro/credits detection, storyboard sprite sheets, and chapter UI controller.

export const SKIP_INTRO_RE = /\b(intro|opening|theme|title\s+sequence|op)\b/i
export const SKIP_RECAP_RE = /\b(recap|previously\s+on)\b/i
export const SKIP_CREDITS_RE = /\b(credits|outro|ending|end\s+credits|preview|next\s+time)\b/i

export function skipChapterBounds (ch, durSec) {
  if (!ch || typeof ch !== 'object') return null
  const title = String(ch.title || ch.name || '').trim()
  const start = Number(ch.start ?? ch.startSec ?? ch.start_sec)
  let end = Number(ch.end ?? ch.endSec ?? ch.end_sec)
  if (!Number.isFinite(start) || start < 0) return null
  if (!Number.isFinite(end) || end <= start) end = durSec > start ? durSec : NaN
  if (!Number.isFinite(end) || end <= start) return null
  return { title, start, end }
}

export function detectSkipIntro (posSec, durSec, chapters, isEpisode) {
  if (!Number.isFinite(posSec) || !Number.isFinite(durSec) || durSec <= 0) return null
  const list = Array.isArray(chapters) ? chapters : []
  const maxStart = Math.min(durSec * 0.35, 600)
  let hasIntroChapter = false
  for (const ch of list) {
    const b = skipChapterBounds(ch, durSec)
    if (!b || !b.title) continue
    const len = b.end - b.start
    if (b.start > maxStart || len < 8 || len > 240) continue
    const isRecap = SKIP_RECAP_RE.test(b.title)
    const isIntro = !isRecap && SKIP_INTRO_RE.test(b.title)
    if (!isRecap && !isIntro) continue
    hasIntroChapter = true
    if (posSec >= b.start && posSec < b.end - 1.5) {
      const kind = isRecap ? 'recap' : 'intro'
      return {
        kind,
        label: isRecap ? 'Skip Recap' : 'Skip Intro',
        targetSec: b.end,
        key: kind + ':' + Math.round(b.start) + '-' + Math.round(b.end)
      }
    }
  }
  if (!hasIntroChapter && isEpisode && durSec >= 720 && posSec >= 0 && posSec < 95) {
    return {
      kind: 'intro',
      label: 'Skip Intro',
      targetSec: Math.min(posSec + 85, durSec - 30),
      key: 'intro:fallback'
    }
  }
  return null
}

export function detectSkipCredits (posSec, durSec, chapters, isEpisode, ...rest) {
  const [hasNext, nextTitle] = rest
  if (!hasNext) return null
  if (!Number.isFinite(posSec) || !Number.isFinite(durSec) || durSec <= 0) return null
  const list = Array.isArray(chapters) ? chapters : []
  const minStart = durSec * 0.65
  let hasCreditsChapter = false
  for (const ch of list) {
    const b = skipChapterBounds(ch, durSec)
    if (!b || !b.title) continue
    if (b.start < minStart || b.start >= durSec) continue
    if (!SKIP_CREDITS_RE.test(b.title)) continue
    hasCreditsChapter = true
    if (posSec >= b.start) {
      return {
        kind: 'credits',
        label: 'Skip Credits · Next Episode',
        nextTitle: nextTitle || '',
        key: 'credits:' + Math.round(b.start)
      }
    }
  }
  if (!hasCreditsChapter && isEpisode) {
    const remaining = durSec - posSec
    const longHit = durSec >= 900 && remaining <= 60 && posSec >= 60
    const shortHit = durSec >= 240 && remaining <= 30 && posSec >= 30
    if (longHit || shortHit) {
      return {
        kind: 'credits',
        label: 'Next Episode',
        nextTitle: nextTitle || '',
        key: 'credits:fallback'
      }
    }
  }
  return null
}

// chapter-nav:begin
// Chapter logic for the seek bar, Now card, filmstrip, and See all sheet. All times are seconds.
// Chapter bounds, the same rule on every surface: drop bad and duplicate starts and starts at or past the end;
// keep an explicit end clamped to the next start and the duration; else end at the next start, else the duration;
// a last chapter with neither stays open (end Infinity) until the duration is known; zero-length spans go.
export function chapterList (chapters, durSec) {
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

export function chapterGaps (list, durSec) {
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

// The chapter that holds the position, or -1 before the first chapter, in uncovered time, and after the last.
// The last chapter keeps its final instant, so a finished title still shows it.
export function currentChapterIndex (list, posSec) {
  for (const ch of list) {
    if (posSec >= ch.start && (posSec < ch.end || (ch.index === list.length - 1 && posSec === ch.end))) return ch.index
  }
  return -1
}

// The chapter the Now card names: the current one, else the next to start, else the last.
export function shownChapterIndex (list, posSec) {
  const idx = currentChapterIndex(list, posSec)
  if (idx >= 0 || !list.length) return idx
  const next = list.find(ch => ch.start > posSec)
  return next ? next.index : list.length - 1
}

// Watched means the furthest position ever reached (not the resume point) is at or past the chapter end.
// The end is always after the start, so a chapter never entered is never watched.
export function chapterWatched (ch, furthestSec) {
  return Number.isFinite(furthestSec) && furthestSec >= ch.end
}

// Old records have no far; their resume point is a known lower bound.
export function storedFurthest (w) {
  return w ? Math.max(Number(w.far) || 0, Number(w.at) || 0) : 0
}

// The skip prompts' classifiers name the tag.
export function chapterTag (title) {
  const t = String(title || '')
  if (SKIP_INTRO_RE.test(t)) return 'Intro'
  if (SKIP_RECAP_RE.test(t)) return 'Recap'
  if (SKIP_CREDITS_RE.test(t)) return 'Credits'
  return ''
}
// chapter-nav:end

// chapter-frames:begin
// Where a library entry came from: the Discover YouTube page it was added from, kept in this browser only. Only a
// Discover clip id counts: the relay makes it from the page URL (clip:<16 hex>), so it names that source alone. A
// shared catalog id (imdb:, a show) can hold files from other sources, so those entries keep the fallback tiles.
const ENTRY_SOURCE_KEY = 'peartube-entry-source'
const ENTRY_SOURCE_MAX = 500
export function entrySources () {
  try {
    const v = JSON.parse(localStorage.getItem(ENTRY_SOURCE_KEY) || '{}')
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
  } catch (err) {
    globalThis.console?.debug?.('entrySources parse:', err)
    return {}
  }
}
export function isYoutubePageUrl (url) {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && ['www.youtube.com', 'youtube.com', 'm.youtube.com', 'youtu.be'].includes(u.hostname)
  } catch (err) {
    globalThis.console?.debug?.('isYoutubePageUrl:', err)
    return false
  }
}
const SOURCE_ID_RE = /^clip:[0-9a-f]{16}$/
export function rememberEntrySource (acquireId, url) {
  if (typeof acquireId !== 'string' || !SOURCE_ID_RE.test(acquireId.toLowerCase()) || !isYoutubePageUrl(url)) return
  const all = entrySources()
  const id = acquireId.toLowerCase()
  delete all[id]
  all[id] = url
  const keys = Object.keys(all)
  for (let i = 0; i < keys.length - ENTRY_SOURCE_MAX; i++) delete all[keys[i]]
  try {
    localStorage.setItem(ENTRY_SOURCE_KEY, JSON.stringify(all))
  } catch (err) {
    globalThis.console?.debug?.('rememberEntrySource save:', err)
  }
}
export function entrySourceUrl (entry) {
  const id = entry && typeof entry.id === 'string' && SOURCE_ID_RE.test(entry.id.toLowerCase()) ? entry.id.toLowerCase() : ''
  const url = id ? entrySources()[id] : ''
  return isYoutubePageUrl(url) ? url : ''
}
// A frame a little into the chapter skips the fade at its first second.
export function chapterFrameTime (ch) { return ch.start + Math.min(5, (ch.end - ch.start) / 4) }
// One cell of a storyboard sprite sheet: sheet path, grid cell, and the pixel crop inside the sheet.
export function storyboardFrame (sb, tSec) {
  if (!sb || !(sb.intervalMs > 0) || !(sb.count > 0) || !(sb.cols > 0) || !(sb.rows > 0) || !Array.isArray(sb.sheets)) return null
  const per = sb.cols * sb.rows
  const idx = Math.min(sb.count - 1, Math.max(0, Math.floor((tSec * 1000) / sb.intervalMs)))
  const sheet = Math.floor(idx / per)
  if (!sb.sheets[sheet]) return null
  const cell = idx % per
  const col = cell % sb.cols
  const row = Math.floor(cell / sb.cols)
  return { url: sb.sheets[sheet], col, row, cols: sb.cols, x: col * sb.width, y: row * sb.height, w: sb.width, h: sb.height }
}
// After playback starts: one storyboardOnly watch call for an entry with a known source. The relay answers null
// while a privacy mode blocks clearnet metadata; every sheet must be a relay path.
export async function loadEntryStoryboard (p, onReady) {
  const url = entrySourceUrl(p.entry)
  if (!url || p.storyboardAsked) return
  p.storyboardAsked = true
  let res = null
  try {
    res = await globalThis.api('/v1/discover/watch', { body: { url, storyboardOnly: true } })
  } catch (err) {
    globalThis.console?.debug?.('loadEntryStoryboard:', err)
    return
  }
  const sb = res && res.storyboard
  if (!sb || !Array.isArray(sb.sheets) || sb.sheets.length === 0 || !sb.sheets.every(globalThis.isRelayThumbPath)) return
  p.storyboard = sb
  onReady()
}
// Sheets are owner-only on the relay, so a plain img src fails behind a token: each sheet is fetched once with the
// token and shown from a blob URL. Null until it loads (or when it fails); onReady runs once it is there.
export function chapterSheetUrl (p, path, onReady) {
  if (!p.sheetUrls) p.sheetUrls = new Map()
  if (p.sheetUrls.has(path)) return p.sheetUrls.get(path)
  p.sheetUrls.set(path, null)
  fetch(path, { headers: globalThis.authHeaders() })
    .then(res => (res.status === 200 ? res.blob() : null))
    .then(blob => {
      if (!blob) return
      const u = URL.createObjectURL(blob)
      if (p.sheetsClosed) { URL.revokeObjectURL(u); return }
      p.sheetUrls.set(path, u)
      onReady()
    })
    .catch(err => globalThis.console?.debug?.('chapterSheetUrl:', err))
  return null
}
export function releaseChapterSheets (p) {
  p.sheetsClosed = true
  for (const u of p.sheetUrls ? p.sheetUrls.values() : []) if (u) URL.revokeObjectURL(u)
}
// The frame source for a chapter tile: storyboard sprites (Discover YouTube). A relay chapter sheet or a one-frame
// decode answers here later. Null means the tile keeps its fallback (the chapter number on a tint).
export const chapterFrameSource = {
  frameFor (p, ch) { return storyboardFrame(p && p.storyboard, chapterFrameTime(ch)) }
}
// Puts the frame into one tile once its sheet is there. The sheet is scaled so one cell fills the tile.
export function fillChapterFrame (p, el, ch, onReady) {
  if (el.querySelector('img')) return
  const f = chapterFrameSource.frameFor(p, ch)
  if (!f) return
  el.style.aspectRatio = f.w + ' / ' + f.h
  const src = chapterSheetUrl(p, f.url, onReady)
  if (!src) return
  const img = document.createElement('img')
  img.alt = ''
  img.decoding = 'async'
  img.src = src
  img.style.cssText = 'position:absolute;max-width:none;height:auto;width:' + (f.cols * 100) + '%;left:' + (-f.col * 100) + '%;top:' + (-f.row * 100) + '%'
  img.onerror = () => img.remove()
  el.insertBefore(img, el.querySelector('.p-ch-at'))
}
// When the storyboard or a sheet arrives: only the images of the tiles on screen change, so the focused chapter
// button and the scroll of the strip stay where the user left them.
export function paintChapterFrames (p, root, list) {
  for (const el of root.querySelectorAll('.p-ch-frame[data-ch]')) {
    const ch = list[Number(el.dataset.ch)]
    if (ch) fillChapterFrame(p, el, ch, () => paintChapterFrames(p, root, list))
  }
}
// chapter-frames:end

export function createChapterUi (deps) {
  const {
    $, h, fmtClock, fmtEndsAtClock, plural, timeLeft, getPlayer, isOverlayOpen,
    hasNextQueued, nextQueuedVideo, getStoredWatch, prewarmSeek, seekTo
  } = deps

  function hideSkip () {
    const box = $('pSkipPrompt')
    if (box) box.hidden = true
    const cur = getPlayer()
    if (cur) {
      cur.activeSkipPrompt = null
      cur.lastSkipKey = ''
      cur.lastSkipText = ''
    }
  }

  function updateSkip (p, now) {
    const box = p?.dom?.skipPrompt || $('pSkipPrompt')
    const btn = p?.dom?.skipActBtn || $('pSkipActBtn')
    if (!box || !btn || !p) return
    if (!p.primed || p.ended || !(p.duration > 0)) {
      if (p.lastSkipKey || !box.hidden) hideSkip()
      return
    }
    const chapters = (p.manifest && Array.isArray(p.manifest.chapters) && p.manifest.chapters) ||
      (p.entry && Array.isArray(p.entry.chapters) && p.entry.chapters) || []
    let prompt = detectSkipIntro(now, p.duration, chapters, p.isEpisode)
    if (!prompt && hasNextQueued()) {
      prompt = detectSkipCredits(now, p.duration, chapters, p.isEpisode, true, '')
      if (prompt) {
        const next = nextQueuedVideo()
        if (next) prompt.nextTitle = next.title || 'Next episode'
        else prompt = null
      }
    }
    if (prompt && p.dismissedSkipKeys && p.dismissedSkipKeys.has(prompt.key)) prompt = null
    p.activeSkipPrompt = prompt
    const nextKey = prompt ? prompt.key : ''
    const nextText = prompt ? prompt.label : ''
    if (nextKey === p.lastSkipKey && nextText === p.lastSkipText) return
    p.lastSkipKey = nextKey
    p.lastSkipText = nextText
    if (prompt) {
      btn.textContent = nextText
      btn.title = prompt.nextTitle ? 'Up next: ' + prompt.nextTitle : nextText
      box.hidden = false
      if (!isOverlayOpen() && !$('playerModal').classList.contains('mini')) {
        btn.focus({ preventScroll: true })
      }
    } else {
      box.hidden = true
    }
  }

  function refreshFrames (p) {
    if (getPlayer() === p) paintChapterFrames(p, $('playerModal'), playerChapters(p))
  }

  function chapterFrameEl (p, ch, done) {
    const el = h('div', { class: 'p-ch-frame', 'data-ch': String(ch.index) }, h('span', { class: 'p-ch-num' }, String(ch.index + 1)))
    el.append(h('span', { class: 'p-ch-at' }, fmtClock(ch.start)))
    if (done) el.append(h('span', { class: 'p-ch-check', 'aria-label': 'Watched' }, '✓'))
    fillChapterFrame(p, el, ch, () => refreshFrames(p))
    return el
  }

  function playerChapters (p) {
    const src = (p.manifest && Array.isArray(p.manifest.chapters) && p.manifest.chapters.length && p.manifest.chapters) ||
      (p.entry && Array.isArray(p.entry.chapters) && p.entry.chapters.length && p.entry.chapters) ||
      (p.entry && p.entry._discoverWatch && Array.isArray(p.entry._discoverWatch.chapters) && p.entry._discoverWatch.chapters) || []
    if (p.chapterSrc !== src || p.chapterDur !== p.duration) {
      p.chapterSrc = src
      p.chapterDur = p.duration
      p.chapterList = chapterList(src, p.duration)
      p.chapterUiKey = ''
      const gaps = chapterGaps(p.chapterList, p.duration)
      const marks = () => gaps.map(at => {
        const gap = h('span')
        gap.style.left = (at * 100) + '%'
        return gap
      })
      $('pSeekSegs').replaceChildren(...marks())
      $('pMiniSeekSegs').replaceChildren(...marks())
      $('pChaptersBtn').hidden = gaps.length === 0
      if (!gaps.length) closeViews()
    }
    return p.chapterList
  }

  function chapterFurthest (p, now) {
    p.furthest = Math.max(p.furthest || 0, storedFurthest(getStoredWatch(p.entry)), now || 0)
    return p.furthest
  }

  function chapterTitleLine (ch) {
    const tag = chapterTag(ch.title)
    return h('div', { class: 'p-ch-title', title: ch.title }, (ch.index + 1) + ' ' + ch.title, tag ? h('span', { class: 'p-ch-tag' }, tag) : null)
  }

  function chapterBtnAttrs (cls, ch, curIdx, done, extra) {
    return {
      class: cls + (ch.index === curIdx ? ' cur' : '') + (done ? ' done' : ''),
      'data-ch': ch.index,
      onpointerenter: () => prewarmSeek(ch.start, false),
      onpointerdown: () => prewarmSeek(ch.start, true),
      onclick: () => seekTo(ch.start),
      ...extra
    }
  }

  function renderPanel (p, list, idx, far, mode) {
    const cur = list[idx], next = list[cur.index + 1]
    const now = h('div', { class: 'p-ch-now' },
      chapterFrameEl(p, cur, false),
      h('div', { style: 'display:grid;gap:4px;min-width:0' },
        h('div', null, h('span', { class: 'p-ch-pill' }, mode + ' · ' + (cur.index + 1) + ' of ' + list.length)),
        chapterTitleLine(cur),
        h('div', { class: 'p-ch-prog' }, h('i', { 'data-ch-prog': cur.index })),
        h('div', { class: 'p-ch-sub', 'data-ch-left': cur.index, 'data-ch-ends': '1' })),
      next ? h('button', { class: 'p-ch-next', 'aria-label': 'Next chapter: ' + next.title, onpointerenter: () => prewarmSeek(next.start, false), onpointerdown: () => prewarmSeek(next.start, true), onclick: () => seekTo(next.start) }, 'Next ⏭', h('b', null, fmtClock(next.start))) : h('span'))
    const strip = h('div', { class: 'p-ch-strip', role: 'list', 'aria-label': 'Chapters' },
      list.map(ch => {
        const done = ch.index !== cur.index && chapterWatched(ch, far)
        return h('button', chapterBtnAttrs('p-ch-card', ch, cur.index, done, { role: 'listitem' }),
          chapterFrameEl(p, ch, done), chapterTitleLine(ch),
          ch.index === cur.index
            ? [h('div', { class: 'p-ch-sub', 'data-ch-left': ch.index }), h('div', { class: 'p-ch-prog' }, h('i', { 'data-ch-prog': ch.index }))]
            : h('div', { class: 'p-ch-sub' }, fmtClock(ch.end - ch.start)))
      }),
      h('button', { class: 'btn quiet p-ch-all', onclick: () => openSheet() }, 'See all'))
    $('pChapters').replaceChildren(now, strip)
    const card = strip.querySelector('.p-ch-card.cur')
    if (card) strip.scrollLeft = Math.max(0, card.offsetLeft - (strip.clientWidth - card.clientWidth) / 2)
  }

  function renderSheet (p, list, idx, far, now) {
    const cur = list[idx]
    let watchedLead = 0
    while (watchedLead < cur.index && chapterWatched(list[watchedLead], far)) watchedLead++
    const fold = watchedLead >= 2 && !p.chapterSheetUnfold
    const longest = Math.max(...list.map(ch => ch.end - ch.start))
    const rows = list.filter(ch => !fold || ch.index >= watchedLead).map(ch => {
      const done = ch.index !== cur.index && chapterWatched(ch, far), len = ch.end - ch.start
      const lenBar = h('i'); lenBar.style.width = Math.max(4, (len / longest) * 100) + '%'
      return h('button', chapterBtnAttrs('p-cs-row', ch, cur.index, done),
        chapterFrameEl(p, ch, done),
        h('div', { style: 'min-width:0' },
          chapterTitleLine(ch),
          ch.index === cur.index
            ? h('div', { class: 'p-ch-sub', 'data-ch-left': ch.index, 'data-ch-playing': '1' })
            : h('div', { class: 'p-ch-sub' }, fmtClock(ch.start) + ' · ' + fmtClock(len)),
          h('div', { class: 'p-cs-len' }, lenBar)))
    })
    $('pChapterSheet').replaceChildren(
      h('header', null,
        h('div', null, h('h3', null, 'Chapters'),
          h('div', { class: 'p-ch-sub' }, plural(list.length, 'chapter', 'chapters') + ' · ' + timeLeft(p.duration).replace(/ left$/, '') + ' · ' + fmtClock(Math.max(0, p.duration - now)) + ' left')),
        h('button', { class: 'btn quiet', 'aria-label': 'Close chapters', onclick: () => closeSheet() }, '×')),
      fold ? h('div', { class: 'p-cs-fold' }, 'Chapters 1–' + watchedLead + ' watched',
        h('button', { class: 'btn quiet', onclick: () => { p.chapterSheetUnfold = true; p.chapterUiKey = ''; updateUi(p, p.currentMediaTime()) } }, 'Show')) : null,
      rows)
  }

  function formatChapterLeft (el, { live, ahead, start, left, now }) {
    if (ahead) return 'Starts in ' + fmtClock(start - now)
    if (!live) return 'Ended'
    const prefix = el.dataset.chPlaying ? 'Playing · ' : ''
    const suffix = el.dataset.chEnds ? ' · ends ' + fmtEndsAtClock(left) : ''
    return prefix + fmtClock(left) + ' left' + suffix
  }

  // Runs once a second from the player tick: a full redraw only when the chapter or the watched set changes.
  function updateUi (p, now) {
    const list = playerChapters(p)
    const panelOpen = !$('pChapters').hidden
    const sheetOpen = !$('pChapterSheet').hidden
    if (list.length < 2 || (!panelOpen && !sheetOpen)) return
    const far = chapterFurthest(p, now)
    const idx = shownChapterIndex(list, now)
    const ch = list[idx]
    const live = currentChapterIndex(list, now) === idx
    const ahead = !live && ch.start > now
    let mode = 'ENDED'
    if (live) mode = 'NOW'
    else if (ahead) mode = 'UP NEXT'
    const watched = list.reduce((n, c) => n + (chapterWatched(c, far) ? 1 : 0), 0)
    const key = idx + ':' + mode + ':' + watched + ':' + panelOpen + ':' + sheetOpen + ':' + Boolean(p.chapterSheetUnfold)
    if (key !== p.chapterUiKey) {
      p.chapterUiKey = key
      if (panelOpen) renderPanel(p, list, idx, far, mode)
      if (sheetOpen) renderSheet(p, list, idx, far, now)
    }
    const left = Math.max(0, ch.end - now)
    let frac = 1
    if (live) frac = Math.min(1, Math.max(0, (now - ch.start) / (ch.end - ch.start)))
    else if (ahead) frac = 0
    for (const el of $('playerModal').querySelectorAll('[data-ch-prog]')) el.style.width = (frac * 100) + '%'
    for (const el of $('playerModal').querySelectorAll('[data-ch-left]')) {
      el.textContent = formatChapterLeft(el, { live, ahead, start: ch.start, left, now })
    }
  }

  function openSheet () {
    const cur = getPlayer()
    if (!cur) return
    $('pChapterSheet').hidden = false
    cur.chapterUiKey = ''
    updateUi(cur, cur.currentMediaTime())
    $('pChapterSheet').querySelector('.p-cs-row.cur')?.scrollIntoView({ block: 'center' })
  }

  function closeSheet () {
    $('pChapterSheet').hidden = true
    if (!$('pChapters').hidden) $('pChapters').querySelector('.p-ch-all')?.focus({ preventScroll: true })
  }

  function closeViews () {
    $('pChapters').hidden = true
    $('pChapterSheet').hidden = true
    $('pChaptersBtn').setAttribute('aria-expanded', 'false')
  }

  return { hideSkip, updateSkip, refreshFrames, playerChapters, updateUi, openSheet, closeSheet, closeViews }
}
