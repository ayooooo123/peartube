#!/usr/bin/env python3
"""Fetches the pinned peartube-native engine libraries that an app build links.

`native.lock` names the peartube-native release, its commit, the app commit it
matches (`jsRef`), the ABI version and each asset's sha256. The apps default to
the JS engine; `-Ppeartube.engine=rust` builds against these prebuilt libraries.

    python3 sync-native.py fetch <asset-key>... <out-dir>
    python3 sync-native.py fetch --local <peartube-native checkout> <asset-key>... <out-dir>
    python3 sync-native.py pin <release-tag>
    python3 sync-native.py engine [js|rust] [surface...]
    python3 sync-native.py check [--strict]
    python3 sync-native.py check --pr <base-sha>
    python3 sync-native.py check --main

Asset keys: android-arm64, android-arm64-dev, android-armv7, darwin-arm64, header. The `-dev`
asset is the dev cargo profile: the apps' debug builds link it so they never
carry a release-speed engine. `fetch` refuses an unpinned
lock, verifies every sha256 and caches downloads in `$XDG_CACHE_HOME` /
`~/.cache/peartube-native/<release>/`. `--local` builds `ffi/build.sh <target>
<dir>` from a checkout instead and checks no hash. `pin` rewrites `native.lock`
from the release's `ffi-manifest.json` and keeps the existing `engine` map.
`check` lists the contract files changed since the lock's `jsRef`; it fails
when a platform's default engine is `rust`, or with `--strict`, which every
build linking the pinned Rust engine runs.

`check --pr <base-sha>` is CI's per-PR gate: when the PR (merge-base..HEAD)
changes a contract file, that file must read the same at HEAD as at an app
commit the Rust port matches, or the check fails. Two commits count: the lock's
`jsRef` (a release pinned in the same PR: `commit`, `jsRef`, `abiVersion` and
`assets` must equal the release's ffi-manifest.json, and `jsRef` the `JS_REF`
GitHub serves for that commit), or the `JS_REF` that GitHub serves for the
lock's `pending` peartube-native commit:

    "pending": {"commit": "<full peartube-native hash>", "pr": <peartube-native PR>}

`pending` needs no release: push the port, set its `JS_REF` to this PR's app
commit, then name it here. `pin` drops it. A PR that changes any pinned field
gets the release check first, even if it changes no contract file.
`check --main` checks `jsRef` against the release the same way, then runs the
test for every contract file changed since `jsRef`, on each push to main.

A pinned `jsRef` must name a commit on app main (`origin/main`, or `main`): a
commit off main is served only while the PR ref that carries it lives.

A `pending` port's `JS_REF` is the app PR's own commit until that PR merges,
which is what pairs a change with its port, so it is not held to main. It must
still be an app commit (not a native commit and not a branch name), and while it
is off app main the pull request body must justify it in one line:

    Pending-jsRef: <sha> is an unmerged app commit; it moves to app main when this change lands.
"""
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent
LOCK = ROOT / "native.lock"
REPO = "https://github.com/ayooooo123/peartube-native"
NATIVE_RAW = "https://raw.githubusercontent.com/ayooooo123/peartube-native"
CONTRACT = ("src", "bin", "worklet/worker.js", ":!src/ui.js")
FULL_HASH = re.compile(r"[0-9a-f]{40}")
# The `Pending-jsRef:` justification line lives in the pull request description body, not in JS_REF
# or native.lock. `\r?` before `$` accepts a body whose line ends with CRLF: without it a CRLF body
# was rejected while the same body with LF endings was accepted.
JUSTIFICATION = re.compile(r"^[ \t]*(?:[-*][ \t]+)?Pending-jsRef:[ \t]+([^\r\n]+)\r?$", re.MULTILINE)
SHA_TOKEN = re.compile(r"(?<![0-9a-zA-Z_])[0-9a-fA-F]{9,40}(?![0-9a-zA-Z_])")
MAIN_WORD = re.compile(r"\bmain\b", re.IGNORECASE)
PINNED = ("release", "commit", "jsRef", "abiVersion", "assets")
ASSET_KEYS = ("android-arm64", "android-arm64-dev", "android-armv7", "darwin-arm64", "header")
OPTIONAL_ASSET_KEYS = frozenset(("android-armv7",))
HEADER = "peartube_native.h"
ENGINES = {"android-tv": "js", "android-app": "js", "desktop": "js", "ios": "js", "relay": "js"}


