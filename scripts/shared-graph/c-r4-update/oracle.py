#!/usr/bin/env python3
"""c-r4-update expected-scope oracle (INFRA-6812, plan task t3s; definition in s-f-position.md, agreed with R9).

Computed independently of the update run and of R9's and t3s's code, from three inputs only: the Git difference
list, the parent base (its files, nodes, raw references and dependency postings) and a fresh full base of the
target. The expected scope is the union of
  1. each changed path (A or M) that the target indexes and that holds a reference of its own;
  2. each retained file (indexed in both, not in the difference list) whose reference reads, through a parent
     posting, a key whose answer changes: at each touched key, the ordered candidate facts in the parent differ
     from those in the fresh target (node ID, kind, name, qualified name, file and the answer fields);
  3. each retained reader of a key of an always-re-run kind (source, ambient, source-order, input-operation and the
     configuration kinds) that the differences touch, with no answer comparison (source order counts as changed
     only when retained files change their relative order);
minus every removed path. Each path carries the rules that put it there.

  oracle.py --parent P.db --target T.db --repo <git dir> --from <commit> --to <commit> --out <dir> [--plant-drop <path>]

--plant-drop removes one path from the result: the planted defect of the oracle's control (the comparison must
then fail). Writes diff.tsv (the Git difference list), expected.json and reasons.json; prints counts only.
"""
import argparse
import json
from pathlib import Path
import re
import sqlite3
import subprocess
import sys

# Node facts a lookup's answer reads (scoring and visibility); positions enter through the node ID.
ANSWER_FIELDS = ('kind', 'name', 'qualified_name', 'file_path', 'language', 'visibility', 'is_exported', 'is_static',
                 'is_abstract', 'is_async', 'signature', 'return_type', 'type_parameters', 'decorators')
NAME_KINDS = {'name': 'name', 'qualified': 'qualified_name', 'lower-name': 'lower', 'folded-name': 'folded'}
CONFIG_INPUTS = {
    'alias-config': re.compile(r'(^|/)(tsconfig[^/]*\.json|jsconfig[^/]*\.json)$'),
    'declared-package': re.compile(r'(^|/)package\.json$'),
    'workspace-set': re.compile(r'(^|/)(package\.json|pnpm-workspace\.ya?ml|lerna\.json|go\.work|Cargo\.toml|pubspec\.yaml)$'),
    'go-module-layout': re.compile(r'(^|/)(go\.mod|go\.work)$'),
    'python-root-set': re.compile(r'(^|/)(pyproject\.toml|setup\.py|setup\.cfg|__init__\.py)$'),
    'manual-mocks': re.compile(r'(^|/)__mocks__/'),
    'framework-set': re.compile(r'(^|/)(package\.json|composer\.json|Gemfile|requirements[^/]*\.txt|pyproject\.toml|go\.mod|pubspec\.yaml|Cargo\.toml|[^/]*\.csproj)$'),
}
DECLARATION_FILE = re.compile(r'\.d\.[cm]?ts$')


def fold(name):
    return re.sub(r'[^0-9a-z]', '', name.lower())


def git_diff(repo, a, b):
    out = subprocess.run(['git', '-C', repo, 'diff', '--name-status', '--no-renames', '-z', a, b],
                         check=True, capture_output=True).stdout.decode('utf8', 'surrogateescape')
    parts = out.split('\0')
    rows = []
    for index in range(0, len(parts) - 1, 2):
        rows.append((parts[index], parts[index + 1]))
    return rows


def git_tree(repo, commit):
    out = subprocess.run(['git', '-C', repo, 'ls-tree', '-r', '--name-only', '-z', commit],
                         check=True, capture_output=True).stdout.decode('utf8', 'surrogateescape')
    return {p for p in out.split('\0') if p}


