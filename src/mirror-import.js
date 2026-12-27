import {
  createReadStream,
  existsSync,
  lstatSync,
  readdirSync,
  rmdirSync,
  statSync,
  unlinkSync
} from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import b4a from 'b4a'
import { readJsonState, writeJsonState } from './state-file.js'
import { logger } from '#logger'
import { ALBUM_PIN, MIRRORED_LIST } from './providers/staging.js'
import {
  inferMediaMeta,
  landedFile,
  isRecordedFile,
  sameFile,
  readTags,
  listMedia,
  albumFor
} from './mirror-files.js'

export function registerImports({
  node,
  register,
  storage,
  watchDir,
  mirrorChannel,
  importWaitMs,
  isClosed
}) {
  const watchStateFile = join(storage, 'mirror-watch.json')
  let watchLedger = {}
  try {
    watchLedger = readJsonState(watchStateFile, {
      onMissing: () => ({}),
      validate: (val) => val !== null && typeof val === 'object' && !Array.isArray(val)
    })
  } catch (err) {
    logger.error('mirror watch ledger load failed:', err?.message || err)
  }

  function saveWatchLedger() {
    writeJsonState(watchStateFile, watchLedger, { mode: 0o600 })
  }

  const stagingDir = join(storage, 'staging')
  let scanningWatchDir = false
  // Ledger keys of files whose channel write ran past its limit and still runs: no scan puts them a second time.
  const lateWrites = new Set()
  async function scanFolder(dir, ctx, prefix = '') {
    if (!dir || !existsSync(dir)) return { scanned: 0, ingested: 0, items: [] }
    if (scanningWatchDir) return { scanned: 0, ingested: 0, busy: true, items: [] }
    scanningWatchDir = true
    try {
      const files = listMedia(resolve(dir))
      // Nested folders are albums, so each is identified once; root files are handled one at a time as before.
      const albums = new Map()
      for (const f of files) if (f.dir && !albums.has(f.dir)) albums.set(f.dir, [])
      for (const f of files) if (f.dir) albums.get(f.dir).push(f)
      // A file already recorded under its base name (every import before this change) keeps that key, so an existing
      // mirror-watch.json is not invalidated and nothing already imported is ingested a second time.
      const ledgerKey = (f) => prefix + f.rel
      const unchanged = (f) => {
        if (lateWrites.has(ledgerKey(f))) return true
        const prev =
          watchLedger[ledgerKey(f)] || (f.dir || prefix ? null : watchLedger[basename(f.rel)])
        return Boolean(prev && prev.size === f.st.size && prev.mtimeMs === Math.trunc(f.st.mtimeMs))
      }
      // An album is identified only when it has a file to import: reading every imported album's tags on each 60 s
      // poll read 1 MiB per file, synchronously, for nothing.
      const identities = new Map()
      for (const [name, group] of albums)
        if (!group.every(unchanged))
          identities.set(name, await albumFor(group, resolve(dir), ledgerKey, watchLedger))
      let scanned = 0
      const ingested = []
      const failed = []
      const late = []
      for (const f of files) {
        const { rel, dir: album, full, st } = f
        if (isClosed()) break
        scanned++
        if (unchanged(f)) continue
        const key = ledgerKey(f)
        let sidecar = null
        const sidecarPath = `${full}.json`
        if (existsSync(sidecarPath)) {
          try {
            sidecar = readJsonState(sidecarPath, { quarantine: false })
          } catch (err) {
            logger.debug('mirror sidecar read failed:', err?.message || err)
          }
        }
        // One bad file must not stop the album or the scan: an id `put` rejects would otherwise abort every later file
        // on every poll. The failure is reported in the result, not thrown.
        try {
          const tags = album ? readTags(full) : null
          // A file with no track number of its own takes the place it holds in the folder, so a folder of untagged
          // rips still numbers its tracks 1..n instead of every one of them landing on track 1.
          const position = album ? albums.get(album).findIndex((f) => f.rel === rel) + 1 : 0
          const meta = inferMediaMeta(
            full,
            sidecar,
            tags,
            album ? { ...identities.get(album), position } : null
          )
          const op = await ctx.ingestStream({
            id: meta.id,
            title: meta.title,
            stream: createReadStream(full),
            channel: mirrorChannel,
            music: meta.music || null
          })
          recordIngest(key, st, op)
          ingested.push({
            file: basename(rel),
            rel,
            id: op.id,
            title: op.title,
            size: op.size,
            sha256: op.sha256
          })
        } catch (err) {
          // A write past its limit is recorded once it lands; one that fails leaves the file for the next scan.
          if (err?.late) {
            lateWrites.add(key)
            // `written` settles once the ledger is up to date. A write that lands is recorded only while the file
            // still holds the bytes that landed (`landedFile`), as the file was read: a file put under the name
            // meanwhile is not recorded, so the next scan adds it, and a file whose mtime alone changed is not written
            // again.
            const written = err.late
              .then(async (op) => {
                try {
                  const read = op && (await landedFile(full, op.sha256))
                  if (read) recordIngest(key, read, op)
                } catch (lateErr) {
                  logger.warn('mirror late ledger save failed:', lateErr?.message)
                }
                return op
              })
              .finally(() => lateWrites.delete(key))
            late.push({ file: basename(rel), rel, error: err.message, written })
          } else failed.push({ file: basename(rel), rel, error: err?.message || String(err) })
        }
      }
      // `late`: files whose channel write still runs (not failed); `written` settles with the op once it lands, or null.
      return { scanned, ingested: ingested.length, failed, items: ingested, late }
    } finally {
      scanningWatchDir = false
    }
  }

  function recordIngest(key, st, op) {
    watchLedger[key] = {
      size: st.size,
      mtimeMs: Math.trunc(st.mtimeMs),
      id: op.id,
      blobs: op.blobs,
      sha256: op.sha256,
      ingestedAt: Date.now()
    }
    saveWatchLedger()
  }

  // A provider's finished files and their import as one step. `place` (synchronous) moves the files into the import
  // folder only once no other scan holds it, and the scan starts in the same tick, so no other scan sees a
  // half-placed album. While it waits nothing is placed: a save that is cancelled, or that gives up after `waitMs`
  // (a first import of a large folder can run for hours), leaves nothing behind.
  // `awaitLate`: wait for writes that ran past their limit (after the folder is free again), so a slow write is
  // reported as imported once it lands, not as failed. A caller that tracks `late` itself passes false. A write that
  // never lands must not hold this save, the saves queued behind it, or a stop: the wait ends after `waitMs` more, or
  // at a cancel or a close. A write that still runs then stays in `late`: no scan puts its file again (`lateWrites`),
  // and the ledger records it once it lands.
  async function placeAndScan(
    dir,
    ctx,
    prefix,
    place,
    { cancelled = () => false, waitMs = importWaitMs, awaitLate = true } = {}
  ) {
    const end = Date.now() + waitMs
    while (scanningWatchDir) {
      if (isClosed() || cancelled()) throw new Error('Cancelled')
      if (Date.now() >= end)
        throw Object.assign(
          new Error(
            `Another import has held the folder for ${Math.ceil(waitMs / 1000)} s. Nothing was saved; try again when it finishes.`
          ),
          { status: 503 }
        )
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    // The folder also comes free when the relay closes (the running import stops between files) or the job was
    // cancelled in the last moment of the wait: neither may place anything.
    if (isClosed() || cancelled()) throw new Error('Cancelled')
    place()
    const scan = await scanFolder(dir, ctx, prefix)
    // The sha256 that the ledger records for `rel` (in `dir`) when the record matches the file as it now is, or null.
    // A scan also skips a file whose write still runs (`lateWrites`): that file is not recorded.
    scan.recorded = (rel) => {
      const prev = watchLedger[prefix + rel]
      const st = prev && statSync(join(dir, rel), { throwIfNoEntry: false })
      return st && prev.size === st.size && prev.mtimeMs === Math.trunc(st.mtimeMs)
        ? prev.sha256
        : null
    }
    if (!awaitLate || !scan.late?.length) return scan
    const ops = scan.late.map(() => undefined)
    const landed = Promise.all(
      scan.late.map((it, i) =>
        it.written.then((op) => {
          ops[i] = op
        })
      )
    )
    let waiting = true
    const lateEnd = Date.now() + waitMs
    const bound = (async () => {
      while (waiting && !isClosed() && !cancelled() && Date.now() < lateEnd)
        await new Promise((resolve) => setTimeout(resolve, 100))
    })()
    await Promise.race([landed, bound])
    waiting = false
    const items = [...scan.items]
    const failed = [...scan.failed]
    const late = []
    scan.late.forEach((it, i) => {
      const { file, rel } = it
      const op = ops[i]
      if (op)
        items.push({ file, rel, id: op.id, title: op.title, size: op.size, sha256: op.sha256 })
      else if (op === null) failed.push({ file, rel, error: 'Adding to the library failed.' })
      else late.push(it)
    })
    return { ...scan, ingested: items.length, failed, items, late }
  }

  // The folder comes only from the host (PEARTUBE_WATCH_DIR), never from a run's payload: the API must not be able to
  // point the relay at another folder on its disk.
  register({
    name: 'watch-dir',
    description:
      'Ingests media files dropped into the import folder (PEARTUBE_WATCH_DIR) once, tracking fingerprints in mirror-watch.json',
    async run(_payload, ctx) {
      const hasStaging =
        existsSync(stagingDir) && resolve(stagingDir) !== (watchDir ? resolve(watchDir) : '')
      if (!watchDir && !hasStaging)
        return {
          skipped: true,
          reason: 'watch_dir_not_configured',
          scanned: 0,
          ingested: 0,
          items: []
        }
      const a = watchDir ? await scanFolder(watchDir, ctx) : { scanned: 0, ingested: 0, items: [] }
      const b = hasStaging
        ? await scanFolder(stagingDir, ctx, 'staging:')
        : { scanned: 0, ingested: 0, items: [] }
      return {
        scanned: (a.scanned || 0) + (b.scanned || 0),
        ingested: (a.ingested || 0) + (b.ingested || 0),
        ...(a.busy || b.busy ? { busy: true } : {}),
        items: [...(a.items || []), ...(b.items || [])]
      }
    },
    async poll(ctx) {
      const hasStaging =
        existsSync(stagingDir) && resolve(stagingDir) !== (watchDir ? resolve(watchDir) : '')
      if (!watchDir && !hasStaging) return null
      const a = watchDir ? await scanFolder(watchDir, ctx) : null
      const b = hasStaging ? await scanFolder(stagingDir, ctx, 'staging:') : null
      if (!a && !b) return null
      return {
        scanned: (a?.scanned || 0) + (b?.scanned || 0),
        ingested: (a?.ingested || 0) + (b?.ingested || 0),
        items: [...(a?.items || []), ...(b?.items || [])]
      }
    },
    // /v1/plugins is public: say whether a folder is watched, never which.
    info: () => ({ watching: Boolean(watchDir), trackedFiles: Object.keys(watchLedger).length })
  })

  // After the owner removed announces (POST /v1/entries/remove): each `{ id, sha256 }` this relay imported from a
  // folder loses its file and its mirror-watch.json row when this relay mirrored that file, so the next scan has
  // nothing to import again. Mirrored means: it sits in `<storage>/staging`, or its album folder's MIRRORED_LIST
  // names it. Only a folder with no list goes by its ALBUM_PIN (only a mirror writes one; mirrors made before
  // MIRRORED_LIST existed have the pin and no list): a list decides even when it is empty, and a list that cannot be
  // read keeps every file. A file the owner put in the import folder stays, and so does its row: the
  // row matches the untouched file, which keeps the scan from importing it again until the file changes. An album
  // folder left with no files is removed with its pin. Scans wait while this runs. Returns `id/sha256` ->
  // 'deleted' | 'kept' for each file it found.
  function mirroredHere(full, root) {
    const folder = dirname(full)
    if (resolve(folder) === resolve(root)) return false
    try {
      const list = readJsonState(join(folder, MIRRORED_LIST), {
        onMissing: () => null,
        quarantine: false,
        validate: (val) => Array.isArray(val)
      })
      if (list) return list.includes(basename(full))
    } catch (err) {
      logger.debug('mirror list read failed, keeping the file:', err?.message || err)
      return false
    }
    return existsSync(join(folder, ALBUM_PIN))
  }
  function dropEmptyAlbumFolder(folder, root) {
    if (resolve(folder) === resolve(root)) return
    try {
      const list = join(folder, MIRRORED_LIST)
      const left = readdirSync(folder)
      if (left.some((n) => n !== ALBUM_PIN && n !== MIRRORED_LIST)) {
        if (left.includes(MIRRORED_LIST)) {
          const existing = readJsonState(list, {
            onMissing: () => null,
            validate: (val) => Array.isArray(val)
          })
          if (existing) {
            writeJsonState(
              list,
              existing.filter((n) => left.includes(n)),
              { spaces: 0 }
            )
          }
        }
        return
      }
      for (const n of left) unlinkSync(join(folder, n))
      rmdirSync(folder)
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        logger.debug('mirror empty album cleanup failed:', err?.message || err)
      }
    }
  }

  // A replacement at the same path is not ours to delete. A missing file only needs ledger cleanup.
  async function removeRecordedFile(full, row, root) {
    try {
      if (!(await isRecordedFile(full, row, root))) return false
      unlinkSync(full)
      return true
    } catch (err) {
      return err?.code === 'ENOENT'
    }
  }

  async function forgetImported(gone) {
    const want = new Set(gone.map((g) => `${g.id}/${g.sha256}`))
    const out = new Map()
    for (let i = 0; scanningWatchDir && i < 600; i++)
      await new Promise((resolve) => setTimeout(resolve, 100))
    scanningWatchDir = true
    try {
      let changed = false
      for (const [ledgerKey, row] of Object.entries(watchLedger)) {
        const fk = `${row.id}/${row.sha256}`
        if (!want.has(fk)) continue
        const staged = ledgerKey.startsWith('staging:')
        const root = staged ? stagingDir : watchDir
        const full = root ? resolve(root, staged ? ledgerKey.slice(8) : ledgerKey) : ''
        const inside = full && full.startsWith(resolve(root) + sep)
        if (
          !inside ||
          !(staged || mirroredHere(full, root)) ||
          !(await removeRecordedFile(full, row, root))
        ) {
          if (!out.has(fk)) out.set(fk, 'kept')
          continue
        }
        try {
          unlinkSync(`${full}.json`)
        } catch (err) {
          if (err?.code !== 'ENOENT') {
            logger.debug('mirror sidecar unlink failed:', err?.message || err)
          }
        }
        delete watchLedger[ledgerKey]
        changed = true
        dropEmptyAlbumFolder(dirname(full), root)
        out.set(fk, 'deleted')
      }
      if (changed) saveWatchLedger()
    } finally {
      scanningWatchDir = false
    }
    return out
  }

  // A catalog row can report owned bytes even when the blocks are missing. Check the actual slice.
  async function stagedCopies({ drop = false } = {}) {
    const out = { files: 0, bytes: 0, copyFiles: 0, copyBytes: 0, droppedFiles: 0, droppedBytes: 0 }
    if (!existsSync(stagingDir) || (watchDir && resolve(watchDir) === resolve(stagingDir)))
      return out
    if (!lstatSync(stagingDir).isDirectory()) return out
    if (scanningWatchDir) throw new Error('An import is running; try again when it finishes.')
    scanningWatchDir = true
    try {
      for (const f of listMedia(resolve(stagingDir))) {
        out.files++
        out.bytes += f.st.size
        const row = watchLedger[`staging:${f.rel}`]
        if (!row || row.size !== f.st.size || row.mtimeMs !== Math.trunc(f.st.mtimeMs)) continue
        const item = (await node.search(row.id)).find(
          (e) =>
            e.id === row.id &&
            e.sha256 === row.sha256 &&
            e.size === f.st.size &&
            e.local &&
            !e.locked
        )
        if (!item) continue
        const op = await node.findEntry(item.key)
        if (!op?.blob || op.sha256 !== row.sha256 || op.size !== f.st.size) continue
        if (drop && !(await isRecordedFile(f.full, row, stagingDir))) continue
        const { blockOffset, blockLength } = op.blob
        if (
          !Number.isSafeInteger(blockOffset) ||
          blockOffset < 0 ||
          !Number.isSafeInteger(blockLength) ||
          blockLength <= 0
        )
          continue
        const core = node.store.get({
          key: b4a.from(op.blobs, 'hex'),
          active: false,
          createIfMissing: false
        })
        try {
          await core.ready()
          if (
            core.length < blockOffset + blockLength ||
            !(await core.has(blockOffset, blockOffset + blockLength))
          )
            continue
        } finally {
          await core.close()
        }
        out.copyFiles++
        out.copyBytes += f.st.size
        if (!drop) continue
        if (
          !lstatSync(stagingDir).isDirectory() ||
          (f.dir && !lstatSync(dirname(f.full)).isDirectory())
        )
          continue
        if (!sameFile(lstatSync(f.full), f.st)) continue
        unlinkSync(f.full)
        const sidecar = `${f.full}.json`
        if (existsSync(sidecar)) unlinkSync(sidecar)
        out.droppedFiles++
        out.droppedBytes += f.st.size
        if (f.dir) dropEmptyAlbumFolder(dirname(f.full), stagingDir)
      }
    } finally {
      scanningWatchDir = false
    }
    return out
  }

  return { scanFolder, placeAndScan, stagingDir, forgetImported, stagedCopies }
}
