// A phone saves a YouTube, SoundCloud or Rumble album in the background, and Android can kill the app at any moment.
// The save then finishes after the next start, or it shows as failed with a reason and a Retry. It never disappears.
// Each kill here is a real SIGKILL of an engine in its own process.
import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import fs, { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNode } from '../src/index.js'
import { createMirrorHost } from '../src/mirror.js'

const CHILD = 'PEARTUBE_TEST_SAVE_CHILD'
const album = (tracks) => ({ artist: 'Artist', album: 'Album', tracks })
const PAYLOADS = {
  youtube: album([
    { videoId: 'AAAAAAAAAA1', title: 'One' },
    { videoId: 'AAAAAAAAAA2', title: 'Two' }
  ]),
  soundcloud: album([
    { url: 'https://soundcloud.com/artist/1', title: 'One' },
    { url: 'https://soundcloud.com/artist/2', title: 'Two' }
  ]),
  rumble: {
    ...album([
      { url: 'https://rumble.com/v1', title: 'One' },
      { url: 'https://rumble.com/v2', title: 'Two' }
    ]),
    audio: true
  }
}

async function engine(storage, download) {
  const node = await createNode({ storage, bootstrap: [] })
  const mirror = await createMirrorHost({
    node,
    storage,
    acquirer: null,
    pollIntervalMs: 0,
    youtube: { info: async () => ({ entries: [] }), download }
  })
  return { node, mirror }
}

async function save(url, dir) {
  const path = join(dir, 'audio.m4a')
  writeFileSync(path, `audio of ${url}`)
  return { path }
}

// The app that gets killed: it hangs in the second track, or dies after it moved the first file of the album.
async function child({ storage, name, dieWhilePlacing }) {
  if (dieWhilePlacing) {
    const rename = fs.renameSync
    fs.renameSync = (from, to) => {
      rename(from, to)
      if (String(to).endsWith('.m4a')) process.kill(process.pid, 'SIGKILL')
    }
    syncBuiltinESMExports()
  }
  const { mirror } = await engine(storage, (url, dir) => {
    if (dieWhilePlacing || !url.endsWith('2')) return save(url, dir)
    process.send({ hanging: true })
    return new Promise(() => {})
  })
  process.on('message', ({ cancel }) => {
    mirror.cancelProviderJob(cancel)
    process.send({ cancelled: true })
  })
  if (name) await mirror.mirrorProvider(name, PAYLOADS[name])
}

// Runs the app until it is killed. `cancel` cancels the save first.
async function killedRun(opts, { cancel = null } = {}) {
  const env = { ...process.env, [CHILD]: JSON.stringify(opts) }
  delete env.NODE_TEST_CONTEXT
  const app = fork(import.meta.filename, [], { env, stdio: 'ignore' })
  const late = setTimeout(() => app.kill('SIGKILL'), 20_000)
  let hung = false
  app.on('message', (m) => {
    hung ||= Boolean(m.hanging)
    if (m.hanging && cancel) app.send({ cancel: cancel() })
    else app.kill('SIGKILL')
  })
  await new Promise((resolve) => app.once('exit', resolve))
  clearTimeout(late)
  return hung
}

function setup(t) {
  const storage = mkdtempSync(join(tmpdir(), 'pt-save-restart-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const downloads = []
  const start = async (download = save) => {
    const app = await engine(storage, (url, dir) => {
      downloads.push(url)
      return download(url, dir)
    })
    app.close = async () => {
      await app.mirror.close()
      await app.node.close()
    }
    t.after(app.close)
    return app
  }
  return { storage, start, downloads }
}

async function reaches(mirror, name, status) {
  const end = Date.now() + 10_000
  for (;;) {
    const jobs = mirror.listProviderJobs([name])
    if (jobs.length === 1 && jobs[0].status === status) return jobs[0]
    if (Date.now() > end) assert.fail(`the save is not "${status}": ${JSON.stringify(jobs)}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

async function assertBothOnce(node, storage) {
  const songs = (await node.search(null)).map((e) => e.music?.title)
  assert.deepEqual(songs.sort(), ['One', 'Two'])
  const [folder] = readdirSync(join(storage, 'staging'))
  const files = readdirSync(join(storage, 'staging', folder)).filter((n) => n.endsWith('.m4a'))
  assert.equal(files.length, 2)
}

if (process.env[CHILD]) {
  await child(JSON.parse(process.env[CHILD]))
} else {
  for (const name of Object.keys(PAYLOADS)) {
    test(`${name}: a save killed in its second track finishes after the next start`, async (t) => {
      const { storage, start } = setup(t)
      assert.ok(await killedRun({ storage, name }), 'the save was running')
      const { node, mirror } = await start()
      await reaches(mirror, name, 'done')
      await assertBothOnce(node, storage)
    })

    test(`${name}: a save killed between two file moves adds each song once`, async (t) => {
      const { storage, start } = setup(t)
      await killedRun({ storage, name, dieWhilePlacing: true })
      const { node, mirror } = await start()
      await reaches(mirror, name, 'done')
      await assertBothOnce(node, storage)
    })

    test(`${name}: a save that fails after a restart stays listed, and Retry finishes it`, async (t) => {
      const { storage, start } = setup(t)
      await killedRun({ storage, name })
      const refused = await start(async () => {
        throw new Error('source is down')
      })
      await reaches(refused.mirror, name, 'failed')
      await refused.close()

      const { node, mirror } = await start()
      const failed = await reaches(mirror, name, 'failed')
      assert.match(failed.error, /source is down/)
      assert.equal(failed.retryable, true)
      mirror.retryProviderJob(failed.jobId)
      assert.equal((await reaches(mirror, name, 'done')).jobId, failed.jobId)
      await assertBothOnce(node, storage)
    })
  }

  test('a cancelled save stays cancelled after a restart', async (t) => {
    const { storage, start, downloads } = setup(t)
    const jobId = () =>
      Object.keys(JSON.parse(fs.readFileSync(join(storage, 'youtube-jobs.json'), 'utf8')))[0]
    const file = join(storage, 'youtube-jobs.json')
    let mode = null
    await killedRun(
      { storage, name: 'youtube' },
      {
        cancel: () => {
          if (!fs.existsSync(file)) return 'none'
          mode = statSync(file).mode & 0o777
          return jobId()
        }
      }
    )
    assert.equal(mode, 0o600, 'only the owner can read the saved request')
    const { mirror } = await start()
    assert.deepEqual(mirror.listProviderJobs(['youtube']), [])
    assert.deepEqual(downloads, [])
  })

  test('a save that the app dies in three times waits for Retry', async (t) => {
    const { storage, start, downloads } = setup(t)
    await killedRun({ storage, name: 'youtube' })
    assert.ok(await killedRun({ storage }), 'the second start runs the save')
    assert.ok(await killedRun({ storage }), 'the third start runs the save')
    const { node, mirror } = await start()
    const failed = await reaches(mirror, 'youtube', 'failed')
    assert.match(failed.error, /stopped 3 times/)
    assert.equal(failed.retryable, true)
    assert.deepEqual(downloads, [])
    mirror.retryProviderJob(failed.jobId)
    await reaches(mirror, 'youtube', 'done')
    await assertBothOnce(node, storage)
  })
}
