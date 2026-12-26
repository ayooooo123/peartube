// bare-fs (the worklet's `node:fs`) exports no O_DIRECTORY / O_NOFOLLOW, so the scanner falls back to a fixed
// table per architecture. On a Linux host the table must match the kernel values Node reports.
import test from 'node:test'
import assert from 'node:assert/strict'
import { constants } from 'node:fs'
import { arch, platform } from 'node:os'
import * as scanner from '../src/node/safe-dir-scan.js'

test('use kernel open flags only on supported Linux and Android architectures', () => {
  assert.equal(typeof scanner.linuxOpenFlags, 'function')
  assert.equal(scanner.linuxOpenFlags('darwin', 'arm64'), null)
  assert.equal(scanner.linuxOpenFlags('linux', 'unknown'), null)
  if (platform() === 'linux') {
    assert.deepEqual(scanner.linuxOpenFlags(platform(), arch()), {
      O_DIRECTORY: constants.O_DIRECTORY,
      O_NOFOLLOW: constants.O_NOFOLLOW
    })
  }
})
