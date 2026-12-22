#!/usr/bin/env node
// Fails when a file of a package holds the home path of the user who builds it, for example in debug paths.
// Usage: node ios/check-package.mjs <folder>
import { readFileSync, readdirSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join, relative } from 'node:path'

const folder = process.argv[2]
if (!folder) {
  console.error('Usage: node ios/check-package.mjs <folder>')
  process.exit(2)
}
// $HOME can differ from the home folder of the account.
const homes = [...new Set([homedir(), userInfo().homedir])].filter((home) => home.length > 1)
if (homes.length === 0) throw new Error('The home folder of this user is unknown')

const files = readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
if (files.length === 0) {
  console.error('The package has no files')
  process.exit(1)
}
const found = files
  .map((entry) => join(entry.parentPath, entry.name))
  .filter((file) => {
    const bytes = readFileSync(file)
    return homes.some((home) => bytes.includes(home))
  })
// Names only: the path itself must not get into a build log.
for (const file of found) console.error(`Holds the home path of the build user: ${relative(folder, file)}`)
if (found.length > 0) process.exit(1)
console.error(`Checked ${files.length} files: none holds the home path of the build user`)