class Graph:
    def __init__(self, path):
        self.db = sqlite3.connect(f'file:{path}?mode=ro', uri=True)
        self.columns = [r[1] for r in self.db.execute('PRAGMA table_info(nodes)')]
        self.fields = ['id'] + [f for f in ANSWER_FIELDS if f in self.columns]
        self.order = [r[0] for r in self.db.execute('SELECT path FROM files ORDER BY rowid')]
        self.files = set(self.order)
        self.has_refs = {r[0] for r in self.db.execute('SELECT DISTINCT file_path FROM raw_unresolved_refs')}
        self.ref_path = None

    def facts(self, where, args):
        sql = f'SELECT {", ".join(self.fields)} FROM nodes WHERE {where} ORDER BY id'
        return [tuple(r) for r in self.db.execute(sql, args)]

    def readers(self, kind, key):
        """The files whose raw references read (kind, key): producers are raw_unresolved_refs ids."""
        if self.ref_path is None:
            interned = {}
            self.ref_path = {}
            for ref, path in self.db.execute('SELECT id, file_path FROM raw_unresolved_refs'):
                self.ref_path[ref] = interned.setdefault(path, path)
        return {self.ref_path[p] for (p,) in self.db.execute(
            'SELECT producer FROM resolution_dependency_posting WHERE kind = ? AND key = ?', (kind, key)) if p in self.ref_path}

    def nodes_in(self, paths):
        rows = {}
        for path in paths:
            for row in self.facts('file_path = ?', (path,)):
                rows[row[0]] = row
        return rows


