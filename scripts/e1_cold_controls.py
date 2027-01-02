#!/usr/bin/env python3
"""Qualify cold replay with named faults in the produced graph and its next update."""

from contextlib import closing
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
from types import SimpleNamespace

from e1_cases import require
from e1_measure import copy_owned, reopen
from e1_postings import audit_reverse_postings, create_store
from e1_common import DB_PATH, HERE, CommandFailed, build, invoke, restore_prior


def out(row):
    print(json.dumps(row, sort_keys=True, allow_nan=False), flush=True)


def run_command(command, output, cwd):
    result = subprocess.run([str(arg) for arg in command], cwd=cwd, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, check=False)
    output.write_bytes(result.stdout + b'\n' + result.stderr)
    data = json.loads(result.stdout) if result.stdout else {}
    return result.returncode, data


def replay(node, cli, base, target_source, destination, paths, base_postings, *flags, expected_refusal=None):
    destination.mkdir()
    candidate = destination / 'tree'
    shutil.copytree(target_source, candidate, ignore=shutil.ignore_patterns('.codegraph'))
    restore_prior(base, candidate)
    postings = destination / 'postings.sqlite'
    copy_owned(base_postings, postings)
    command = [sys.executable, HERE / 'e1_cold.py', '--base-root', base, '--edited-root', candidate,
               '--postings', postings, '--evidence', destination / 'evidence', '--node', node, '--cli', cli,
               '--fixture-paths', paths, '--no-fallback', *flags]
    code, result = run_command(command, destination / 'status.log', candidate)
    out({'control': flags[0] if flags else 'intact', 'candidate': result, 'exit': code})
    if expected_refusal:
        require(code == 0 and result.get('status') == 'unsupported' and result.get('reasonCode') == expected_refusal,
                'module_layout_refusal_not_observed')
        return candidate, postings
    require(code == 0 and result['status'] == 'candidate' and result['route'] == 'incremental', 'control_not_selective')
    return candidate, postings


def retained_calls(db_path, caller, name):
    with closing(sqlite3.connect(db_path.as_uri() + '?mode=ro', uri=True)) as db:
        return list(db.execute('''SELECT t.name, t.file_path, e.line, e.col
          FROM edges e JOIN nodes s ON s.id=e.source JOIN nodes t ON t.id=e.target
          WHERE s.name=? AND t.name=? AND e.kind='calls' ORDER BY e.line, e.col''', (caller, name)))


def create_index(cli, tree, evidence):
    build(cli, tree, evidence, capture=True)
    postings = evidence / 'postings.sqlite'
    create_store(postings, evidence / 'refs.ndjson')
    return postings


def withdrawal(node, cli, root):
    root.mkdir()
    base, oracle = root / 'base', root / 'oracle'
    for tree, repeated in ((base, True), (oracle, False)):
        tree.mkdir()
        (tree / 'go.mod').write_text('module example.test/withdrawal\n\ngo 1.23\n')
        (tree / 'callee.go').write_text('package fixture\nfunc E1Target() {}\n')
        calls = '\n E1Target()' if repeated else '\n // withdrawn '
        (tree / 'caller.go').write_text(f'package fixture\nfunc E1Caller() {{\n E1Target(){calls}\n}}\n')
    paths = root / 'paths.json'
    paths.write_text('["caller.go"]\n')
    base_postings = create_index(cli, base, root / 'base-evidence')
    rotten, _ = replay(node, cli, base, oracle, root / 'omitted', paths, base_postings, '--omit-withdrawal')
    treated, _ = replay(node, cli, base, oracle, root / 'intact', paths, base_postings)
    create_index(cli, oracle, root / 'oracle-evidence')
    wrong, right, expected = [retained_calls(tree / DB_PATH, 'E1Caller', 'E1Target') for tree in (rotten, treated, oracle)]
    require(len(wrong) == 2 and len(expected) == 1 and right == expected, 'old_only_withdrawal_control_blind')
    out({'control': 'old_only_withdrawal', 'omittedCalls': len(wrong), 'treatedCalls': len(right), 'oracleCalls': len(expected)})


