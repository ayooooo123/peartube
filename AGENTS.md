# PearTube

Decentralized CDN and media provider on the Holepunch stack.

## Commands

- `npm run lint` — oxlint checks (`.oxlintrc.json`)
- `ast-grep test` & `python3 scripts/ci/ast_grep_changed.py --base main` — structural code rules (`ast-grep/rules/`)
- `npm run tokens:check` — verify `design/tokens.json` & `design/ui-contract.json` codegen
- `npm run schema` — regenerate `spec/hyperschema/` after wire changes
- `npm test` — test suite (`test/repo-invariants.test.js`, `test/ui-page.test.js`, etc.)
- `python3 sync-native.py check` — check Rust port contract drift (`native.lock`)

Run builds, installs, and deploy commands only when explicitly requested.
