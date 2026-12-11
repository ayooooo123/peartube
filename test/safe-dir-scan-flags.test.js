// bare-fs (the worklet's `node:fs`) exports no O_DIRECTORY / O_NOFOLLOW, so the scanner falls back to a fixed
// table per architecture. On a Linux host the table must match the kernel values Node reports.
import test from 'node:test'
import assert from 'node:assert/strict'
import { constants } from 'node:fs'
import { arch, platform } from 'node:os'
import { linuxOpenFlags } from '../src/node/safe-dir-scan.js'

test(
  'the fallback open flags match the kernel values on this Linux host',
  { skip: platform() !== 'linux' && 'needs a Linux host' },
  () => {
    assert.deepEqual(linuxOpenFlags(platform(), arch()), {
      O_DIRECTORY: constants.O_DIRECTORY,
      O_NOFOLLOW: constants.O_NOFOLLOW
    })
  }
)
