import contextlib
import io
import subprocess
import tempfile
import unittest

from source_size import check


def tree(files):
    entries = []
    for name, content in files.items():
        blob = subprocess.check_output(['git', 'hash-object', '-w', '--stdin'], input=content)
        entries.append(b'100644 blob ' + blob.strip() + b'\t' + name.encode() + b'\0')
    return subprocess.check_output(['git', 'mktree', '-z'], input=b''.join(entries)).strip()


class SourceSizeTest(unittest.TestCase):
    def test_changed_files(self):
        with tempfile.TemporaryDirectory() as folder, contextlib.chdir(folder):
            subprocess.run(['git', 'init', '-q'], check=True)
            base = tree({'untouched.js': b'u\n' * 1100, 'deleted.ts': b'd\n' * 1200,
                         'old name.kt': b'r\n' * 1200, 'same.py': b's\n' * 1100,
                         'cross.rs': b'x\n' * 1000})
            allowed = {'untouched.js': b'u\n' * 1100, 'new\nname.kt': b'r\n' * 1100,
                       'same.py': b't\n' * 1100, 'cross.rs': b'x\n' * 1000,
                       'new.swift': b'n\n' * 1000, 'notes.md': b'a\n' * 2000}
            self.assertFalse(check(base, tree(allowed)))
            rejected = {'new\nname.kt': b'r\n' * 1201, 'cross.rs': b'x\n' * 1000 + b'x',
                        'new.swift': b'n\n' * 1001, 'same.py': b's\n' * 1101}
            with contextlib.redirect_stdout(io.StringIO()) as output:
                self.assertTrue(check(base, tree({**allowed, **rejected})))
            self.assertEqual({line.removeprefix('[source-size] ').split(':')[0]
                              for line in output.getvalue().splitlines()},
                             {repr(name) for name in rejected})