def synthesis(node, cli, root):
    setup = root / 'cases'
    root.mkdir()
    invoke([node, HERE / 'e1-synthesis-control.cjs', 'prepare', setup], root, root / 'setup.log', 'synthesis_fixture_setup')
    for kind in ('body', 'ownership'):
        fixture = setup / kind
        old, edited = fixture / 'base', fixture / 'target'
        files = {str(path.relative_to(root)): path for path in (old, edited)}
        require(len(files) == 2 and all(path.is_dir() for path in files.values()), 'synthesis_fixture_missing')
        old_store = create_index(cli, old, fixture / 'base-evidence')
        edited_store = create_index(cli, edited, fixture / 'oracle-evidence')
        for direction, base, target, store in (('forward', old, edited, old_store), ('reverse', edited, old, edited_store)):
            prefix = fixture / direction
            prefix.mkdir()
            if kind == 'ownership' and direction == 'forward':
                candidate, _ = replay(node, cli, base, target, prefix / 'omission', fixture / 'paths.json', store, '--omit-ownership')
                code, result = run_command([node, HERE / 'e1-synthesis-control.cjs', 'check', kind, direction,
                                            base / DB_PATH, candidate / DB_PATH, target / DB_PATH],
                                           prefix / 'omission.log', fixture)
                require(code == 1, 'go_ownership_omission_control_blind')
                out({'control': 'derived_ownership_omission', 'exit': code, **result})
            candidate, _ = replay(node, cli, base, target, prefix / 'intact', fixture / 'paths.json', store)
            code, result = run_command([node, HERE / 'e1-synthesis-control.cjs', 'check', kind, direction,
                                        base / DB_PATH, candidate / DB_PATH, target / DB_PATH],
                                       prefix / 'intact.log', fixture)
            require(code == 0, 'go_synthesis_intact_fixture_failed')
            out({'control': 'derived_' + kind, 'direction': direction, 'exit': code, **result})


def deletion_and_module(node, cli, root):
    root.mkdir()
    base, oracle = root / 'base', root / 'oracle'
    for tree in (base, oracle):
        tree.mkdir()
        (tree / 'go.mod').write_text('module example.test/deletion\n\ngo 1.23\n')
        (tree / 'caller.go').write_text('package fixture\nfunc E1Deletes() { E1Gone(); E1Stays() }\nfunc E1Stays() {}\n')
    (base / 'gone.go').write_text('package fixture\nfunc E1Gone() {}\n')
    deleted_path = root / 'deleted-path.json'
    deleted_path.write_text('["gone.go"]\n')
    base_store = create_index(cli, base, root / 'base-evidence')
    candidate, _ = replay(node, cli, base, oracle, root / 'delete-file', deleted_path, base_store)
    create_index(cli, oracle, root / 'oracle-evidence')
    prior, edited, expected = [retained_calls(tree / DB_PATH, 'E1Deletes', 'E1Gone') for tree in (base, candidate, oracle)]
    require(len(prior) == 1 and not edited and not expected, 'deletion_result_not_observed')
    with closing(sqlite3.connect((candidate / DB_PATH).as_uri() + '?mode=ro', uri=True)) as db:
        require(not db.execute("SELECT 1 FROM files WHERE path='gone.go'").fetchone(), 'deleted_file_row_retained')
    out({'control': 'whole_file_deletion', 'priorCalls': len(prior), 'candidateCalls': len(edited), 'oracleCalls': len(expected)})

    module = root / 'changed-module'
    shutil.copytree(base, module, ignore=shutil.ignore_patterns('.codegraph'))
    (module / 'go.mod').write_text('module example.test/relocated\n\ngo 1.23\n')
    module_path = root / 'module-path.json'
    module_path.write_text('["go.mod"]\n')
    replay(node, cli, base, module, root / 'module-layout', module_path, base_store,
           expected_refusal='changed-extraction-or-module-config')
    out({'control': 'module_layout', 'status': 'unqualified_incremental', 'refusal': 'changed-extraction-or-module-config'})


