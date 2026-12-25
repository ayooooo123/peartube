// The device list of the web page: what a removal does stands there before the click, and the device that made the
// channel has no Remove button.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { page } from '../src/ui.js'

const CREATOR = 'a'.repeat(64)

// Runs the page's own renderChannels for one identity, up to the vault card below the list.
function devices(identity) {
  const start = page.indexOf('function renderChannels')
  const end = page.indexOf('const vlt = S.vault', start)
  assert.ok(start > 0 && end > start, 'expected the device list in src/ui.js')
  const nodes = {}
  // Two braces close the `if` and the function that the slice leaves open.
  vm.runInNewContext(`${page.slice(start, end)} }}\nrenderChannels()`, {
    S: { status: { channel: CREATOR }, sources: {}, settings: {}, identity },
    $: (id) => (nodes[id] ??= { replaceChildren: (...rows) => (nodes[id].rows = rows) }),
    h: (tag, attrs, ...kids) => ({ kids }),
    short: (key) => key.slice(0, 6),
    copyBtn: () => null
  })
  const text = (node) =>
    node?.kids ? node.kids.map(text).join(' ') : typeof node === 'string' ? node : ''
  return { rows: nodes.devices.rows.map(text), note: nodes.removeDeviceText }
}

test('the web page offers Remove for a linked device and not for the device that made the channel', () => {
  const { rows, note } = devices({
    channel: CREATOR,
    role: 'owner',
    writers: [
      { key: CREATOR, role: 'owner', alias: 'Test Mac' },
      { key: 'b'.repeat(64), role: 'owner', alias: 'Test relay', self: true },
      { key: 'c'.repeat(64), role: 'owner', alias: 'Test phone' }
    ]
  })
  assert.doesNotMatch(rows[0], /Remove/)
  assert.match(rows[0], /This device made the channel and cannot be removed yet\./)
  assert.doesNotMatch(rows[1], /Remove/)
  assert.match(rows[2], /Remove/)
  assert.equal(note?.hidden, false, 'the page says what a removal does before the click')
  assert.match(
    page,
    /id="removeDeviceText"[^>]*>This stops PearTube on that device from posting\. It does not lock out a person who has that device or your 12 words\. They can link again, post or remove videos, and read your account data\.</
  )
})

test('without a device to remove, the web page does not explain a removal', () => {
  const { note } = devices({
    channel: CREATOR,
    role: 'owner',
    writers: [{ key: CREATOR, role: 'owner', alias: 'Test relay', self: true }]
  })
  assert.equal(note?.hidden, true)
})
