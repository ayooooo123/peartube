# PearTube

Decentralized CDN and media provider on the Holepunch stack.

## Checks

- `npm run lint` — oxlint (`.oxlintrc.json`)
- `npm run format:changed` — Prettier on changed JS (`scripts/ci/prettier-changed.mjs`)
- `ast-grep test` & `python3 scripts/ci/ast_grep_changed.py --base main` — structural rules (`ast-grep/rules/`)
- `ast-grep test -c sgconfig.audit.yml` & `ast-grep scan -c sgconfig.audit.yml` — G2/G3 audit gates (`ast-grep/audit-rules/`)
- `npm run tokens:check` — verify `design/tokens.json` & `design/ui-contract.json` codegen (`npm run tokens:gen`)
- `npm run schema` & `npm run schema:ipc` — regenerate `spec/hyperschema/` and `spec/ipc-schema/` after wire changes
- `node --test test/repo-invariants.test.js test/doc-hygiene.test.js test/ui-page.test.js` — fast invariant checks (`npm test` runs full P2P suite)
- `python3 sync-native.py check` — Rust port contract drift (`native.lock`)

## Non-Obvious Rules & Helpers

- **JSON state files (G3):** Read/write persisted JSON via `readJsonState` / `writeJsonState` in `src/state-file.js` (or `desktop/src/state_file.rs`). Direct `JSON.parse(readFileSync(...))` fails `ast-grep/audit-rules/js-state-file-outside-loader.yml`.
- **Error handling (G2):** Never swallow errors (`catch {}`, `.catch(() => {})`, `void err`, `try?`, `let _ = ...`); enforced by `ast-grep/audit-rules/` and `ast-grep/rules/js-no-empty-catch.yml`.
- **P2P & HTTP safety:** Replicate `Corestore`, never `bee.replicate()` / `channel.replicate()`; wrap Protomux `addMessage` in `guardedFrame(...)`; pass explicit `agent` with `lookup: guardedLookup(...)`; pair `typeof x === 'object'` with `x !== null`; guard `ctx.identity.idVault?.<prop>`.
- **Relay writes & privacy:** Keep private state (`<PEARTUBE_STORAGE>/{settings,jobs}.json`, local stores) in `PEARTUBE_STORAGE` (`0600`), never in Corestore. Mutating `/v1/*` routes in `src/http.js` must enforce `sameOrigin` plus token/private-LAN checks.
- **UI & design system:** No resting borders using `var(--line)`, `var(--hairline)`, `var(--on-media-line)`, or white (`ast-grep/rules/*-no-line-border.yml`). Never put `display: flex` on `<summary>` (`test/repo-invariants.test.js`).
- **Rust pairing:** A PR touching `src/`, `bin/` or `worklet/worker.js` fails CI until `native.lock` names its port: `"pending": {"commit", "pr"}`, a pushed peartube-native commit whose `JS_REF` has these files (see `sync-native.py`). That `JS_REF` is the app PR's own commit until it merges, so it may be off app main; while it is, the PR body must justify it: `Pending-jsRef: <sha> is an unmerged app commit; it moves to app main when this change lands.` Every other JS_REF (the lock's `jsRef`, peartube-native main's `JS_REF`) must name a commit on app main.
- **Tests & PR policy:** Put new invariant tests in a new `test/*.test.js` file (`scripts/ci/test_guard.py` flags weakened existing tests). PRs require `Model:` commit trailers and `Lead-model:` / cross-maker `Reviewed-by-model:` (`.github/PULL_REQUEST_TEMPLATE.md`). Never track plan/archive folders or PR screenshots (`test/doc-hygiene.test.js`).

## Docs & Ops

- `README.md` — overview, limits
- `docs/relay-install.md` — relay ops
- `docs/settings.md` — env vars
- `docs/http-api.md` — routes, access
- `docs/development.md` — builds, releases
- `ios/README.md` — Xcode build, free Apple ID / AltStore sideloading, physical-device verification
- `tvos/README.md` — tvOS project generation and simulator E2E commands
- `web/demo/DEPLOY.md` — manual Cloudflare Pages deploy (`web/demo/cf-pages-assets-function.js`)
- `bench/README.md` — Rust vs Bare/JS benchmark and differential eval harness
- `STORAGE_MESH.md` — proposed device budgets, copy verification and placement

Run builds, installs, and deploy commands only when explicitly requested.
