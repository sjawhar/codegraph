#!/usr/bin/env python3
"""Read the frozen Legion census sample and materialize its exact edited trees."""

import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys

CENSUS_COMMIT = 'c7b67f5fb53533da9aa4f7aaa8d7468793c32ed2'
CENSUS_PATH = 'scripts/shared-graph/samples/legion-edits-v1.json'
CENSUS_OLD_PATH = 'scripts/shared-graph/samples/legion-old-edits-v1.json'
CENSUS_SHA256 = 'cd230f82648f17e0f551e6e5e5f0f56f5b5d4180bf0ee89df0f5c75548f67a45'
CENSUS_OLD_SHA256 = 'dc3b33b5e1f2c45ee68410d2794d87cf26777fb839c700ef927f183451277af8'
REPOSITORY = 'github.com/cybermonklabs/legion'
BASE = '629b2dfbb7c3309774e30eceecefb4d4df1e81eb'
OLD_BASE = 'e510ed744f7863d9071ee15a1a0fb583b58e7cac'
SIZES = (1, 10, 30)
COHORTS = ('1', '1-production', '10', '30')


def require(condition, code):
    if not condition:
        raise ValueError(code)


def git(cwd, *args):
    env = dict(os.environ, GIT_NO_LAZY_FETCH='1', GIT_TERMINAL_PROMPT='0',
               GIT_CONFIG_GLOBAL='/dev/null', GIT_CONFIG_NOSYSTEM='1')
    return subprocess.run(['git', *args], cwd=cwd, env=env, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, check=True).stdout


def path_names(raw):
    require(not raw or raw.endswith(b'\0'), 'git_missing_path_terminator')
    return sorted(raw.decode('utf-8').rstrip('\0').split('\0')) if raw else []


def load_sample(path, older=False):
    expected_base, expected_digest = (OLD_BASE, CENSUS_OLD_SHA256) if older else (BASE, CENSUS_SHA256)
    blob = path.read_bytes()
    require(hashlib.sha256(blob).hexdigest() == expected_digest, 'sample_digest_mismatch')
    sample = json.loads(blob)
    require(sample['version'] == 1 and sample['repo'] == REPOSITORY and sample['base'] == expected_base,
            'sample_pin_mismatch')
    require(len(sample['edits']) == 30, 'sample_incomplete')
    require(len({edit['number'] for edit in sample['edits']}) == 30, 'sample_duplicate_pairs')
    require(all(sum(len(e['paths']) == size for e in sample['edits']) == 10 for size in SIZES),
            'sample_wrong_strata')
    return [dict(edit, base=expected_base) for edit in sample['edits']]


def production_go(path):
    return path.endswith('.go') and not path.endswith('_test.go')


def frozen_cohorts(newest, older):
    latest = load_sample(newest)
    previous = load_sample(older, older=True)
    groups = {
        '1': [e for e in latest if len(e['paths']) == 1 and any(path.endswith('_test.go') for path, _ in e['differences'])][:5],
        '10': [e for e in latest + previous if len(e['paths']) == 10 and any(production_go(path) for path, _ in e['differences'])][:5],
        '30': [e for e in latest if len(e['paths']) == 30 and any(production_go(path) for path, _ in e['differences'])][:5],
        '1-production': [],
    }
    already_chosen = set()
    for edit in groups['30']:
        path = next(path for path, kind in edit['differences']
                    if production_go(path) and kind == 'M' and path not in already_chosen)
        already_chosen.add(path)
        groups['1-production'].append(dict(edit, paths=[path], differences=[[path, 'M']],
                                            differenceCount=1, singlePathWitness=True))
    require(all(len(edits) == 5 for edits in groups.values()), 'sample_insufficient_go_edits')
    require({size: [e['number'] for e in edits] for size, edits in groups.items()} == {
        '1': [11734, 11425, 11682, 10984, 11689],
        '10': [11821, 11811, 11680, 9195, 10230],
        '30': [10939, 11127, 10652, 10796, 10054],
        '1-production': [10939, 11127, 10652, 10796, 10054],
    }, 'cohort_changed_after_registration')
    return groups


