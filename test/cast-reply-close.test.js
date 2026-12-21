import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import SecretStream from '@hyperswarm/secret-stream'
import { createCastController, idleCastState } from '../src/cast.js'
import { serveControl, stateToWire } from '../src/cast-control.js'

const play = (cast, receiverId) =>
  cast.castPlay({ receiverId, streamUrl: `https://media.example/${receiverId}` })

for (const outcome of ['pause', 'stop', 'replace', 'drop again']) {
  test(`Load reply and close in one frame: ${outcome}`, async (t) => {
    const storage = mkdtempSync(join(tmpdir(), 'peartube-reply-close-'))
    t.after(() => rmSync(storage, { recursive: true, force: true }))
    const receivers = ['a', 'b'].map((id) => ({
      id,
      token: 't',
      name: id,
      publicKey: id.repeat(64)
    }))
    writeFileSync(join(storage, 'cast-receivers.json'), JSON.stringify(receivers))
    const joins = new Set()
    const commands = []
    let dials = 0
    let replacement
    const node = {
      joinLanTopic() {},
      isLanConnection: () => false,
      leavePeer(key, { owner = 'node' } = {}) {
        joins.delete(`${key}/${owner}`)
      },
      async connectPeer(key, { owner = 'node' } = {}) {
        const n = ++dials
        joins.add(`${key}/${owner}`)
        const sender = new SecretStream(true)
        const tv = new SecretStream(false)
        sender.rawStream.pipe(tv.rawStream).pipe(sender.rawStream)
        sender.on('error', () => {})
        tv.on('error', () => {})
        t.after(() => {
          sender.destroy()
          tv.destroy()
        })
        serveControl(tv, {
          handlers: {
            async subscribe() {
              if (n === 2 && outcome === 'stop') await cast.castStop()
              if (n === 2 && outcome === 'replace') replacement = await play(cast, 'b')
              return stateToWire(idleCastState())
            },
            command({ action }, control) {
              commands.push(`${n}:${action}`)
              if (n === 1 || (n === 2 && outcome === 'drop again')) {
                // Batch the reply and close, so onClose runs before the awaiting sender resumes.
                control.channel.cork()
                setImmediate(() => {
                  control.close()
                  control.channel.uncork()
                })
              }
              return stateToWire(idleCastState())
            }
          }
        })
        return sender
      }
    }
    const cast = createCastController({ storage, getNode: () => node })
    t.after(() => cast.close())
    const [result] = await Promise.allSettled([play(cast, 'a')])
    assert.equal(dials >= 2, true, 'the closed channel must not become active')
    if (outcome === 'pause') {
      assert.equal(result.status, 'fulfilled')
      await cast.castControl({ action: 'pause' })
      assert.deepEqual(commands, ['1:load', '2:status', '2:pause'])
    } else if (outcome === 'replace') {
      assert.equal(replacement?.session.receiverId, 'b')
      assert.equal(cast.status().session?.receiverId, 'b')
      assert.deepEqual(commands, ['1:load', '3:load'])
    } else {
      assert.equal(cast.status().session, null)
      assert.deepEqual(commands, outcome === 'stop' ? ['1:load', '2:stop'] : ['1:load', '2:status'])
    }
    assert.equal(joins.size, cast.status().session ? 1 : 0)
    await cast.castStop({ stopPlayback: false })
    assert.equal(joins.size, 0)
  })
}
