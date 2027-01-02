#!/usr/bin/env node
import { main } from '../src/cli/commands.js'

// Engine logging must not share the machine-readable result stream.
console.log = console.info = console.debug = console.error
process.exitCode = await main(process.argv.slice(2))
