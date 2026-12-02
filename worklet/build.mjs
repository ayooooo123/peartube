// Pack and link the same module graph, with identical builtin overrides.
// bare-link 4's public API accepts imports (its CLI does not).
// https://github.com/holepunchto/bare-pack#linking
// https://github.com/holepunchto/bare-link/blob/v4.1.0/index.d.ts
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Ensures `node_modules` is a real directory inside `rootDir`, never a symlink
 * pointing outside the checkout. `bare-pack` resolves symlinks via realpath and
 * emits out-of-root specifiers (e.g. `file:///peartube/node_modules/...`) that
 * abort the bundled worklet on mobile/desktop boot with `MODULE_NOT_FOUND`.
 */
export function assertNodeModulesInsideRoot (rootDir) {
  const nm = join(rootDir, 'node_modules')
  let st
  try {
    st = lstatSync(nm)
  } catch {
    throw new Error(`node_modules is missing in ${rootDir}; run npm ci before packing the worklet`)
  }
  if (st.isSymbolicLink()) {
    throw new Error(
      `node_modules in ${rootDir} is a symlink; bare-pack resolves realpaths outside the checkout and crashes the app on boot (use npm ci or cp -cR instead)`
    )
  }
  const realRoot = realpathSync(rootDir)
  const realNm = realpathSync(nm)
  if (realNm !== join(realRoot, 'node_modules') && !realNm.startsWith(realRoot + sep)) {
    throw new Error(`node_modules resolves outside checkout root (${realNm} not inside ${realRoot})`)
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const root = resolve(process.env.PEARTUBE_WORKLET_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..'))
  assertNodeModulesInsideRoot(root)
  const [host, bundlePath, addonsPath, importsPath = join(root, 'worklet/imports.json')] = process.argv.slice(2)
  const bundle = resolve(bundlePath)
  const addons = resolve(addonsPath)
  const importsFile = resolve(importsPath)
  const entry = join(root, 'worklet/worker.js')

  mkdirSync(dirname(bundle), { recursive: true })
  execFileSync(process.execPath, [join(root, 'node_modules/bare/bin/bare'), join(root, 'worklet/pack.cjs'),
    '--linked', '--host', host, '--base', root, '--imports', importsFile,
    '--out', bundle, entry], { cwd: root, stdio: 'inherit' })

  rmSync(addons, { recursive: true, force: true })
  mkdirSync(addons, { recursive: true })
  execFileSync(process.execPath, [join(root, 'node_modules/bare/bin/bare'), join(root, 'worklet/pack.cjs'),
    '--link', host, addons, importsFile, entry], { cwd: root, stdio: 'inherit' })
}
