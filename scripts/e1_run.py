#!/usr/bin/env python3
"""Run the E1 arms on managed scratch. Write aggregate JSON Lines only."""

import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile

from e1_cases import COHORTS, add_checkout, apply_edit, case_digest, fetch_repository, frozen_cohorts, require
from e1_common import DB_PATH, HERE, CommandFailed, build, db_files, file_difference, invoke, read_only, release_tree, restore_prior, summary
from e1_measure import compare_rounds, timed_rounds
from e1_postings import create_store
from stock_timing import SyncCase, repeat_sync


GO_PASSES = ('goMethodContains', 'goImplements', 'ifaceEdges', 'goFuncFieldEdges',
             'ginEdges', 'goGrpcEdges', 'goframeEdges')
CONTROL_KIND = 'go-name-any'


def oracle_compare(base, target, base_evidence, target_evidence, changes, selection, omission=False, control=False):
    script = [sys.executable, HERE / 'e1-oracle.py', '--base-db', base / DB_PATH,
              '--oracle-db', target / DB_PATH, '--base-deps', base_evidence / 'refs.ndjson',
              '--oracle-deps', target_evidence / 'refs.ndjson', '--changes', changes,
              '--selection-out', selection, '--base-root', base, '--oracle-root', target]
    for option, directory in (('--base-stats', base_evidence), ('--oracle-stats', target_evidence)):
        stats = directory / 'refs.ndjson.stats.json'
        if stats.is_file():
            script += [option, stats]
    if omission:
        script += ['--omit-key-kind', CONTROL_KIND]
    if control:
        script += ['--require-control']
    if not omission:
        script += ['--postings-db', selection.with_suffix('.sqlite')]
    report = selection.with_suffix('.result.json')
    invoke(script, target, report, 'oracle_compare')
    return json.loads(report.read_bytes())


def select_rows(source, selection, output):
    ids = json.loads(selection.read_bytes())['refIds']
    requested = set(ids)
    require(len(ids) == len(requested), 'duplicate_replay_selection_ids')
    selected = {}
    with source.open('rb') as stream:
        offset = 0
        for line in stream:
            identifier = json.loads(line)['id']
            if identifier in requested:
                require(identifier not in selected, 'duplicate_oracle_replay_reference')
                selected[identifier] = (offset, len(line))
            offset += len(line)
        require(len(selected) == len(requested), 'oracle_replay_selected_unknown_reference')
        with output.open('xb') as rows:
            for identifier in sorted(selected):
                offset, length = selected[identifier]
                stream.seek(offset)
                rows.write(stream.read(length))
    return len(selected)


def replay(node, dist, target, evidence, selection):
    replay_db = evidence / 'replay.sqlite'
    with closing(read_only(target / DB_PATH)) as source, closing(sqlite3.connect(replay_db)) as copy:
        source.backup(copy)
    selected_rows = evidence / 'selected.ndjson'
    count = select_rows(evidence / 'refs.ndjson', selection, selected_rows)
    report = evidence / 'replay.result.json'
    invoke([node, dist / 'resolution/e1-timing.js', target, replay_db, selected_rows], target, report, 'replay')
    data = json.loads(report.read_bytes())
    replay_db.unlink()
    selected_rows.unlink()
    return {'selectedRows': count, **data}


