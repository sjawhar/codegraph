#!/usr/bin/env python3
"""Tests of the c-r4-update oracle and comparison on a fixture whose readers are named.

The fixture's target renames a declaration (its reader must be in scope), deletes a file (its reader must be in
scope, the file must not), edits a body without changing any declaration's answer (that declaration's reader must
not be in scope), adds a file, changes a changed file's references, and changes a tsconfig path alias in a
subproject (the alias reader must be in scope); an unrelated file with references of its own must stay out.
The planted defect drops one named reader; the comparison must then fail. Needs CR4_TEST_CLI: bin/codegraph of a
linux-x64 release archive.

  CR4_TEST_CLI=<.../codegraph-linux-x64/bin/codegraph> python3 oracle_test.py
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import compare  # noqa: E402
import oracle  # noqa: E402

REPO = 'github.com/example/cr4-oracle-fixture'
NAMED_SCOPE = ['added.ts', 'caller.ts', 'goneReader.ts', 'reader.ts', 'sub/aliased.ts']
PARENT_FILES = {
    'lib.ts': "export function oldName(): number { return 1; }\nexport function keep(): number { return 2; }\n",
    'reader.ts': "import { oldName } from './lib';\nexport function readIt() { return oldName(); }\n",
    'caller.ts': "import { keep } from './lib';\nexport function callIt() { return keep(); }\n",
    'body.ts': "export function stable(): number {\n  return 1;\n}\n",
    'stableReader.ts': "import { stable } from './body';\nexport function useStable() { return stable(); }\n",
    'gone.ts': "export function goneFn(): number { return 3; }\n",
    'goneReader.ts': "import { goneFn } from './gone';\nexport function useGone() { return goneFn(); }\n",
    'far.ts': "function localHelper(): number { return 4; }\nexport function farAway() { return localHelper(); }\n",
    'sub/tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["lib1/*"]}}}\n',
    'sub/lib1/u.ts': "export function foo(): number { return 5; }\n",
    'sub/lib2/u.ts': "export function foo(): number { return 6; }\n",
    'sub/aliased.ts': "import { foo } from '@lib/u';\nexport function viaAlias() { return foo(); }\n",
}
TARGET_EDITS = {
    'lib.ts': "export function newName(): number { return 1; }\nexport function keep(): number { return 2; }\n",
    'caller.ts': "import { keep } from './lib';\nexport function callIt() { return keep() + 1; }\n",
    'body.ts': "export function stable(): number {\n  return 2;\n}\n",
    'added.ts': "import { keep } from './lib';\nexport function addedFn() { return keep(); }\n",
    'sub/tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["lib2/*"]}}}\n',
}


def run(args, cwd=None, env=None):
    return subprocess.run(args, cwd=cwd, env=env, check=True, capture_output=True, text=True).stdout


class Fixture:
    def __init__(self, root, cli):
        self.root, self.cli = Path(root), cli
        self.source = self.root / 'source'
        self.source.mkdir()
        git = ['git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid']
        run(['git', 'init', '-q', '-b', 'main', '.'], self.source)
        run(['git', 'remote', 'add', 'origin', f'https://{REPO}.git'], self.source)
        self.write(PARENT_FILES)
        run(['git', 'add', '-A'], self.source)
        run([*git, 'commit', '-qm', 'parent'], self.source)
        self.parent = run(['git', 'rev-parse', 'HEAD'], self.source).strip()
        self.write(TARGET_EDITS)
        (self.source / 'gone.ts').unlink()
        run(['git', 'add', '-A'], self.source)
        run([*git, 'commit', '-qm', 'target'], self.source)
        self.target = run(['git', 'rev-parse', 'HEAD'], self.source).strip()

    def write(self, files):
        for name, text in files.items():
            (self.source / name).parent.mkdir(parents=True, exist_ok=True)
            (self.source / name).write_text(text)

    def codegraph(self, store, *args, extra=None):
        xdg = self.root / f'xdg-{store.name}'
        (xdg / 'codegraph').mkdir(parents=True, exist_ok=True)
        (xdg / 'codegraph' / 'shared.json').write_text(json.dumps(
            {'store': str(store), 'repositories': [{'repo': REPO, 'defaultBranch': 'main', 'sourceClone': str(self.source)}]}))
        env = {**os.environ, 'XDG_CONFIG_HOME': str(xdg), 'CODEGRAPH_SHARED_DIR': str(store), 'CODEGRAPH_TELEMETRY': '0',
               'NO_COLOR': '1', **(extra or {})}
        return run([self.cli, *args], self.source, env)

    def base(self, name, commit):
        store = self.root / name
        store.mkdir(mode=0o700)
        self.codegraph(store, 'base', 'build', '--repo', REPO, '--commit', commit)
        generation = (store / REPO / 'newest').read_text().strip()
        return store, generation, store / REPO / 'bases' / generation / 'codegraph.db'


class OracleTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cli = os.environ.get('CR4_TEST_CLI')
        if not cli:
            raise unittest.SkipTest('CR4_TEST_CLI is not set: UNKNOWN, not a pass')
        cls.tmp = tempfile.TemporaryDirectory()
        f = cls.fixture = Fixture(cls.tmp.name, cli)
        cls.parent_store, cls.parent_generation, cls.parent_db = f.base('parent', f.parent)
        _, _, cls.target_db = f.base('fresh', f.target)
        cls.diff = oracle.git_diff(str(f.source), f.parent, f.target)
        cls.result = oracle.compute(str(cls.parent_db), str(cls.target_db), cls.diff)
        run(['git', 'checkout', '-q', '--detach', f.target], f.source)
        cls.unscoped_trace = Path(cls.tmp.name) / 'resolved-files'
        f.codegraph(cls.parent_store, 'base', 'update', '--repo', REPO, '--parent', cls.parent_generation,
                    extra={'CODEGRAPH_TRACE_RESOLVE': str(cls.unscoped_trace)})

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def trace(self, paths, complete=True, count=None):
        path = Path(self.tmp.name) / f'trace-{len(paths)}-{complete}-{count}'
        body = ''.join(f'{p}\n' for p in paths)
        if complete:
            body += f'#complete {len(set(paths)) if count is None else count}\n'
        path.write_text(body)
        return compare.read_trace(path)

    def test_difference_list_is_not_the_expected_scope(self):
        self.assertEqual(sorted(p for _, p in self.diff), ['added.ts', 'body.ts', 'caller.ts', 'gone.ts', 'lib.ts', 'sub/tsconfig.json'])
        self.assertNotEqual(sorted(p for _, p in self.diff), self.result['expected'])

    def test_oracle_names_the_fixture_readers(self):
        self.assertEqual(self.result['expected'], NAMED_SCOPE)
        self.assertIn('name-answer', self.result['reasons']['reader.ts'])
        self.assertIn('alias-config-rerun', self.result['reasons']['sub/aliased.ts'])
        for path in ('far.ts', 'stableReader.ts', 'gone.ts', 'body.ts', 'lib.ts'):
            self.assertNotIn(path, self.result['expected'])

    def test_exact_trace_passes(self):
        self.assertEqual(compare.compare(self.trace(NAMED_SCOPE), NAMED_SCOPE)['verdict'], 'PASS')

    def test_planted_defect_dropping_a_named_reader_fails_the_comparison(self):
        planted = oracle.compute(str(self.parent_db), str(self.target_db), self.diff, plant_drop='reader.ts')['expected']
        self.assertNotIn('reader.ts', planted)
        result = compare.compare(self.trace(NAMED_SCOPE), planted)
        self.assertEqual(result['verdict'], 'FAIL')
        self.assertEqual(result['extra'], ['reader.ts'])
        result = compare.compare(self.trace([p for p in NAMED_SCOPE if p != 'reader.ts']), self.result['expected'])
        self.assertEqual((result['verdict'], result['missing']), ('FAIL', ['reader.ts']))

    def test_unscoped_update_fails_and_visits_the_unrelated_file(self):
        trace = compare.read_trace(self.unscoped_trace)
        self.assertEqual(trace['status'], 'complete')
        result = compare.compare(trace, self.result['expected'], named='far.ts')
        self.assertEqual(result['verdict'], 'FAIL')
        self.assertIn('far.ts', result['extra'])
        self.assertTrue(result['namedInTrace'])
        self.assertFalse(result['namedExpected'])

    def test_unknown_trace_rules(self):
        self.assertEqual(compare.compare(compare.read_trace(Path(self.tmp.name) / 'absent'), NAMED_SCOPE)['verdict'], 'UNKNOWN')
        self.assertEqual(compare.compare(self.trace(NAMED_SCOPE, complete=False), NAMED_SCOPE)['verdict'], 'UNKNOWN')
        self.assertEqual(compare.compare(self.trace(NAMED_SCOPE, count=4), NAMED_SCOPE)['verdict'], 'UNKNOWN')
        self.assertEqual(compare.compare(self.trace([]), [])['verdict'], 'PASS')

    def test_violation_qualification(self):
        record = {'path': 'far.ts', 'job': 'j', 'podUid': 'u', 'commit': 'c'}
        ok = compare.qualifies(record, {'timeCreated': '2026-12-31T01:00:00Z'}, 'far.ts', 'j', 'u', 'c', '2026-12-31T02:00:00Z')
        self.assertEqual(ok, (True, []))
        late = compare.qualifies(record, {'timeCreated': '2026-12-31T03:00:00Z'}, 'far.ts', 'j', 'u', 'c', '2026-12-31T02:00:00Z')
        self.assertFalse(late[0])
        other = compare.qualifies({**record, 'podUid': 'v'}, {'timeCreated': '2026-12-31T01:00:00Z'}, 'far.ts', 'j', 'u', 'c', '2026-12-31T02:00:00Z')
        self.assertFalse(other[0])
        unknown = compare.compare(compare.read_trace(Path(self.tmp.name) / 'absent'), NAMED_SCOPE, 'far.ts', ok)
        self.assertEqual(unknown['verdict'], 'FAIL')


if __name__ == '__main__':
    unittest.main(verbosity=2)
