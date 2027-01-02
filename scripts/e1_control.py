#!/usr/bin/env python3
"""Run E1 qualification controls and record only their aggregate receipts."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys


HERE = Path(__file__).resolve().parent


def call(command, logfile, env, cwd):
    result = subprocess.run([str(arg) for arg in command], env=env, cwd=cwd,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, check=False)
    logfile.write_bytes(result.stdout)
    return result.returncode, result.stdout.decode(errors='replace')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('scratch', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('node', type=Path)
    parser.add_argument('dist', type=Path)
    parser.add_argument('--enable-cold', action='store_true')
    args = parser.parse_args()
    args.scratch.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ, GIT_NO_LAZY_FETCH='1', CODEGRAPH_TELEMETRY='0', CODEGRAPH_NO_DAEMON='1',
               CODEGRAPH_DIR='.codegraph', CODEGRAPH_SHARED_CONFIG=str(HERE / 'e1-nonexistent-shared-config.json'),
               NO_COLOR='1')
    failures = 0
    with args.output.open('x', buffering=1) as sink:
        def record(row):
            line = json.dumps(row, sort_keys=True, allow_nan=False)
            sink.write(line + '\n')
            print(line, flush=True)

        fixture = args.dist / 'resolution/e1-fixture.js'
        for family in ('absent', 'warm', 'direct', 'initializer'):
            code, stdout = call([args.node, fixture, '--drop', family], args.scratch / (family + '.log'), env, args.scratch)
            detected = code != 0 and f'{family} control: changed stock binding is outside the affected set' in stdout
            record({'stage': 'omission_control', 'family': family, 'exit': code, 'faultDetected': detected})
            failures += int(not detected)
        code, stdout = call([args.node, fixture], args.scratch / 'dependencies-intact.log', env, args.scratch)
        record({'stage': 'intact_dependency_controls', 'exit': code})
        failures += int(bool(code))
        for script, name in (('e1-oracle-control.py', 'step-four-omission'),
                             ('e1-oracle-replay-control.py', 'occurrence-comparator')):
            code, stdout = call([sys.executable, HERE / script, args.scratch / name, '--node', args.node],
                                args.scratch / (name + '.log'), env, args.scratch)
            rows = [json.loads(line) for line in stdout.splitlines() if line.startswith('{') and line.endswith('}')]
            record({'stage': 'control', 'name': name, 'exit': code, 'evidence': rows})
            failures += int(bool(code) or not rows)
        if args.enable_cold:
            code, stdout = call([sys.executable, HERE / 'e1_cold_controls.py', args.scratch / 'cold', args.node,
                                 args.dist], args.scratch / 'cold.log', env, args.scratch)
            rows = [json.loads(line) for line in stdout.splitlines() if line.startswith('{') and line.endswith('}')]
            record({'stage': 'control', 'name': 'prior_state_publication', 'exit': code, 'evidence': rows})
            failures += int(bool(code) or not rows)
        record({'stage': 'control_complete', 'failures': failures})
    return int(bool(failures))


if __name__ == '__main__':
    sys.exit(main())
