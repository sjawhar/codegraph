#!/usr/bin/env python3
"""Update an owned copy of the base index and its reverse postings, without oracle access."""

import argparse
from contextlib import closing
import json
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys

from e1_cases import git, path_names, require
from e1_postings import connect, create_store, prepare_selection, publish_selection
from e1_common import DB_PATH, HERE, CommandFailed, build, invoke, last_json, summary


def actual_paths(args):
    if args.fixture_paths:
        return json.loads(args.fixture_paths.read_bytes())
    paths = path_names(git(args.edited_root, 'diff', '--no-renames', '--name-only', '-z', 'HEAD'))
    untracked = path_names(git(args.edited_root, 'ls-files', '--others', '--exclude-standard', '-z'))
    require(all(path.startswith('.codegraph/') for path in untracked), 'untracked_input_outside_census')
    require(paths, 'empty_cold_update_input')
    return paths


def run(args):
    require(not args.edited_root.samefile(args.base_root), 'prior_and_edited_trees_alias')
    require((args.edited_root / DB_PATH).is_file() and args.postings.is_file(), 'missing_prior_state')
    args.evidence.mkdir()
    paths = actual_paths(args)
    path_manifest = args.evidence / 'paths.json'
    path_manifest.write_text(json.dumps(paths))
    changes_path = args.evidence / 'changes.json'
    changes = summary(args.node, args.base_root, args.edited_root, path_manifest, changes_path)
    selected_rows = args.evidence / 'selected.ndjson'
    new_rows = args.evidence / 'replayed.ndjson'
    stdout = args.evidence / 'candidate.stdout'
    flags = {
        'CODEGRAPH_E1_DEPENDENCIES': str(new_rows),
    }
    if args.omit_withdrawal:
        flags['CODEGRAPH_E1_COLD_KEEP_OLD_OUTPUT'] = '1'
    if args.omit_ownership:
        flags['CODEGRAPH_E1_COLD_OMIT_OWNERSHIP_CHANNELS'] = '1'
    with closing(connect(args.postings)) as postings:
        selection = prepare_selection(postings, changes, selected_rows, args.omit_key_kind)
        try:
            invoke([args.node, HERE / 'e1-cold-replay.cjs', args.edited_root, changes_path, selected_rows],
                   args.edited_root, stdout, 'cold_replay', **flags)
        except CommandFailed:
            # Preserve the command's aggregate unsupported disposition when it reports one with a nonzero exit.
            state = last_json(stdout) if stdout.is_file() else {}
            if state.get('status') != 'unsupported':
                raise
            require(isinstance(state.get('phase'), str), 'cold_replay_unsupported_without_phase')
        else:
            state = last_json(stdout)
        if state.get('status') == 'candidate':
            publication = publish_selection(postings, new_rows, retain_old_keys=args.retain_old_postings)
            return {**state, **selection, **publication, 'route': 'incremental',
                    'summaryCounts': changes['counts']}
        require(state.get('status') == 'unsupported', 'cold_replay_unknown_status')
    reason = state.get('reasonCode') or state.get('reason') or 'cold_replay_unsupported'
    require(isinstance(reason, str) and reason.replace('-', '_').isidentifier(), 'unredacted_unsupported_reason')
    if args.no_fallback:
        return {'status': 'unsupported', 'reasonCode': reason, 'route': 'unsupported', **selection}
    owned_index = args.edited_root / DB_PATH.parent
    require(owned_index.resolve() == owned_index and not (args.edited_root / DB_PATH).samefile(args.base_root / DB_PATH),
            'refuse_alias_fallback')
    shutil.rmtree(owned_index)
    fallback = args.evidence / 'fallback'
    build(args.cli, args.edited_root, fallback, capture=True)
    args.postings.unlink()
    publication = create_store(args.postings, fallback / 'refs.ndjson')
    return {'status': 'candidate', 'route': 'full-rebuild', 'reasonCode': reason, **selection, **publication,
            'summaryCounts': changes['counts']}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('base-root', 'edited-root', 'postings', 'evidence', 'node', 'cli'):
        parser.add_argument('--' + name, type=Path, required=True)
    parser.add_argument('--fixture-paths', type=Path)
    parser.add_argument('--omit-key-kind')
    parser.add_argument('--omit-withdrawal', action='store_true')
    parser.add_argument('--omit-ownership', action='store_true')
    parser.add_argument('--no-fallback', action='store_true')
    parser.add_argument('--retain-old-postings', action='store_true')
    args = parser.parse_args()
    for name, value in vars(args).items():
        if isinstance(value, Path):
            setattr(args, name, value.resolve())
    if any((args.omit_key_kind, args.omit_withdrawal, args.omit_ownership, args.retain_old_postings)) and not args.fixture_paths:
        parser.error('fault injection requires a synthetic fixture path manifest')
    try:
        result = run(args)
    except (CommandFailed, ValueError, KeyError, OSError, sqlite3.Error, subprocess.SubprocessError) as error:
        reason = (error.stage if isinstance(error, CommandFailed) else
                  str(error) if type(error) is ValueError and str(error).isidentifier() else type(error).__name__)
        result = {'status': 'error', 'reasonCode': reason}
    print(json.dumps(result, sort_keys=True, allow_nan=False), flush=True)
    return int(result['status'] == 'error')


if __name__ == '__main__':
    sys.exit(main())