def default_asset_file(key):
    if key == "header":
        return HEADER
    ext = "dylib" if key.startswith("darwin-") else "so"
    return f"peartube_native_ffi-{key}.{ext}"


def fail(message):
    sys.exit(f"sync-native: {message}")


def load_lock():
    try:
        lock = json.loads(LOCK.read_text())
    except FileNotFoundError:
        fail(f"{LOCK.name} is missing")
    except ValueError as error:
        fail(f"{LOCK.name} is not valid JSON: {error}")
    lock.setdefault("assets", {})
    lock["engine"] = {**ENGINES, **(lock.get("engine") or {})}
    return lock


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def cache_dir(release):
    base = os.environ.get("XDG_CACHE_HOME") or (pathlib.Path.home() / ".cache")
    return pathlib.Path(base) / "peartube-native" / release


def download(url, dest):
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    print(f"download {url}")
    try:
        with urllib.request.urlopen(url, timeout=120) as response, part.open("wb") as out:
            shutil.copyfileobj(response, out)
    except Exception as error:
        part.unlink(missing_ok=True)
        fail(f"{url}: {error}")
    part.replace(dest)


def fetch_asset(lock, key, out_dir):
    if lock.get("release") in (None, "", "unpinned"):
        fail("native.lock is unpinned: the integrator must run "
             "`python3 sync-native.py pin <release-tag>` after peartube-native publishes a release")
    asset = lock["assets"].get(key)
    if not asset or not asset.get("file"):
        release = lock.get("release")
        fail(
            f"native.lock has no asset {key!r} (release {release}); "
            f"pin a peartube-native release that publishes {key!r} with `python3 sync-native.py pin <tag>`"
        )
    want = asset.get("sha256") or ""
    if len(want) != 64:
        fail(f"native.lock has no sha256 for {key!r}")
    release = lock["release"]
    name = asset["file"]
    url = f"{REPO}/releases/download/{release}/{name}"
    cached = cache_dir(release) / name
    if cached.is_file() and sha256(cached) == want:
        print(f"cached {cached}")
    else:
        cached.unlink(missing_ok=True)
        download(url, cached)
        got = sha256(cached)
        if got != want:
            cached.unlink(missing_ok=True)
            fail(f"{name}: sha256 {got} does not match native.lock's {want}")
    out_dir.mkdir(parents=True, exist_ok=True)
    target = out_dir / name
    shutil.copyfile(cached, target)
    print(f"{key} -> {target} ({want})")


def fetch_local(lock, checkout, key, out_dir):
    checkout = pathlib.Path(checkout).expanduser().resolve()
    ffi = checkout / "ffi"
    out_dir.mkdir(parents=True, exist_ok=True)
    if key == "header":
        header = ffi / "include" / HEADER
        if not header.is_file():
            fail(f"{header} is not in the checkout")
        shutil.copyfile(header, out_dir / HEADER)
        print(f"unpinned local header -> {out_dir / HEADER}")
        return
    build = ffi / "build.sh"
    if not build.is_file():
        fail(f"{build} is missing")
    asset = lock["assets"].get(key) or {}
    name = asset.get("file") or default_asset_file(key)
    work = pathlib.Path(tempfile.mkdtemp(prefix=f"peartube-native-{key}-"))
    try:
        print(f"unpinned local build: sh {build} {key} {work}")
        result = subprocess.run(["sh", str(build), key, str(work)], cwd=str(checkout))
        if result.returncode != 0:
            fail(f"ffi/build.sh {key} exited {result.returncode}")
        found = next(work.rglob(name), None)
        if found is None:
            found = next(work.rglob(f"peartube_native_ffi-{key}.*"), None)
        if found is None:
            found = next(work.rglob("libpeartube_native_ffi.*"), None)
        if found is None:
            fail(f"ffi/build.sh {key} wrote no {name} under {work}")
        shutil.copyfile(found, out_dir / name)
        print(f"unpinned local build -> {out_dir / name} (no hash check)")
    finally:
        shutil.rmtree(work, ignore_errors=True)


