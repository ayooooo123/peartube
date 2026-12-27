// Every device on a channel is equal: the web page offers no role, adds each device as an owner,
// and names no role in the device list. Old channels can hold 'mod' and 'writer' records of other
// people, which the list marks.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { page } from '../src/ui.js'

const slice = (from, to) => {
  const start = page.indexOf(from)
  const end = page.indexOf(to, start)
  assert.ok(start > 0 && end > start, `expected ${from} in src/ui.js`)
  return page.slice(start, end)
}
const text = (node) =>
  node?.kids ? node.kids.map(text).join('|') : typeof node === 'string' ? node : ''

test('the add form has no role choice and says it is for your own devices before the button', () => {
  const form = slice('<form id="writerForm"', '</form>')
  assert.doesNotMatch(form, /<select|>Role<|Moderator|Contributor|\(owner\)/)
  const warning = form.indexOf(
    'Your own devices only: each gets full control and can remove others.'
  )
  assert.ok(warning > 0 && warning < form.indexOf('type="submit"'), 'the warning stands first')
})

test('the add form always sends the owner role', async () => {
  const sent = []
  const nodes = {
    writerInput: { value: 'B'.repeat(64) },
    writerName: { value: 'Test phone' },
    // On a page that still has a picker, someone picked the lowest role.
    writerRole: { value: 'writer' }
  }
  const form = (nodes.writerForm = {})
  vm.runInNewContext(slice("$('writerForm').onsubmit", "$('recoverForm').onsubmit"), {
    S: {},
    $: (id) => nodes[id],
    act: (btn, fn) => fn(),
    api: async (path, { body }) => sent.push({ path, ...body }),
    say: () => {},
    short: (key) => key.slice(0, 6),
    refresh: () => {}
  })
  await form.onsubmit({ preventDefault: () => {}, submitter: null })
  assert.deepEqual(sent, [
    { path: '/v1/identity/writers', writer: 'b'.repeat(64), role: 'owner', alias: 'Test phone' }
  ])
})

// Runs the page's own renderChannels for one identity, up to the vault card below the list.
// Each row is its name, the line under it, and its buttons.
function deviceRows(identity) {
  const nodes = {}
  // Two braces close the `if` and the function that the slice leaves open.
  vm.runInNewContext(
    `${slice('function renderChannels', 'const vlt = S.vault')} }}\nrenderChannels()`,
    {
      S: { status: { channel: 'a'.repeat(64) }, sources: {}, settings: {}, identity },
      $: (id) => (nodes[id] ??= { replaceChildren: (...rows) => (nodes[id].rows = rows) }),
      h: (tag, attrs, ...kids) => ({ attrs, kids }),
      short: (key) => key.slice(0, 6),
      copyBtn: () => null
    }
  )
  return nodes.devices.rows.map((row) => text(row).split('|').filter(Boolean))
}

const writer = (letter, role, alias, self = false) => ({
  key: letter.repeat(64),
  role,
  alias,
  self
})

test('the device list names no role and marks mod and writer records as limited', () => {
  const writers = [
    writer('a', 'owner', 'primary'),
    writer('b', 'owner', 'Test relay', true),
    writer('c', 'owner', 'Test phone'),
    writer('d', 'mod', 'Test friend'),
    writer('e', 'writer', 'Test guest')
  ]
  assert.deepEqual(deviceRows({ role: 'owner', writers }), [
    ['aaaaaa', 'aaaaaa', 'Rename', 'Remove'],
    ['Test relay', 'This device · bbbbbb', 'Rename'],
    ['Test phone', 'cccccc', 'Rename', 'Remove'],
    ['Test friend', 'Limited access · dddddd', 'Rename', 'Remove'],
    ['Test guest', 'Limited access · eeeeee', 'Rename', 'Remove']
  ])
})

test('a device without a name of its own is called This device once', () => {
  const [row] = deviceRows({ role: 'owner', writers: [writer('a', 'owner', 'primary', true)] })
  assert.deepEqual(row, ['This device', 'aaaaaa', 'Rename'])
})

test('the last owner still cannot be removed by a device with limited access', () => {
  const rows = deviceRows({
    role: 'writer',
    writers: [writer('a', 'owner', 'Test Mac'), writer('b', 'writer', 'Test relay', true)]
  })
  assert.deepEqual(rows, [
    ['Test Mac', 'aaaaaa', 'Rename'],
    ['Test relay', 'This device · Limited access · bbbbbb', 'Rename']
  ])
})
