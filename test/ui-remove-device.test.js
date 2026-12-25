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
  const calls = []
  // Two braces close the `if` and the function that the slice leaves open.
  vm.runInNewContext(`${page.slice(start, end)} }}\nrenderChannels()`, {
    S: { status: { channel: CREATOR }, sources: {}, settings: {}, identity },
    $: (id) => (nodes[id] ??= { replaceChildren: (...rows) => (nodes[id].rows = rows) }),
    h: (tag, attrs, ...kids) => ({ attrs, kids }),
    act: (btn, fn) => fn(),
    api: async (path, { method }) => calls.push(`${method} ${path}`),
    toast: (message) => calls.push(message),
    render: () => {},
    short: (key) => key.slice(0, 6),
    copyBtn: () => null
  })
  const text = (node) =>
    node?.kids ? node.kids.map(text).join(' ') : typeof node === 'string' ? node : ''
  const button = (node, label) =>
    node?.kids?.[0] === label
      ? node
      : node?.kids?.map((kid) => button(kid, label)).find((found) => found)
  return {
    rows: nodes.devices.rows.map(text),
    note: nodes.removeDeviceText,
    calls,
    remove: (row) => button(nodes.devices.rows[row], 'Remove').attrs.onclick({})
  }
}

test('the web page offers Remove for a linked device and not for the device that made the channel', async () => {
  const { rows, note, calls, remove } = devices({
    channel: CREATOR,
    role: 'owner',
    writers: [
      { key: CREATOR, role: 'owner', alias: 'Test Mac' },
      { key: 'b'.repeat(64), role: 'owner', alias: 'Test relay', self: true },
      { key: 'c'.repeat(64), role: 'owner', alias: 'Test phone' }
    ]
  })
  assert.doesNotMatch(rows[0], /Remove/)
  assert.match(
    rows[0],
    /This device made the channel and cannot be removed yet\. If you no longer have it, the only sure way to keep new videos away from it is a new channel\./
  )
  assert.doesNotMatch(rows[1], /Remove/)
  assert.match(rows[2], /Remove/)
  assert.equal(note?.hidden, false, 'the page says what a removal does before the click')
  assert.match(
    page,
    /id="removeDeviceText"[^>]*>This removes the device from your list\. It does not lock the device out: if someone else has it, they may still get back in and open your private videos\.</
  )
  await remove(2)
  assert.deepEqual(calls, [
    `DELETE /v1/identity/writers/${'c'.repeat(64)}`,
    'Removed from your list. This does not lock the device out: if someone else has it, they may still get back in and open your private videos.'
  ])
})

test('without a device to remove, the web page does not explain a removal', () => {
  const { note } = devices({
    channel: CREATOR,
    role: 'owner',
    writers: [{ key: CREATOR, role: 'owner', alias: 'Test relay', self: true }]
  })
  assert.equal(note?.hidden, true)
})