def cmd_fetch(args):
    local = None
    if "--local" in args:
        index = args.index("--local")
        if index + 1 >= len(args):
            fail("--local needs a peartube-native checkout")
        local = args[index + 1]
        del args[index:index + 2]
    if len(args) < 2:
        fail("usage: fetch [--local <checkout>] <asset-key>... <out-dir>")
    keys, out = args[:-1], pathlib.Path(args[-1]).expanduser().resolve()
    unknown = [key for key in keys if key not in ASSET_KEYS]
    if unknown:
        fail(f"unknown asset key(s) {', '.join(unknown)}; expected {', '.join(ASSET_KEYS)}")
    lock = load_lock()
    for key in keys:
        if local is not None:
            fetch_local(lock, local, key, out)
        else:
            fetch_asset(lock, key, out)
    return 0


def release_lock(tag):
    """The lock fields `pin <tag>` writes, read from the release's ffi-manifest.json."""
    url = f"{REPO}/releases/download/{tag}/ffi-manifest.json"
    with tempfile.TemporaryDirectory(prefix="peartube-native-manifest-") as work:
        manifest_path = pathlib.Path(work) / "ffi-manifest.json"
        download(url, manifest_path)
        try:
            manifest = json.loads(manifest_path.read_text())
        except ValueError as error:
            fail(f"{url}: {error}")
    assets = manifest.get("assets") or {}
    if not isinstance(assets, dict) or not assets:
        fail("ffi-manifest.json has no assets")
    resolved = {}
    for key in ASSET_KEYS:
        if key == "header":
            name = next((name for name in assets if name.endswith(".h")), None)
        else:
            # Suffix, not substring: `android-arm64` must not claim the `-dev` asset.
            name = next((name for name in assets if name.endswith(f"-{key}.so") or name.endswith(f"-{key}.dylib")), None)
        if name is None:
            if key in OPTIONAL_ASSET_KEYS:
                continue
            fail(f"ffi-manifest.json has no asset for {key!r}: {', '.join(assets)}")
        digest = assets[name]
        if not isinstance(digest, str) or len(digest) != 64:
            fail(f"ffi-manifest.json has no sha256 for {name}")
        resolved[key] = {"file": name, "sha256": digest}
    return {
        "release": tag,
        "commit": manifest.get("commit", ""),
        "jsRef": manifest.get("jsRef", ""),
        "abiVersion": manifest.get("abiVersion", 1),
        "assets": resolved,
    }


def cmd_pin(args):
    if len(args) != 1:
        fail("usage: pin <release-tag>")
    previous = load_lock() if LOCK.is_file() else {}
    lock = {**release_lock(args[0]), "engine": previous.get("engine") or dict(ENGINES)}
    LOCK.write_text(json.dumps(lock, indent=2) + "\n")
    print(f"native.lock pinned to {lock['release']} ({lock['commit'][:9] or 'no commit'}); "
          f"engines: {', '.join(f'{k}={v}' for k, v in lock['engine'].items())}")
    return 0


def git(*args):
    return subprocess.run(["git", "-C", str(ROOT), *args], capture_output=True, text=True)


def have_commit(ref):
    if git("cat-file", "-e", f"{ref}^{{commit}}").returncode == 0:
        return True
    # A squash merge leaves a PR's commits off main; GitHub still serves them by hash.
    if not FULL_HASH.fullmatch(ref) or git("remote", "get-url", "origin").returncode != 0:
        return False
    git("fetch", "-q", "--no-tags", "origin", ref)
    return git("cat-file", "-e", f"{ref}^{{commit}}").returncode == 0


def app_main():
    """The ref holding app main; a checkout without one gets a fetch, not a silent pass."""
    refs = ("origin/main", "main")
    for ref in refs:
        if git("rev-parse", "--verify", "--quiet", ref).returncode == 0:
            return ref
    if git("remote", "get-url", "origin").returncode != 0:
        fail("no main branch and no origin remote to compare a JS_REF with app main")
    git("fetch", "-q", "--no-tags", "origin", "main")
    for ref in (*refs, "FETCH_HEAD"):
        if git("rev-parse", "--verify", "--quiet", ref).returncode == 0:
            return ref
    fail("cannot resolve app main; fetch full history (fetch-depth: 0)")


