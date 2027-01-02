import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { inspect, parseArgs } from 'node:util'
import { createClient } from './client.js'

const usage = `peartube COMMAND [options]

  daemon [--port PORT]    Run until SIGINT/SIGTERM; prints its loopback port
  identity | status       Public identity or node snapshot (no access credentials)
  stats | routes          Network rates, routes, cache totals and available telemetry
  dht | peers             DHT counters or connected peers (CLI node)
  channels                Followed, published and discovered sources
  catalog [TEXT]          Search local catalog; use --limit N and --offset N to page
  feed CHANNEL            Catalog of one followed channel, same paging options
  discover                Creator feed on a full relay (may contact providers)
  torrent | diagnostics   Torrent/indexer capabilities or redacted diagnostics
  storage                 Disk, cache, core and kept-copy breakdown (CLI node)
  cores [CORE]            Seedable cores or one exact core key (CLI node)
  blob KEY                One catalog blob's range, held bytes and health (CLI node)
  saved | pins | cache    Local/saved entries, explicit pins (CLI node), or complete cache candidates
  evict KEY [--dry-run]   Preview one catalog cache entry; --apply requests keyed eviction
  probe KEY               Time the first 64 KiB through /v1/blob (may fill cache)

  --data DIR              Dedicated CLI profile (default ~/.peartube/cli); never share a live store
  --online                Join the public DHT (default: empty bootstrap, isolated)
  --follow CHANNEL        Load a channel at startup; repeatable. Use daemon to allow sync
  --connect PORT          Use an existing CLI daemon or relay at 127.0.0.1; no local node
  --auth                  Use PEARTUBE_API_TOKEN for this daemon or trusted connection
  --json                  One JSON result on stdout, errors on stderr
  --help, -h              Show this help. Exit 0 success, 1 failure, 2 usage

KEY means the exact catalog key, not ID or core prefix. No core purge, unpin, bulk clear
or separate kept-copy enumeration. Partial copies may be saved; eviction skips them.`

const commands = [
  'daemon',
  'identity',
  'status',
  'stats',
  'routes',
  'dht',
  'peers',
  'channels',
  'catalog',
  'feed',
  'discover',
  'torrent',
  'diagnostics',
  'storage',
  'cores',
  'blob',
  'saved',
  'pins',
  'cache',
  'evict',
  'probe'
]
const flag = { type: 'boolean' }
const text = { type: 'string' }

