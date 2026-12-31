"""Reject growth beyond 1,000 lines in source files changed by a PR."""

import argparse
import os
import subprocess

LIMIT = 1000
EXTENSIONS = (b'.js', b'.mjs', b'.cjs', b'.ts', b'.rs', b'.kt', b'.kts', b'.swift', b'.py')


def lines(blob):
    data = subprocess.check_output(['git', 'cat-file', 'blob', blob])
    return data.count(b'\n') + int(bool(data) and not data.endswith(b'\n'))


def check(base, head):
    # Raw records carry both blob IDs, even when the original path changed.
    diff = subprocess.check_output([
        'git', 'diff', '--raw', '--no-abbrev', '-z', '--find-renames',
        '--diff-filter=AMRT', base, head, '--',
    ])
    fields = iter(diff.split(b'\0'))
    failed = False
    for header in fields:
        if not header:
            break
        old_mode, mode, old, new, status = header.split()
        original = next(fields)
        path = next(fields) if status.startswith(b'R') else original
        if not mode.startswith(b'100') or not path.endswith(EXTENSIONS):
            continue
        existing = old_mode.startswith(b':100') and original.endswith(EXTENSIONS)
        if existing and old == new:
            continue
        size = lines(new)
        if size <= LIMIT:
            continue
        previous = lines(old) if existing else 0
        if size > previous:
            print(f'[source-size] {os.fsdecode(path)!r}: {previous} -> {size} lines; limit {max(LIMIT, previous)}')
            failed = True
    return failed


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base', required=True)
    args = parser.parse_args()
    base = subprocess.check_output(['git', 'merge-base', args.base, 'HEAD'], text=True).strip()
    raise SystemExit(check(base, 'HEAD'))