def two_edit(node, cli, root):
    root.mkdir()
    trees = [root / str(index) for index in range(3)]
    for index, tree in enumerate(trees):
        tree.mkdir()
        (tree / 'go.mod').write_text('module example.test/twoedit\n\ngo 1.23\n')
        (tree / 'caller.go').write_text('package fixture\nfunc E1Reader() { Selected.Work() }\n')
        selected = 'BackingA{}' if index == 0 else 'MakeSelected(0)'
        (tree / 'constructor.go').write_text(f'package fixture\nvar Selected = {selected}\n')
        factory = 'func MakeSelected(int) BackingC { return BackingC{} }' if index < 2 else 'type MakeSelected = BackingD'
        (tree / 'b.go').write_text(f'package fixture\n{factory}\nfunc e1Root() {{ e1Leaf() }}\nfunc e1Leaf() {{}}\n')
        for name in ('A', 'C', 'D'):
            definition = 'int' if name == 'D' else 'struct{}'
            (tree / f'impl_{name}.go').write_text(
                f'package fixture\ntype Backing{name} {definition}\nfunc (Backing{name}) Work() {{}}\n')
    paths1 = root / 'constructor-path.json'
    paths1.write_text('["constructor.go"]\n')
    paths2 = root / 'factory-path.json'
    paths2.write_text('["b.go"]\n')
    base_store = create_index(cli, trees[0], root / 'base-evidence')
    good1, new_store = replay(node, cli, trees[0], trees[1], root / 'first-intact', paths1, base_store)
    bad1, old_store = replay(node, cli, trees[0], trees[1], root / 'first-stale', paths1, base_store, '--retain-old-postings')
    first_oracle = root / 'first-oracle'
    shutil.copytree(trees[1], first_oracle)
    create_index(cli, first_oracle, root / 'first-oracle-evidence')
    probes = root / 'reopen-probes.json'
    probes.write_text(json.dumps([{'id': 'caller', 'path': 'caller.go', 'name': 'E1Reader', 'requirePresent': True}]))

    def reopened_output(tree, label):
        path = root / f'{label}.json'
        reopen(SimpleNamespace(node=node), tree, probes, path)
        result = json.loads(path.read_bytes())
        require(result['witnesses']['namedWitnesses'] == 1, 'two_edit_reopen_missing_caller')
        return result['reads']

    first = [reopened_output(tree, label) for tree, label in
             ((good1, 'first-intact'), (bad1, 'first-stale'), (first_oracle, 'first-oracle'))]
    require(first[0] == first[1] == first[2], 'stale_postings_changed_first_output')
    audit = audit_reverse_postings(old_store)
    require(audit['posting']['missing'] > 0, 'first_update_left_no_missing_posting')
    good2, _ = replay(node, cli, good1, trees[2], root / 'second-intact', paths2, new_store)
    bad2, _ = replay(node, cli, bad1, trees[2], root / 'second-stale', paths2, old_store)
    create_index(cli, trees[2], root / 'final-oracle')
    checked = [retained_calls(tree / DB_PATH, 'E1Reader', 'Work') for tree in (good2, bad2, trees[2])]
    require(len(checked[2]) == 1 and checked[0] == checked[2] and checked[1] != checked[2], 'second_edit_control_blind')
    final = [reopened_output(tree, label) for tree, label in
             ((good2, 'second-intact'), (bad2, 'second-stale'), (trees[2], 'final-oracle'))]
    require(final[0] == final[2] and final[1] != final[2], 'second_edit_reopened_control_blind')
    out({'control': 'postings_two_edit', 'finalOracleCalls': len(checked[2]),
         'intactMatchesOracle': True, 'oldPostingsMatchesOracle': False,
         'firstReopenedMatchesOracle': True, 'secondReopenedFaultDetected': True,
         'missingPublishedPostings': audit['posting']['missing']})


def main():
    root, node, dist = (Path(arg).resolve() for arg in sys.argv[1:])
    cli = Path(os.environ.get('E1_EXPERIMENT_CLI', str(dist / 'bin/codegraph.js')))
    root.mkdir()
    failures = 0
    for name, test in (('withdrawal', withdrawal), ('synthesis', synthesis), ('two-edit', two_edit),
                       ('deletion-and-module', deletion_and_module)):
        try:
            test(node, cli, root / name)
        except (ValueError, KeyError, OSError, CommandFailed, sqlite3.Error) as error:
            failures += 1
            reason = str(error) if type(error) is ValueError and str(error).isidentifier() else type(error).__name__
            out({'control': name, 'status': 'inconclusive', 'reasonCode': reason})
    return int(bool(failures))


if __name__ == '__main__':
    sys.exit(main())
