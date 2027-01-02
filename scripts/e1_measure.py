#!/usr/bin/env python3
"""Time fresh-process updates, then compare independently reopened results."""

from contextlib import closing
import json
from pathlib import Path
import subprocess
import sys

from e1_cases import add_checkout, apply_edit, require
from e1_postings import audit_reverse_postings, connect, counts, export_occurrences
from e1_common import DB_PATH, HERE, CommandFailed, db_files, file_difference, invoke, last_json, read_only, release_tree, restore_prior


def copy_owned(source, destination):
    subprocess.run(['cp', '--archive', '--reflink=auto', str(source), str(destination)],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def trial_checkout(root, label, repo, edit, base):
    tree = root / label
    add_checkout(repo, tree, edit['base'])
    apply_edit(tree, edit)
    restore_prior(base, tree)
    return tree


def run_stock(args, root, repo, edit, base, expected_files):
    tree = trial_checkout(root, 'stock-checkout', repo, edit, base)
    try:
        elapsed = invoke([args.stock, 'sync'], tree, root / 'stock.log', 'stock_sync')
        after = file_difference(expected_files, db_files(tree / DB_PATH))
        require(after == [tuple(row) for row in edit['differences']], 'stock_indexed_wrong_paths')
        return {'wallMs': elapsed * 1000, 'indexedChanges': len(after), 'status': 'complete'}
    finally:
        release_tree(repo, tree)


def run_candidate(args, root, repo, edit, base, base_store):
    tree = trial_checkout(root, 'candidate-checkout', repo, edit, base)
    postings = root / 'postings.sqlite'
    copy_owned(base_store, postings)
    output = root / 'cold-output.json'
    result = {'status': 'error'}
    try:
        elapsed = invoke([sys.executable, HERE / 'e1_cold.py', '--base-root', base, '--edited-root', tree,
                          '--postings', postings, '--evidence', root / 'cold', '--node', args.node, '--cli', args.cli],
                         tree, output, 'cold_update')
    except CommandFailed as error:
        result = {**last_json(output), 'status': 'error', 'exit': error.status}
    else:
        payload = last_json(output)
        require(payload.get('status') == 'candidate' and payload.get('route') in ('incremental', 'full-rebuild'),
                'invalid_cold_update_terminal_status')
        result = {**payload, 'wallMs': elapsed * 1000}
    return tree, postings, result


def timed_rounds(args, root, repo, edit, base, base_store, stock_base, stock_files, emit, *, stock_only=False):
    trials = []
    for index in range(3):
        trial = root / f'round-{index + 1}'
        trial.mkdir()
        order = ('stock', 'candidate') if (int(edit['number']) + index) % 2 else ('candidate', 'stock')
        if stock_only:
            order = ('stock',)
        point = {'round': index + 1, 'order': list(order)}
        for side in order:
            try:
                if side == 'stock':
                    point['stock'] = run_stock(args, trial, repo, edit, stock_base, stock_files)
                else:
                    candidate_tree, postings, point['candidate'] = run_candidate(args, trial, repo, edit, base, base_store)
                    point['candidateTree'] = candidate_tree
                    point['postings'] = postings
            except (CommandFailed, ValueError, OSError, subprocess.SubprocessError) as error:
                reason = error.stage if isinstance(error, CommandFailed) else type(error).__name__
                point[side] = {'status': 'error', 'reasonCode': reason}
        stage = 'diagnostic_stock_wall' if stock_only else 'matched_timing'
        emit({'stage': stage, 'number': edit['number'], **{key: point[key]
              for key in ('round', 'order', *order)}})
        trials.append(point)
    return trials


def probe_plan(old_db, changed, path):
    changed_paths = set(changed['changedPaths'])
    with closing(read_only(old_db)) as db:
        probes = {}
        for file in changed['changedPaths'][:5]:
            for node in db.execute('''SELECT file_path, name FROM nodes WHERE file_path=?
                AND kind IN ('function', 'method', 'struct', 'interface') ORDER BY start_line, id LIMIT 2''', (file,)):
                probes.setdefault(node, False)
        for file, name in db.execute('''SELECT n.file_path, n.name FROM nodes n WHERE language='go'
            AND n.kind IN ('function', 'method') AND EXISTS
              (SELECT 1 FROM edges WHERE kind='calls' AND target=n.id AND source!=n.id)
            ORDER BY n.file_path, n.start_line, n.id'''):
            if file not in changed_paths:
                probes[(file, name)] = True
            if sum(probes.values()) == 4:
                break
    require(probes, 'no_reopened_go_read_probes')
    path.write_text(json.dumps([{'id': str(i), 'path': file, 'name': name, 'requirePresent': required}
                                for i, ((file, name), required) in enumerate(probes.items())]))


def reopen(args, tree, probes, output):
    invoke([args.node, HERE / 'e1-reopen.cjs', tree, probes], tree, output, 'reopen_reads')


def compare_rounds(args, root, repo, base, oracle, oracle_evidence, trials, changed, number, emit):
    probes = root / 'reopen-probes.json'
    probe_plan(base / DB_PATH, changed, probes)
    oracle_reads = root / 'oracle-reads.json'
    reopen(args, oracle, probes, oracle_reads)
    oracle_stats = json.loads((oracle_evidence / 'refs.ndjson.stats.json').read_bytes())
    for trial in trials:
        if trial['candidate'].get('status') != 'candidate':
            continue
        tree = trial['candidateTree']
        postings_path = trial['postings']
        candidate_reads = postings_path.parent / 'candidate-reads.json'
        candidate_rows = postings_path.parent / 'candidate.ndjson'
        with closing(connect(postings_path)) as postings:
            current = counts(postings)
            export_occurrences(postings, candidate_rows)
        reopen(args, tree, probes, candidate_reads)
        command = [sys.executable, HERE / 'e1-replay-compare.py', '--candidate-db', tree / DB_PATH,
                   '--oracle-db', oracle / DB_PATH, '--candidate-reads', candidate_reads,
                   '--oracle-reads', oracle_reads, '--candidate-occurrences', candidate_rows,
                   '--oracle-occurrences', oracle_evidence / 'refs.ndjson', '--candidate-occurrence-count',
                   str(current['goReferences']), '--oracle-occurrence-count', str(oracle_stats['inventory']),
                   '--scratch', postings_path.parent]
        result = subprocess.run([str(arg) for arg in command], cwd=tree, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, check=False)
        require(result.returncode in (0, 1, 2) and result.stdout, 'missing_cold_replay_parity_result')
        parity = json.loads(result.stdout)
        require(parity.get('status') == {0: 'PASS', 1: 'FAIL', 2: 'INCONCLUSIVE'}[result.returncode],
                'cold_comparator_status_exit_mismatch')
        parity['reversePostings'] = audit_reverse_postings(postings_path)
        required = ('namedWitnesses', 'callerWitnesses', 'searchWitnesses')
        observed = parity.get('reopenedReads', {}).get('oracleWitnesses', {})
        parity['namedReadCoverage'] = all(observed.get(key, 0) > 0 for key in required)
        if parity['status'] == 'PASS' and not parity['namedReadCoverage']:
            parity['status'] = 'INCONCLUSIVE'
        parity['graphComparatorExit'] = result.returncode
        if any(any(counts_.values()) for counts_ in parity['reversePostings'].values()):
            parity['status'] = 'FAIL'
        reported_exit = {'PASS': 0, 'FAIL': 1, 'INCONCLUSIVE': 2}[parity['status']]
        emit({**parity, 'stage': 'cold_parity', 'number': number, 'round': trial['round'], 'exit': reported_exit})
        release_tree(repo, tree)
        candidate_rows.unlink()