def case_digest(edit):
    fields = ('base', 'parent', 'merge', 'number', 'paths', 'differences')
    body = json.dumps({field: edit[field] for field in fields}, separators=(',', ':'), sort_keys=True)
    return hashlib.sha256(body.encode()).hexdigest()


def checked_pin(value):
    require(isinstance(value, str) and re.fullmatch(r'[0-9a-f]{40}', value), 'invalid_commit_pin')
    return value


def checked_path(value):
    posix = PurePosixPath(value)
    require(value and not value.startswith('-') and not posix.is_absolute() and str(posix) == value and
            '..' not in posix.parts and '.git' not in posix.parts and not value.startswith('.codegraph'),
            'invalid_sample_path')
    return value


def fetch_repository(scratch, edits):
    repo = scratch / 'legion.git'
    repo.mkdir()
    git(repo, 'init', '--bare', '--quiet')
    pins = [checked_pin(edit[key]) for edit in edits for key in ('base', 'parent', 'merge')]
    git(repo, 'fetch', '--quiet', '--no-tags', '--depth=1', f'https://{REPOSITORY}.git', *dict.fromkeys(pins))
    for pin in pins:
        require(git(repo, 'rev-parse', '--verify', f'{pin}^{{commit}}').decode().strip() == pin,
                'source_commit_missing')
    return repo


def add_checkout(repo, tree, base):
    git(repo, 'worktree', 'add', '--quiet', '--detach', str(tree), checked_pin(base))
    require(git(tree, 'rev-parse', 'HEAD').decode().strip() == base, 'base_commit_mismatch')


def apply_edit(tree, edit):
    base = checked_pin(edit['base'])
    require(git(tree, 'rev-parse', 'HEAD').decode().strip() == base, 'base_commit_mismatch')
    parent, merge = (checked_pin(edit[key]) for key in ('parent', 'merge'))
    parents = [line.split()[1].decode() for line in git(tree, 'cat-file', 'commit', merge).split(b'\n\n', 1)[0].splitlines()
               if line.startswith(b'parent ')]
    require(parents and parents[0] == parent, 'pull_request_parent_mismatch')
    scope = [checked_path(path) for path in edit['pullRequestPaths']]
    require(path_names(git(tree, 'diff', '--no-renames', '--name-only', '-z', parent, merge)) == scope,
            'pull_request_path_mismatch')
    paths = [checked_path(path) for path in edit['paths']]
    require(paths and len(set(paths)) == len(paths), 'empty_or_duplicate_transplant_paths')
    raw = git(tree, '--literal-pathspecs', 'diff', '--no-renames', '--no-abbrev', '--raw', '-z', base, parent, '--', *scope)
    records = raw.rstrip(b'\0').split(b'\0')
    require(bool(raw) and len(records) % 2 == 0, 'no_transplant_git_differences')
    material = sorted(entry.decode() for header, entry in zip(records[::2], records[1::2])
                      if header.split()[2] != header.split()[3])
    if edit.get('singlePathWitness'):
        require(len(paths) == 1 and paths[0] in material, 'witness_not_in_sample')
    else:
        require(material == paths, 'sample_transplant_paths_mismatch')
    # Census transplants the prior revision's file contents into the common base.
    git(tree, '--literal-pathspecs', 'restore', f'--source={parent}', '--staged', '--worktree', '--', *paths)
    require(path_names(git(tree, 'diff', '--cached', '--no-renames', '--name-only', '-z', base)) == paths,
            'worktree_transplant_paths_mismatch')
    require(not git(tree, '--literal-pathspecs', 'diff', '--cached', '--no-renames', '--name-only', '-z',
                    parent, '--', *paths), 'worktree_transplant_blob_mismatch')
    require(not git(tree, 'diff', '--no-renames', '--name-only', '-z'), 'worktree_dirty_after_transplant')
    return git(tree, 'write-tree').decode().strip()


if __name__ == '__main__':
    selected = frozen_cohorts(Path(sys.argv[1]), Path(sys.argv[2]))
    print(json.dumps({size: [e['number'] for e in edits] for size, edits in selected.items()}, sort_keys=True))