def compute(parent_path, target_path, diff, plant_drop=None, trees=None):
    P, T = Graph(parent_path), Graph(target_path)
    removed = {path for status, path in diff if status == 'D'}
    changed = {path for status, path in diff if status != 'D'}
    touched_paths = removed | changed
    retained = (P.files & T.files) - touched_paths
    reasons = {}

    def add(path, reason):
        reasons.setdefault(path, set()).add(reason)

    for path in changed:
        if path in T.files and path in T.has_refs:
            add(path, 'changed-with-references')

    before, after = P.nodes_in(touched_paths), T.nodes_in(touched_paths)
    changed_ids = {i for i in before.keys() | after.keys() if before.get(i) != after.get(i)}
    touched_nodes = list(before.values()) + list(after.values())
    index = {f: i for i, f in enumerate(P.fields)}
    names = {row[index['name']] for row in touched_nodes}
    keys = {
        'name': names,
        'qualified': {row[index['qualified_name']] for row in touched_nodes if 'qualified_name' in index},
        'lower-name': {n.lower() for n in names},
        'folded-name': {fold(n) for n in names},
    }
    changed_kinds = {(before.get(i) or after.get(i))[index['kind']] for i in changed_ids}
    changed_languages = {(before.get(i) or after.get(i))[index['language']] for i in changed_ids if 'language' in index}
    changed_files_of_nodes = {(before.get(i) or after.get(i))[index['file_path']] for i in changed_ids}
    graph_files = touched_paths | changed_files_of_nodes
    # Source order changes only when retained files change their relative order (movedSourcePaths' notion).
    source_order_changed = [p for p in P.order if p in retained] != [p for p in T.order if p in retained]
    class_changed = any((before.get(i) or after.get(i))[index['kind']] == 'class' for i in changed_ids)
    inputs_changed = {kind: any(pattern.search(path) for path in touched_paths) for kind, pattern in CONFIG_INPUTS.items()}
    declaration_files_changed = any(DECLARATION_FILE.search(path) for path in touched_paths)

    def candidate_maps(graph):
        # One pass over the nodes: the ordered candidate facts of every touched name-family key.
        maps = {kind: {} for kind in NAME_KINDS}
        q = index.get('qualified_name')
        for row in graph.db.execute(f'SELECT {", ".join(graph.fields)} FROM nodes ORDER BY id'):
            name = row[index['name']]
            for kind, key in (('name', name), ('qualified', row[q] if q is not None else None),
                              ('lower-name', name.lower()), ('folded-name', fold(name))):
                if key in keys[kind]:
                    maps[kind].setdefault(key, []).append(tuple(row))
        return maps

    maps_before, maps_after = candidate_maps(P), candidate_maps(T)

    def name_answer(kind, key):
        return maps_before[kind].get(key) != maps_after[kind].get(key)

    # Paths and directories present on disk at each commit (the Git trees): fileExists and the Python layout
    # lookups read the checkout, not the index.
    paths_a, paths_b = trees if trees else (P.files, T.files)
    dirs = lambda paths: {p[:i] for p in paths for i in range(len(p)) if p[i] == '/'}
    dirs_a, dirs_b = dirs(paths_a), dirs(paths_b)
    changed_dirs = dirs_a ^ dirs_b
    dir_suffixes = {d[i + 1:] for d in changed_dirs for i in range(-1, len(d)) if i == -1 or d[i] == '/'}
    arrived_or_left = (paths_a ^ paths_b)
    heads = set()
    for p in arrived_or_left:
        for segment in p.split('/'):
            heads.add(segment)
            if segment.endswith('.py'):
                heads.add(segment[:-3])
    indexed_touched = bool(touched_paths & (P.files | T.files))
    changed_pairs = {((before.get(i) or after.get(i))[index['language']], (before.get(i) or after.get(i))[index['kind']])
                     for i in changed_ids} if 'language' in index else set()
    touched_ids = before.keys() | after.keys()

    def pair(key):
        try:
            value = json.loads(key)
        except (ValueError, TypeError):
            return None, None
        return (value[0], value[1]) if isinstance(value, list) and len(value) == 2 else (None, None)

    def classify(kind, key):
        """(touched, reason): touched is a key the differences reach before any answer comparison (used only to keep
        the control's named file far from them); reason is set when the key's readers enter the expected scope."""
        if kind in NAME_KINDS:
            touched = key in keys[kind]
            return touched, f'{kind}-answer' if touched and name_answer(kind, key) else None
        if kind in ('node', 'hierarchy'):
            return key in touched_ids, f'{kind}-answer' if key in changed_ids else None
        if kind == 'graph-file':
            touched = key in graph_files
            return touched, 'graph-file-answer' if touched and P.facts('file_path = ?', (key,)) != T.facts('file_path = ?', (key,)) else None
        if kind in ('export-name', 'file-name'):
            path, name = pair(key)
            touched = path in graph_files
            return touched, f'{kind}-answer' if touched and (P.facts('file_path = ? AND name = ?', (path, name)) !=
                                                            T.facts('file_path = ? AND name = ?', (path, name))) else None
        if kind == 'path-exists':
            touched = key in touched_paths or key in changed_dirs
            exists = lambda paths, ds: key in paths or key.rstrip('/') in ds
            return touched, 'path-exists-answer' if touched and exists(paths_a, dirs_a) != exists(paths_b, dirs_b) else None
        if kind == 'python-module-file':
            touched = key in touched_paths
            return touched, 'python-module-file-answer' if (key in paths_a) != (key in paths_b) else None
        if kind == 'python-module-dir':
            touched = key in changed_dirs
            return touched, 'python-module-dir-answer' if touched else None
        if kind == 'python-folder-suffix':
            touched = key in dir_suffixes
            return touched, 'python-folder-suffix-rerun' if touched else None
        if kind == 'python-root-head':
            touched = key in heads
            return touched, 'python-root-head-rerun' if touched else None
        if kind == 'source':
            touched = key in touched_paths
            return touched, 'source-rerun' if touched else None
        if kind == 'ambient':
            return declaration_files_changed, 'ambient-rerun' if declaration_files_changed else None
        if kind == 'source-order':
            return source_order_changed, 'source-order-rerun' if source_order_changed else None
        if kind == 'class-expressions':
            return class_changed, 'class-expressions-rerun' if class_changed else None
        if kind == 'input-operation':
            touched = any(path in key for path in touched_paths)
            return touched, 'input-operation-rerun' if touched else None
        if kind == 'deferred-member-file':
            touched = key in touched_paths or (key == '' and bool(changed))
            return touched, 'deferred-member-file-rerun' if touched else None
        if kind in CONFIG_INPUTS:
            return inputs_changed[kind], f'{kind}-rerun' if inputs_changed[kind] else None
        if kind == 'scope':
            # A read the capture could not classify depends on the whole project.
            return indexed_touched, 'scope-rerun' if indexed_touched else None
        if kind == 'node-kind':
            return key in changed_kinds, 'node-kind-touched' if key in changed_kinds else None
        if kind == 'language-kind':
            touched = pair(key) in changed_pairs
            return touched, 'language-kind-touched' if touched else None
        if kind in ('extends', 'supertype'):
            touched = key in touched_ids or key in names
            return touched, f'{kind}-touched' if touched else None
        if kind in ('supertype-name', 'hierarchy-visibility'):
            touched = key in names
            return touched, f'{kind}-touched' if touched else None
        unknown_kinds[kind] = unknown_kinds.get(kind, 0) + 1
        touched = key in touched_paths or key in names or any(path in key for path in touched_paths)
        return touched, f'{kind}-touched-unknown-kind' if touched else None

    unknown_kinds = {}
    selected = {}
    near = set()
    posting_kinds = [r[0] for r in P.db.execute('SELECT DISTINCT kind FROM resolution_dependency_posting')]
    for kind in posting_kinds:
        for (key,) in P.db.execute('SELECT DISTINCT key FROM resolution_dependency_posting WHERE kind = ?', (kind,)):
            touched, reason = classify(kind, key)
            if not touched and not reason:
                continue
            readers = P.readers(kind, key)
            if touched:
                near |= readers
            if reason:
                selected.setdefault(reason, []).append((kind, key))
                for path in readers:
                    if path in retained:
                        add(path, reason)

    touched_dirs = {path.rsplit('/', 1)[0] if '/' in path else '' for path in touched_paths}
    far = sorted(p for p in (retained & T.has_refs) - near - set(reasons)
                 if (p.rsplit('/', 1)[0] if '/' in p else '') not in touched_dirs)

    for path in list(reasons):
        if path in removed or path not in T.files:
            del reasons[path]
    if plant_drop is not None:
        reasons.pop(plant_drop, None)
    return {
        'expected': sorted(reasons),
        'reasons': {path: sorted(r) for path, r in sorted(reasons.items())},
        'removed': sorted(removed),
        'changed': sorted(changed),
        'retained_with_references': len(retained & T.has_refs),
        'target_in_scope_files': len(T.files),
        'unknown_kinds': unknown_kinds,
        'touched_keys': {reason: len(pairs) for reason, pairs in selected.items()},
        'far_candidates': far,
    }