def timed_stock(cli, repo, stock_base, stock_files, edit, root, emit):
    prepared = []
    difference = [tuple(record) for record in edit['differences']]

    def prepare(round_directory):
        tree = Path(round_directory) / 'checkout'
        add_checkout(repo, tree, edit['base'])
        prepared.append(tree)
        apply_edit(tree, edit)
        restore_prior(stock_base, tree)
        return tree

    def verify(tree):
        actual = file_difference(stock_files, db_files(tree / DB_PATH))
        require(actual == difference, 'stock_indexed_wrong_paths')
        return {'indexedChanges': len(actual)}

    observed = []

    def record(row):
        tree = prepared[-1]
        observed.append(row)
        emit({'stage': 'stock_sync', 'number': edit['number'], **row})
        release_tree(repo, tree)
        prepared.pop()

    env = dict(os.environ, CODEGRAPH_TELEMETRY='0', CODEGRAPH_NO_DAEMON='1', CODEGRAPH_DIR='.codegraph',
               CODEGRAPH_SHARED_CONFIG=str(HERE / 'e1-nonexistent-shared-config.json'))
    try:
        repeat_sync(cli, [SyncCase(edit['number'], len(difference), prepare, verify)], root, record,
                    rounds=1, preload=HERE / 'stock_boundaries.cjs', env=env)
    finally:
        for tree in prepared:
            release_tree(repo, tree)
    require(len(observed) == 1, 'stock_expected_one_diagnostic_round')
    return observed


def e1_pair(args, repo, base, base_files, base_evidence, base_store, stock_base, stock_files, edit, emit):
    root = Path(tempfile.mkdtemp(prefix='pair-', dir=args.scratch))
    tree = root / 'tree'
    add_checkout(repo, tree, edit['base'])
    trials = []
    try:
        tree_id = apply_edit(tree, edit)
        emit({'stage': 'pair_start', 'number': edit['number'], 'paths': len(edit['paths']),
              'base': edit['base'], 'parent': edit['parent'], 'tree': tree_id, 'caseSha256': case_digest(edit)})
        paths_file, changes_file = root / 'paths.json', root / 'changes.json'
        paths_file.write_text(json.dumps(edit['paths']))
        changed = summary(args.node, base, tree, paths_file, changes_file)
        emit({'stage': 'summary', 'number': edit['number'], **changed['counts']})
        diagnostic_only = bool(args.diagnostic_pairs)
        trials = timed_rounds(args, root, repo, edit, base, base_store, stock_base, stock_files, emit,
                              stock_only=diagnostic_only)
        evidence = root / 'oracle'
        target_files, duration = build(args.cli, tree, evidence, capture=True)
        require(file_difference(base_files, target_files) == [tuple(row) for row in edit['differences']],
                'oracle_indexed_wrong_paths')
        emit({'stage': 'oracle_capture', 'number': edit['number'],
              **json.loads((evidence / 'refs.ndjson.stats.json').read_bytes())})
        if not diagnostic_only:
            compare_rounds(args, root, repo, base, tree, evidence, trials, changed, edit['number'], emit)
            omitted = oracle_compare(base, tree, base_evidence, evidence, changes_file, root / 'omitted.json', omission=True)
            emit({'stage': 'omission', 'number': edit['number'], **omitted})
        selection = root / 'selection.json'
        exact = oracle_compare(base, tree, base_evidence, evidence, changes_file, selection)
        emit({'stage': 'soundness', 'number': edit['number'], **exact})
        result = replay(args.node, args.dist, tree, evidence, selection)
        emit({'stage': 'replay', 'number': edit['number'], **result})
        synthesis_report = root / 'synthesis-result.json'
        invoke([args.node, HERE / 'e1-synthesis-project.mjs', base_evidence / 'synthesis.json',
                evidence / 'synthesis.json'], tree, synthesis_report, 'synthesis_projection')
        synthesis = json.loads(synthesis_report.read_bytes())
        require(set(synthesis['passes']) == set(GO_PASSES), 'missing_go_synthesis_pass')
        emit({'stage': 'synthesis_projection', 'number': edit['number'], **synthesis})
        timed_stock(args.stock, repo, stock_base, stock_files, edit, root / 'stock', emit)
        emit({'stage': 'pair_complete', 'number': edit['number']})
    finally:
        for trial in trials:
            candidate = trial.get('candidateTree')
            if candidate and candidate.exists():
                release_tree(repo, candidate)
        release_tree(repo, tree)
        shutil.rmtree(root)


