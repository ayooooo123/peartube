// HiveRelays are run by others. Every switch that turns HiveRelay recruiting on states what it sends: the channel and
// its videos, and with Keep copies on every video this relay holds in full (`includeCached` in bin/relay.js; no follow
// filter in seedableCores).
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { page } from '../src/ui.js'

const CONSENT =
  'Sends your channel and its videos to HiveRelays run by others. With Keep copies on, also every video this relay holds in full.'

test('the web UI states what HiveRelay recruiting sends, at both of its switches', () => {
  assert.ok(
    page.includes(`const HIVE_CONSENT = '${CONSENT}'`),
    'one consent statement names the channel and every video held in full'
  )
  assert.match(
    page,
    /key: 'hiverelayDiscover', label: 'Find HiveRelays automatically', hint: HIVE_CONSENT \}/,
    'the Settings switch shows it'
  )
  assert.match(
    page,
    /switchRow\('Find HiveRelays automatically'[^\n]*\)\)\n\s*if \(S\.settings\) lines\.push\(h\('div', \{ class: 'hint' \}, HIVE_CONSENT\)\)/,
    'the Sharing switch shows it'
  )
})

test('iOS relay settings state what HiveRelays receive', () => {
  const swift = readFileSync(new URL('../ios/App/RelaySettingsView.swift', import.meta.url), 'utf8')
  assert.ok(
    swift.includes(
      'Text("HiveRelays are run by others. Discovery, and every HiveRelay URL added here, sends them your channel and its videos. With Mirror & replicate channels on, also every video this relay holds in full.")'
    ),
    'the HiveRelay section footer names what is sent, for discovery and for listed relays'
  )
  assert.ok(
    swift.includes(
      'Toggle("Ask public HiveRelays to keep copies of your channel", isOn: $draft.hiverelayDiscover)'
    ),
    'the toggle says what it asks for'
  )
})