def far_facts(parent_db, target_db, result):
    """For each far candidate: the parent's first raw reference id, and the counts the named-file rule checks."""
    parent = sqlite3.connect(f'file:{parent_db}?mode=ro', uri=True)
    target = sqlite3.connect(f'file:{target_db}?mode=ro', uri=True)
    first = dict(parent.execute('SELECT file_path, min(id) FROM raw_unresolved_refs GROUP BY file_path'))
    order = sorted(set(first.values()))
    position = {v: i for i, v in enumerate(order)}
    facts = {}
    for path in result['far_candidates']:
        facts[path] = {'parentFirstRefId': first.get(path), 'parentFilesBefore': position.get(first.get(path)),
                       'targetRefs': target.execute('SELECT count(*) FROM raw_unresolved_refs WHERE file_path = ?', (path,)).fetchone()[0],
                       'parentHeld': parent.execute('SELECT count(*) FROM files WHERE path = ?', (path,)).fetchone()[0],
                       'targetHeld': target.execute('SELECT count(*) FROM files WHERE path = ?', (path,)).fetchone()[0]}
    return {'parentFilesWithRefs': len(first), 'candidates': facts}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--parent', required=True)
    parser.add_argument('--target', required=True)
    parser.add_argument('--repo', required=True)
    parser.add_argument('--from', dest='a', required=True)
    parser.add_argument('--to', dest='b', required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--plant-drop')
    args = parser.parse_args()
    diff = git_diff(args.repo, args.a, args.b)
    result = compute(args.parent, args.target, diff, args.plant_drop, (git_tree(args.repo, args.a), git_tree(args.repo, args.b)))
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / 'diff.tsv').write_text(''.join(f'{s}\t{p}\n' for s, p in diff))
    (args.out / 'expected.json').write_text(json.dumps(result['expected'], indent=0) + '\n')
    (args.out / 'reasons.json').write_text(json.dumps(result, indent=1) + '\n')
    (args.out / 'far.json').write_text(json.dumps(far_facts(args.parent, args.target, result), indent=1) + '\n')
    print(json.dumps({'diff': len(diff), 'removed': len(result['removed']), 'changed': len(result['changed']),
                      'expected': len(result['expected']), 'retained_with_references': result['retained_with_references'],
                      'target_in_scope_files': result['target_in_scope_files'], 'unknown_kinds': result['unknown_kinds'],
                      'touched_keys': result['touched_keys']}))


if __name__ == '__main__':
    sys.exit(main())