function number(value, name, min, max) {
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`)
  }
  return Number(value)
}

function parse(argv) {
  const { values: opts, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      help: { ...flag, short: 'h' },
      json: flag,
      data: text,
      port: text,
      connect: text,
      online: flag,
      auth: flag,
      follow: { ...text, multiple: true },
      limit: text,
      offset: text,
      'dry-run': flag,
      apply: flag
    }
  })
  const [command, arg, extra] = positionals
  if (opts.help || !command || command === 'help') return { command: 'help' }
  if (!commands.includes(command)) throw new Error('Unknown command; see peartube --help')
  const needsArg = ['blob', 'evict', 'probe', 'feed'].includes(command)
  const takesArg = needsArg || command === 'catalog' || command === 'cores'
  if (extra !== undefined || (needsArg && !arg?.trim()) || (!takesArg && arg !== undefined)) {
    throw new Error(`Invalid arguments for ${command}; see peartube --help`)
  }
  if ((opts.apply || opts['dry-run']) && (command !== 'evict' || (opts.apply && opts['dry-run']))) {
    throw new Error('Only evict takes --dry-run or --apply, never both')
  }
  if (opts.port !== undefined && command !== 'daemon') throw new Error('--port requires daemon')
  const startsNode = command === 'daemon' || opts.data !== undefined || opts.online || opts.follow
  if (opts.connect !== undefined && startsNode) {
    throw new Error('--connect cannot be combined with node startup options')
  }
  if (opts.data !== undefined && !opts.data.trim()) throw new Error('--data requires a directory')
  if (
    (opts.limit !== undefined || opts.offset !== undefined) &&
    !['catalog', 'feed'].includes(command)
  ) {
    throw new Error('Paging requires catalog or feed')
  }
  const params = {}
  if (command === 'catalog' && arg) params.q = arg
  if (command === 'feed') params.source = arg.toLowerCase()
  if (opts.limit !== undefined) params.limit = number(opts.limit, '--limit', 1, 10000)
  if (opts.offset !== undefined)
    params.offset = number(opts.offset, '--offset', 0, Number.MAX_SAFE_INTEGER)
  const sources = (opts.follow || []).map((s) => s.toLowerCase())
  if (
    [...sources, ...(params.source ? [params.source] : [])].some((s) => !/^[0-9a-f]{64}$/.test(s))
  ) {
    throw new Error('CHANNEL must be a 64-character hex key')
  }
  const connect = opts.connect === undefined ? null : number(opts.connect, '--connect', 1, 65535)
  const port = opts.port === undefined ? 0 : number(opts.port, '--port', 0, 65535)
  if (opts.auth && !connect && command !== 'daemon')
    throw new Error('--auth requires daemon or --connect')
  const token = opts.auth ? process.env.PEARTUBE_API_TOKEN : null
  if (opts.auth && !token) throw new Error('Set PEARTUBE_API_TOKEN before using --auth')
  const storage = opts.data ? resolve(opts.data) : resolve(homedir(), '.peartube', 'cli')
  return {
    command,
    arg,
    params,
    apply: opts.apply,
    connect,
    port,
    token,
    storage,
    sources,
    online: opts.online === true
  }
}

async function execute(client, { command, arg, params, apply }) {
  switch (command) {
    case 'catalog':
    case 'feed':
      return client.catalog(params)
    case 'evict':
      return client.evict(arg, { apply })
    case 'probe':
    case 'cores':
    case 'blob':
      return client[command](arg)
    default:
      return client[command]()
  }
}

const show = (v) => inspect(v, { compact: true, breakLength: 110, depth: 4, maxArrayLength: 10 })

function human(data) {
  const lines = []
  for (const [name, value] of Object.entries(data)) {
    if (!Array.isArray(value)) {
      lines.push(`${name}: ${show(value)}`)
      continue
    }
    lines.push(`${name}: ${value.length}`)
    for (const row of value) {
      if (row.key && row.title) {
        const bytes = row.cachedBytes ?? row.localBytes ?? 0
        lines.push(`${show(row.key)}  ${show(row.title)}  ${bytes} B`)
      } else lines.push(show(row))
    }
  }
  return lines.join('\n')
}

export async function main(argv) {
  const json = argv.includes('--json')
  function print(data) {
    const output = json ? JSON.stringify(data) : (data.usage ?? human(data))
    process.stdout.write(output + '\n')
  }
  let exit = 2
  try {
    const options = parse(argv)
    const { command, connect, storage, online } = options
    if (command === 'help') {
      print({ commands, usage })
      return 0
    }
    exit = 1
    let local
    let result
    try {
      if (!connect) {
        const { openDaemon } = await import('./daemon.js')
        if (command !== 'daemon') options.token = randomBytes(32).toString('hex')
        local = await openDaemon(options)
      }
      if (command === 'daemon') {
        await new Promise((resolve) => {
          function stop() {
            process.off('SIGINT', stop)
            process.off('SIGTERM', stop)
            resolve()
          }
          process.once('SIGINT', stop)
          process.once('SIGTERM', stop)
          print({ port: local.port, storage, online, auth: Boolean(options.token) })
        })
      } else {
        const client = createClient({ port: connect ?? local.port, token: options.token })
        result = await execute(client, options)
      }
    } finally {
      await local?.close()
    }
    if (command !== 'daemon') print(result)
    return 0
  } catch (err) {
    const error = err.message
    process.stderr.write((json ? JSON.stringify({ error, exit }) : `peartube: ${error}`) + '\n')
    return exit
  }
}
