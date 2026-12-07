import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeAppSettings } from '../src/app-settings.js'

test('normalizeAppSettings rejects null nested channel key with validation Error, not TypeError', () => {
  let caught = null
  try {
    normalizeAppSettings({ tracker: { key: null } })
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof Error, 'expected a validation error for null channel key')
  assert.notEqual(
    caught.name,
    'TypeError',
    `expected clean validation error, got TypeError: ${caught.message}`
  )
  assert.match(caught.message, /Invalid key or peartube:\/\/ URI/i)
})

test('normalizeAppSettings rejects null nested source key with validation Error, not TypeError', () => {
  let caught = null
  try {
    normalizeAppSettings({ sources: [{ key: null, alias: 'test' }] })
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof Error, 'expected a validation error for null source key')
  assert.notEqual(
    caught.name,
    'TypeError',
    `expected clean validation error, got TypeError: ${caught.message}`
  )
})
