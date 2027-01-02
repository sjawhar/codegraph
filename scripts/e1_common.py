"""Command, snapshot and extractor helpers shared by the E1 drivers."""

from contextlib import closing
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import time

from e1_cases import git, require


HERE = Path(__file__).resolve().parent
DB_PATH = Path('.codegraph/codegraph.db')


class CommandFailed(Exception):
    def __init__(self, stage, status):
        super().__init__(stage)
        self.stage = stage
        self.status = status


def invoke(command, directory, logfile, stage, **extra_env):
    env = dict(os.environ, GIT_NO_LAZY_FETCH='1', CODEGRAPH_TELEMETRY='0',
               CODEGRAPH_NO_DAEMON='1', CODEGRAPH_DIR='.codegraph',
               CODEGRAPH_SHARED_CONFIG=str(HERE / 'e1-nonexistent-shared-config.json'),
               NO_COLOR='1', CLICOLOR='0', FORCE_COLOR='0')
    for flag in ('CODEGRAPH_E1_DEPENDENCIES', 'CODEGRAPH_E1_SYNTHESIS_CAPTURE', 'CODEGRAPH_SYNTH_TIMINGS'):
        env.pop(flag, None)
    env.update(extra_env)
    with logfile.open('wb') as log:
        started = time.monotonic()
        result = subprocess.run([str(arg) for arg in command], cwd=directory, env=env,
                                stdout=log, stderr=subprocess.STDOUT, check=False)
        elapsed = time.monotonic() - started
    if result.returncode:
        raise CommandFailed(stage, result.returncode)
    return elapsed


def last_json(path):
    with path.open('rb') as log:
        payload = None
        for line in log:
            if line.startswith(b'{'):
                payload = json.loads(line)
    require(isinstance(payload, dict), 'empty_command_json_output')
    return payload


def read_only(path):
    return sqlite3.connect(f'{path.as_uri()}?mode=ro', uri=True)


def restore_prior(base, tree):
    index = DB_PATH.parent
    # A read open can leave an empty WAL and shared-memory file. Back up the pages, not any sidecars.
    shutil.copytree(base / index, tree / index, ignore=shutil.ignore_patterns(
        'codegraph.db', 'codegraph.db-wal', 'codegraph.db-shm', 'codegraph.db-journal'))
    with closing(read_only(base / DB_PATH)) as source, closing(sqlite3.connect(tree / DB_PATH)) as destination:
        source.backup(destination)
    require(not any((tree / (str(DB_PATH) + extension)).exists()
                    for extension in ('-wal', '-shm', '-journal')), 'restored_prior_has_sidecars')


def db_files(path):
    with closing(read_only(path)) as db:
        rows = dict(db.execute('SELECT path, content_hash FROM files'))
    require(rows and all(rows.values()), 'missing_indexed_files')
    return rows


def file_difference(before, after):
    return sorted((path, 'A' if path not in before else 'D' if path not in after else 'M')
                  for path in before.keys() | after.keys() if before.get(path) != after.get(path))


def build(cli, tree, evidence, capture=False):
    evidence.mkdir()
    flags = {}
    if capture:
        flags = {'CODEGRAPH_E1_DEPENDENCIES': str(evidence / 'refs.ndjson'),
                 'CODEGRAPH_E1_SYNTHESIS_CAPTURE': str(evidence / 'synthesis.json')}
    elapsed = invoke([cli, 'init', '--yes'], tree, evidence / 'init.log', 'fresh_index', **flags)
    files = db_files(tree / DB_PATH)
    if capture:
        for path in ('refs.ndjson', 'synthesis.json'):
            required = evidence / path
            require(required.is_file() and required.stat().st_size > 0, 'fresh_index_missing_capture')
        stats = json.loads((evidence / 'refs.ndjson.stats.json').read_bytes())
        require(stats['complete'] and stats['inventory'] > 0 and stats['inventory'] == stats['rows'],
                'reference_inventory_mismatch')
    return files, elapsed


def summary(node, base, target, paths_file, changes_file):
    invoke([node, HERE / 'e1-go-summary.cjs', '--base-root', base, '--target-root', target,
            '--changed-paths', paths_file, '--output', changes_file], target, changes_file.with_suffix('.log'), 'summary')
    data = json.loads(changes_file.read_bytes())
    require(data['complete'] and data['changedPaths'], 'go_summary_incomplete')
    return data


def release_tree(repo, tree):
    git(repo, 'worktree', 'remove', '--force', str(tree))