def run_group(args, emit):
    edits = frozen_cohorts(args.sample, args.older_sample)[args.size]
    emit({'stage': 'selected', 'size': args.size, 'pairNumbers': [e['number'] for e in edits],
          'bases': sorted({e['base'] for e in edits}), 'cachePolicy': 'paired-restores-no-cache-flush'})
    if args.diagnostic_pairs:
        requested = set(args.diagnostic_pairs)
        require(args.size in ('1', '30') and requested <= {edit['number'] for edit in edits},
                'diagnostic_pairs_not_in_frozen_cohort')
        emit({'stage': 'diagnostic_repair', 'reason': 'oracle_manifest_reference_id_order',
              'pairNumbers': args.diagnostic_pairs})
        edits = [edit for edit in edits if edit['number'] in requested]
    repo = fetch_repository(args.scratch, edits)
    bases = {}
    failed = 0
    for edit in edits:
        pin = edit['base']
        if pin not in bases:
            home = args.scratch / ('base-' + pin[:8])
            home.mkdir()
            base, stock_base = home / 'instrumented', home / 'stock'
            add_checkout(repo, base, pin)
            add_checkout(repo, stock_base, pin)
            base_evidence = home / 'base-evidence'
            base_files, duration = build(args.cli, base, base_evidence, capture=True)
            emit({'stage': 'instrumented_base', 'base': pin, 'files': len(base_files), 'seconds': duration})
            emit({'stage': 'base_capture', 'base': pin,
                  **json.loads((base_evidence / 'refs.ndjson.stats.json').read_bytes())})
            base_store = None
            if not args.diagnostic_pairs:
                base_store = home / 'postings.sqlite'
                emit({'stage': 'base_postings', 'base': pin, **create_store(base_store, base_evidence / 'refs.ndjson')})
            stock_files, duration = build(args.stock, stock_base, home / 'stock-base-evidence')
            emit({'stage': 'stock_base', 'base': pin, 'files': len(stock_files), 'seconds': duration})
            bases[pin] = (base, base_files, base_evidence, base_store, stock_base, stock_files)
        try:
            e1_pair(args, repo, *bases[pin], edit, emit)
        except CommandFailed as error:
            emit({'stage': 'pair_failed', 'number': edit['number'], 'command': error.stage, 'exit': error.status})
            failed += 1
        except (ValueError, KeyError, OSError, subprocess.SubprocessError, sqlite3.Error) as error:
            reason = str(error) if type(error) is ValueError and str(error).isidentifier() else type(error).__name__
            emit({'stage': 'pair_failed', 'number': edit['number'], 'reason': reason})
            failed += 1
    usage = shutil.disk_usage(args.scratch)
    emit({'stage': 'group_complete', 'size': args.size, 'completed': len(edits) - failed,
          'failed': failed, 'scratchUsedBytes': usage.used})
    return int(bool(failed))


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    for flag in ('scratch', 'out', 'sample', 'older-sample', 'node', 'cli', 'dist', 'stock'):
        cli.add_argument('--' + flag, required=True, type=Path)
    cli.add_argument('--size', required=True, choices=COHORTS)
    cli.add_argument('--diagnostic-pairs', type=lambda value: [int(pair) for pair in value.split(',')], default=[])
    args = cli.parse_args()
    for name, value in vars(args).items():
        if isinstance(value, Path):
            setattr(args, name, value.resolve())
    with args.out.open('x', buffering=1) as stream:
        def emit(row):
            line = json.dumps(row, sort_keys=True, allow_nan=False)
            stream.write(line + '\n')
            print(line, flush=True)
        try:
            return run_group(args, emit)
        except CommandFailed as error:
            emit({'stage': 'failed', 'command': error.stage, 'exit': error.status})
        except (ValueError, KeyError, OSError, subprocess.SubprocessError, sqlite3.Error) as error:
            reason = str(error) if type(error) is ValueError and str(error).isidentifier() else type(error).__name__
            emit({'stage': 'failed', 'reason': reason})
        return 1


if __name__ == '__main__':
    sys.exit(main())