def require_on_main(ref, field):
    """Fails unless `ref` is a commit on app main: a pin must outlive the PR that set it."""
    main = app_main()
    if git("merge-base", "--is-ancestor", ref, main).returncode == 0:
        return
    fail(f"{field} {ref[:9]} is not an ancestor of app main ({main}); "
         "a JS_REF must name a commit on main, not a PR head that only borrows its ref")


def pr_body():
    """The pull request body this run was handed, or None on a push or a local run.

    A pull_request event with body=null returns "" (unjustified), not None.
    """
    path = os.environ.get("GITHUB_EVENT_PATH") or ""
    if not path or not pathlib.Path(path).is_file():
        return None
    try:
        event = json.loads(pathlib.Path(path).read_text())
    except ValueError:
        return None
    pull = event.get("pull_request")
    if not isinstance(pull, dict):
        return None
    body = pull.get("body")
    return body if isinstance(body, str) else ""


def justifies_pending(body, js_ref):
    """True when `body` has a dedicated Pending-jsRef line naming `js_ref` (full or prefix) and `main`."""
    for line in JUSTIFICATION.findall(body):
        if not MAIN_WORD.search(line):
            continue
        if any(js_ref.startswith(tok.lower()) for tok in SHA_TOKEN.findall(line)):
            return True
    return False


def require_pending_justification(js_ref):
    """Fails unless a pending JS_REF off app main is justified in the pull request body."""
    if git("merge-base", "--is-ancestor", js_ref, app_main()).returncode == 0:
        return
    body = pr_body()
    if body is None:
        print("no pull_request body in this run (a push or a local run): a pending JS_REF off app main "
              "is justified in the pull request that sets it.")
        return
    if justifies_pending(body, js_ref):
        return
    fail(f"native.lock pending JS_REF {js_ref[:9]} is not on app main and the pull request body does not "
         f'justify it; add "Pending-jsRef: {js_ref[:9]} is an unmerged app commit; it moves to app main '
         'when this change lands."')


def changed_between(a, b, paths):
    diff = git("diff", "--name-only", a, b, "--", *paths)
    if diff.returncode != 0:
        fail(diff.stderr.strip() or "git diff failed")
    return [line for line in diff.stdout.splitlines() if line]


def native_js_ref(commit, what):
    """The app commit that peartube-native `commit`'s JS_REF names, read from GitHub."""
    url = f"{NATIVE_RAW}/{commit}/JS_REF"
    try:
        with urllib.request.urlopen(url, timeout=30) as response:
            js_ref = response.read().decode().strip()
    except urllib.error.HTTPError as error:
        if error.code == 404:
            fail(f"{what} {commit[:9]} is not on GitHub or has no JS_REF ({url}); push it first")
        fail(f"{url}: HTTP {error.code}")
    except (urllib.error.URLError, OSError) as error:
        fail(f"{what} {commit[:9]}: cannot read {url}: {error}")
    if not FULL_HASH.fullmatch(js_ref):
        fail(f"peartube-native {commit[:9]} JS_REF is not a full app commit hash: {js_ref!r}")
    if not have_commit(js_ref):
        fail(f"peartube-native {commit[:9]} JS_REF {js_ref[:9]} is not an app commit on GitHub")
    return js_ref


