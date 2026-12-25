// "Create channel" killed between the save of its words and the first record in the channel's log. The next start may
// ask for Create again, only name the words' channel, or name nothing: this device founds the channel in each case.
import test from 'node:test'
import assert from 'node:assert/strict'
import { madeUpAccount, makeDevice, makeNet, nameOf } from './worklet-device.js'

const RETRIES = [
  ['Create again', (a) => ({ tracker: a.channel, mnemonic: a.mnemonic, found: true })],
  ['a start with the channel only', (a) => ({ tracker: a.channel, mnemonic: '' })],
  ['a start with empty settings', () => ({ tracker: '', mnemonic: '' })]
]
const [[, create]] = RETRIES

for (const nth of [1, 2]) {
  for (const [name, settings] of RETRIES) {
    test(
      `Create killed after write ${nth} of identity.json, then ${name}`,
      { timeout: 60_000 },
      async (t) => {
        const device = await makeDevice(t, await makeNet(t))
        const app = await device.open()
        // As AppModel.kt does: the engine starts with empty settings before the welcome screen.
        await app.start({ tracker: '', mnemonic: '' })
        const mine = madeUpAccount('mine')
        await app.arm({ file: 'identity.json', when: 'after', nth })
        // An engine that saves everything in one write has no second one: the kill then comes after the start.
        const start = await app.start(create(mine)).then(
          () => 'started',
          (err) => err.message
        )
        if (nth === 2 && start === 'started') await app.kill()
        else assert.equal(start, 'worklet died')
        assert.equal(nameOf(device.saved().masterSeed, mine), 'mine', 'the words were saved')

        const again = await device.open()
        const report = await again.start(settings(mine))
        assert.equal(report.channel === mine.channel, true, 'the new channel opens')
        assert.equal(report.writable, true, 'this device founded the channel')
        const row = await again.call('accountPut', { key: 'prefs:network', value: { a: 1 } }).then(
          () => 'written',
          (err) => err.message
        )
        assert.equal(row, 'written', 'this device founded the account')
        await again.call('rotateEpoch')
        await again.close()
      }
    )
  }
}
