// Outbound HTTP requests must not name the app: a project-named user agent is
// trivially blocklisted by external hosts. This pins the neutral default that
// src/art.js and the shared BROWSER_UA send, and scans tracked sources so a
// new identifying user agent fails the suite instead of shipping silently.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { send } from '../src/art.js'

process.env.PEARTUBE_ALLOW_PRIVATE_URLS = '1'

test('art.js send() uses a neutral browser user agent, not a project-named one', async () => {
  let seenAgent = null
  const server = createServer((req, res) => {
    seenAgent = req.headers['user-agent']
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    await send(`http://127.0.0.1:${server.address().port}/meta/movie/tt0133093.json`, {
      timeoutMs: 3000
    })
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
  assert.ok(seenAgent, 'request reached the test server')
  assert.match(seenAgent, /^Mozilla\/5\.0 /, 'sends a browser user agent')
  assert.doesNotMatch(seenAgent, /peartube/i, 'must not name the app')
})

test('tracked sources contain no identifying user-agent or agent strings', () => {
  const pattern = '(user-agent|agent).{0,40}peartube'
  let out = ''
  try {
    out = execFileSync(
      'git',
      [
        'grep',
        '-l',
        '-iE',
        pattern,
        '--',
        'src',
        'desktop/src',
        'android/app/src/main/kotlin',
        'tvos/App'
      ],
      {
        cwd: new URL('..', import.meta.url).pathname,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      }
    ).trim()
  } catch (err) {
    // git grep exits 1 when nothing matches: the passing case.
    assert.equal(err.status, 1, `git grep failed: ${err.message}`)
    return
  }
  assert.fail(`files still send identifying agent strings: ${out}`)
})