def check_release(lock, jsref, base_lock=None):
    """Fails unless jsRef is the JS_REF of the release's peartube-native commit: only `pin` may move it."""
    release, commit = lock.get("release"), lock.get("commit")
    if release in (None, "", "unpinned") or not isinstance(commit, str) or not FULL_HASH.fullmatch(commit):
        fail("native.lock names no released peartube-native commit; pin one with `python3 sync-native.py pin <ffi-tag>`")
    repin = "pin the release that ports it with `python3 sync-native.py pin <ffi-tag>` instead of editing jsRef"
    if base_lock is not None and base_lock.get("jsRef") != jsref and base_lock.get("commit") == commit:
        fail(f"native.lock jsRef moved to {jsref[:9]} but release {release} ({commit[:9]}) did not change; {repin}")
    # Builds download the assets named by the release tag, so every pinned field must be that release's.
    published = release_lock(release)
    stale = [field for field in ("commit", "jsRef", "abiVersion", "assets") if lock.get(field) != published[field]]
    if stale:
        fail(f"native.lock does not match release {release}'s ffi-manifest.json in {', '.join(stale)}; {repin}")
    js_ref = native_js_ref(commit, f"release {release}'s peartube-native commit")
    if js_ref != jsref:
        fail(f"native.lock jsRef {jsref[:9]} is not release {release}'s JS_REF {js_ref[:9]} "
             f"(peartube-native {commit[:9]}); {repin}")


def pending_port(lock):
    """(peartube-native commit, the app commit its JS_REF names), read from GitHub, or None.

    This JS_REF is the app PR's own commit until that PR merges, so app main is not required here.
    """
    pending = lock.get("pending")
    if pending is None:
        return None
    commit = pending.get("commit") if isinstance(pending, dict) else None
    if not isinstance(commit, str) or not FULL_HASH.fullmatch(commit):
        fail('native.lock "pending" must be {"commit": "<full peartube-native hash>", "pr": <number>}')
    return commit, native_js_ref(commit, "pending peartube-native commit")


def require_jsref(jsref):
    if not jsref:
        fail("native.lock has no jsRef; pin a peartube-native release with `python3 sync-native.py pin <ffi-tag>`")
    if not have_commit(jsref):
        fail(f"native.lock jsRef {jsref} is not in this checkout's history and origin does not serve it; "
             "fetch full history (fetch-depth: 0) or re-pin a release whose JS_REF is an app commit on GitHub")
    require_on_main(jsref, "native.lock jsRef")


def cmd_gate(args):
    """CI's pairing gate: the contract files in scope must read the same at HEAD as at a ported app commit."""
    if args == ["--main"]:
        base = None
    elif len(args) == 2 and args[0] == "--pr":
        base = args[1]
    else:
        fail("usage: sync-native.py check --pr <base-sha> | --main")
    lock = load_lock()
    jsref = lock.get("jsRef") or ""
    if base is not None:
        if not have_commit(base):
            fail(f"PR base {base} is not in this checkout's history; check out with fetch-depth: 0")
        merge_base = git("merge-base", base, "HEAD")
        if merge_base.returncode != 0:
            fail(f"no merge base between {base} and HEAD")
        merge_base = merge_base.stdout.strip()
        shown = git("show", f"{merge_base}:native.lock")
        try:
            base_lock = json.loads(shown.stdout) if shown.returncode == 0 else None
        except ValueError:
            base_lock = None
        # A PR that re-pins must pin a whole published release, whatever else it changes.
        repinned = base_lock is None or any(base_lock.get(field) != lock.get(field) for field in PINNED)
        if repinned:
            require_jsref(jsref)
            check_release(lock, jsref, base_lock)
        pending_changed = (base_lock.get("pending") if base_lock else None) != lock.get("pending")
        if pending_changed and lock.get("pending") is not None:
            _, pending_js_ref = pending_port(lock)
            require_pending_justification(pending_js_ref)
        changed = changed_between(merge_base, "HEAD", CONTRACT)
        if not changed:
            print("this PR changes no engine contract file.")
            return 0
        scope = [f":(literal){name}" for name in changed]
    require_jsref(jsref)
    if base is None:
        # Main's drift is measured from jsRef, so a hand-edited jsRef would hide it.
        check_release(lock, jsref)
        changed = changed_between(jsref, "HEAD", CONTRACT)
        if not changed:
            print(f"engine contract unchanged since jsRef {jsref[:9]}.")
            return 0
        scope = list(CONTRACT)
    elif not changed_between(jsref, "HEAD", scope):
        if not repinned:
            check_release(lock, jsref, base_lock)
        print(f"native.lock jsRef {jsref[:9]} (release {lock['release']}) matches every changed contract file.")
        return 0
    port = pending_port(lock)
    if port is not None:
        commit, js_ref = port
        differs = changed_between(js_ref, "HEAD", scope)
        if not differs:
            require_pending_justification(js_ref)
            print(f"pending peartube-native {commit[:9]} (JS_REF {js_ref[:9]}) ports every changed contract file.")
            return 0
    where = "this PR changes" if base is not None else f"main changed since native.lock's jsRef {jsref[:9]}"
    print(f"{where} engine contract files the Rust engine does not match:")
    for name in changed:
        print(f"  {name}")
    if port is not None:
        print(f"native.lock's pending peartube-native {commit[:9]} ports app commit {js_ref[:9]}, "
              "which differs from HEAD in:")
        for name in differs:
            print(f"  {name}")
    print("Pair the change with its Rust port in peartube-native, then either:")
    print("  - set the port's JS_REF to the app commit that has these files, push it, and add to native.lock:")
    print('      "pending": {"commit": "<full peartube-native hash>", "pr": <peartube-native PR number>}')
    print("  - or pin a release that matches it: python3 sync-native.py pin ffi-<hash>")
    return 1


