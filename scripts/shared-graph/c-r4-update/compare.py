#!/usr/bin/env python3
"""c-r4-update comparison of one update's resolve trace with its expected scope (plan t3s acceptance).

Trace rules: a missing trace file, a trace whose last line is not `#complete <n>`, or one whose n differs from the
distinct paths above it is UNKNOWN as a comparison, never a pass. A complete trace passes only when its distinct
paths equal the expected scope in both directions; a complete trace with no path passes an empty expected scope.
Violation rules, scored apart from the trace: a record qualifies only when its path equals the named path, its Job
name, pod UID and commit are those of the Job scored, and the storage service created its object before the
deadline ends. A qualifying record fails the update whatever the trace says; a late or mismatched one is absent.

  compare.py --trace <file> --expected <expected.json> [--named <path>] [--violation <record.json> --stored <meta.json>
             --job <name> --pod-uid <uid> --commit <sha> --deadline-end <ISO time>]
Prints one JSON object; only counts and verdicts unless --paths is given.
"""
import argparse
from datetime import datetime
import json
from pathlib import Path
import re
import sys


def read_trace(path):
    path = Path(path)
    if not path.is_file():
        return {'status': 'UNKNOWN', 'reason': 'missing trace file'}
    text = path.read_text()
    lines = text[:-1].split('\n') if text.endswith('\n') else text.split('\n')
    if not text.endswith('\n') or not lines or not re.fullmatch(r'#complete \d+', lines[-1]):
        return {'status': 'UNKNOWN', 'reason': 'no #complete line', 'paths': {l for l in lines if l and not l.startswith('#')}}
    paths = set(lines[:-1])
    count = int(lines[-1].split()[1])
    if count != len(paths):
        return {'status': 'UNKNOWN', 'reason': f'#complete {count} differs from {len(paths)} distinct paths', 'paths': paths}
    return {'status': 'complete', 'paths': paths}


def when(text):
    return datetime.fromisoformat(text.replace('Z', '+00:00'))


def qualifies(record, stored, named, job, pod_uid, commit, deadline_end):
    problems = []
    if record.get('path') != named:
        problems.append('path differs from the named path')
    if record.get('job') != job:
        problems.append('Job name differs')
    if record.get('podUid') != pod_uid:
        problems.append('pod UID differs')
    if record.get('commit') != commit:
        problems.append('commit differs')
    created = stored.get('timeCreated')
    if not created:
        problems.append('no storage creation time')
    elif when(created) >= when(deadline_end):
        problems.append('created after the deadline ended')
    return not problems, problems


def compare(trace, expected, named=None, violation=None):
    result = {'trace': trace['status']}
    if trace['status'] == 'UNKNOWN':
        result.update(comparison='UNKNOWN', reason=trace['reason'])
    else:
        paths = trace['paths']
        missing, extra = sorted(set(expected) - paths), sorted(paths - set(expected))
        result.update(comparison='PASS' if not missing and not extra else 'FAIL', distinct=len(paths),
                      expected=len(expected), missing=missing, extra=extra)
    if named is not None:
        result['namedInTrace'] = named in trace.get('paths', set())
        result['namedExpected'] = named in set(expected)
    if violation is not None:
        result['violation'] = 'qualifying' if violation[0] else 'absent'
        result['violationProblems'] = violation[1]
    verdict = result['comparison']
    if violation is not None and violation[0]:
        verdict = 'FAIL'
    result['verdict'] = verdict
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--trace', required=True)
    parser.add_argument('--expected', required=True)
    parser.add_argument('--named')
    parser.add_argument('--violation')
    parser.add_argument('--stored')
    parser.add_argument('--job')
    parser.add_argument('--pod-uid')
    parser.add_argument('--commit')
    parser.add_argument('--deadline-end')
    parser.add_argument('--paths', action='store_true', help='print the missing and extra paths (private data)')
    args = parser.parse_args()
    expected = json.loads(Path(args.expected).read_text())
    violation = None
    if args.violation:
        violation = qualifies(json.loads(Path(args.violation).read_text()), json.loads(Path(args.stored).read_text()),
                              args.named, args.job, args.pod_uid, args.commit, args.deadline_end)
    result = compare(read_trace(args.trace), expected, args.named, violation)
    if not args.paths:
        for key in ('missing', 'extra'):
            if key in result:
                result[key] = len(result[key])
    print(json.dumps(result))


if __name__ == '__main__':
    sys.exit(main())
