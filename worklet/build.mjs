// Pack and link the same module graph, with identical builtin overrides.
// bare-link 4's public API accepts imports (its CLI does not).
// https://github.com/holepunchto/bare-pack#linking
// https://github.com/holepunchto/bare-link/blob/v4.1.0/index.d.ts
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Ensures `node_modules` is a real directory inside `rootDir`, never a symlink
 * pointing outside the checkout. `bare-pack` resolves symlinks via realpath and
 * emits out-of-root specifiers (e.g. `file:///peartube/node_modules/...`) that
 * abort the bundled worklet on mobile/desktop boot with `MODULE_NOT_FOUND`.
 */
export function assertNodeModulesInsideRoot(rootDir) {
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
    throw new Error(
      `node_modules resolves outside checkout root (${realNm} not inside ${realRoot})`
    )
  }
}

// node worklet/build.mjs <host> <bundle> <addons> [imports] [bundle...]
// Each <name>.bundle packs worklet/<name>.js: worker.bundle the engine, worklet/worker.js,
// and updater.bundle the Mac app's updater. The native addons of every bundle link into
// <addons>. imports defaults to worklet/imports.json; name it to pack more bundles.
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const root = resolve(
    process.env.PEARTUBE_WORKLET_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..')
  )
  assertNodeModulesInsideRoot(root)
  const [
    host,
    bundlePath,
    addonsPath,
    importsPath = join(root, 'worklet/imports.json'),
    ...morePaths
  ] = process.argv.slice(2)
  const addons = resolve(addonsPath)
  const importsFile = resolve(importsPath)
  const bare = join(root, 'node_modules/bare/bin/bare')
  const pack = join(root, 'worklet/pack.cjs')

  const entries = [bundlePath, ...morePaths].map((path) => {
    const bundle = resolve(path)
    if (!bundle.endsWith('.bundle')) throw new Error(`${bundle} must be named <entry>.bundle`)
    const entry = join(root, 'worklet', basename(bundle, '.bundle') + '.js')
    mkdirSync(dirname(bundle), { recursive: true })
    execFileSync(
      process.execPath,
      [
        bare,
        pack,
        '--linked',
        '--host',
        host,
        '--base',
        root,
        '--imports',
        importsFile,
        '--out',
        bundle,
        entry
      ],
      { cwd: root, stdio: 'inherit' }
    )
    return entry
  })

  rmSync(addons, { recursive: true, force: true })
  mkdirSync(addons, { recursive: true })
  execFileSync(process.execPath, [bare, pack, '--link', host, addons, importsFile, ...entries], {
    cwd: root,
    stdio: 'inherit'
  })
}