def cmd_check(args):
    if args and args[0] in ("--pr", "--main"):
        return cmd_gate(args)
    lock = load_lock()
    rust = sorted(platform for platform, engine in lock.get("engine", {}).items() if engine == "rust")
    # --strict: a build that links the Rust engine fails on any drift, whatever the defaults say.
    if args == ["--strict"]:
        rust = rust or ["this build"]
    elif args:
        fail("usage: sync-native.py check [--strict | --pr <base-sha> | --main]")
    jsref = lock.get("jsRef") or ""
    if lock.get("release") in (None, "", "unpinned"):
        print("native.lock is unpinned; no released engine to check against.")
        return 1 if rust else 0
    if not jsref:
        print("native.lock has no jsRef.")
        return 1 if rust else 0
    # An absent pin fails in every mode: a check must not pass when the pin it checks is missing.
    require_jsref(jsref)
    diff = subprocess.run(
        ["git", "-C", str(ROOT), "diff", "--name-only", jsref, "HEAD", "--", *CONTRACT],
        capture_output=True, text=True,
    )
    if diff.returncode != 0:
        print(diff.stderr.strip() or "git diff failed")
        return 1
    changed = [line for line in diff.stdout.splitlines() if line]
    if not changed:
        print(f"engine contract unchanged since jsRef {jsref[:9]}.")
        return 0
    print(f"app contract files changed since native.lock's jsRef {jsref[:9]}:")
    for name in changed:
        print(f"  {name}")
    if rust:
        print(f"rust engine ({', '.join(rust)}): re-pin after peartube-native matches this commit")
        return 1
    print("every platform defaults to js; a rust build runs this check with --strict")
    return 0


def cmd_engine(args):
    lock = load_lock()
    engines = lock["engine"]
    if not args:
        for surface, choice in engines.items():
            print(f"{surface}={choice}")
        return 0
    choice, targets = args[0], args[1:] or list(ENGINES)
    if choice not in ("js", "rust"):
        fail(f"engine must be js or rust, not {choice!r}")
    bad = [t for t in targets if t not in ENGINES]
    if bad:
        fail(f"unknown surface(s) {', '.join(bad)}; expected {', '.join(ENGINES)}")
    if choice == "rust" and any(t != "relay" for t in targets):
        rc = cmd_check(["--strict"])
        if rc != 0:
            return rc
    for t in targets:
        engines[t] = choice
    LOCK.write_text(json.dumps(lock, indent=2) + "\n")
    print(", ".join(f"{k}={v}" for k, v in engines.items()))
    return 0


def main(argv):
    if not argv or argv[0] in ("-h", "--help"):
        print(__doc__)
        return 0 if argv else 2
    command, rest = argv[0], argv[1:]
    if command == "fetch":
        return cmd_fetch(rest)
    if command == "pin":
        return cmd_pin(rest)
    if command == "check":
        return cmd_check(rest)
    if command == "engine":
        return cmd_engine(rest)
    fail(f"unknown command {command!r}; try --help")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
