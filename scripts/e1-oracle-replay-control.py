#!/usr/bin/env python3
"""Prove the replay comparator sees one stale occurrence of a repeated Go call."""

import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]
DATABASE = Path(".codegraph/codegraph.db")
EDGE_FIELDS = "source, target, kind, metadata, line, col, provenance"
READ_PROBES = r"""
const { CodeGraph } = require(process.argv[1]);
const graph = CodeGraph.openSync(process.argv[2], {readOnly: true});
try {
  const callers = graph.getNodesByName('E1Caller').filter(n => n.filePath === 'caller.go');
  const callees = graph.getNodesByName('E1Callee').filter(n => n.filePath === 'callee.go');
  if (callers.length !== 1 || callees.length !== 1) throw Error('fixture symbols did not reopen');
  const reads = [
    {id: 'node', output: [...callers, ...callees].map(({updatedAt, ...node}) => node)},
    {id: 'outgoing', output: graph.getOutgoingEdges(callers[0].id)},
    {id: 'incoming', output: graph.getIncomingEdges(callees[0].id)},
  ];
  process.stdout.write(JSON.stringify({version: 1, complete: true, reads}));
} finally { graph.close(); }
"""


def read_only(path):
    return closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True))


def write(path, data):
    path.write_text(data, encoding="utf-8")


def make_tree(tree, repeated):
    tree.mkdir()
    write(tree / "go.mod", "module example.test/e1replaycontrol\n\ngo 1.20\n")
    write(tree / "callee.go", "package control\n\nfunc E1Callee() {}\n")
    second = "\tE1Callee()" if repeated else "\t// Second call withdrawn."
    write(tree / "caller.go", f"package control\n\nfunc E1Caller() {{\n\tE1Callee()\n{second}\n}}\n")


def calls(path):
    with read_only(path) as db:
        fields = ", ".join(f"e.{name}" for name in EDGE_FIELDS.split(", "))
        return list(db.execute(f"""
            SELECT {fields} FROM edges e
            JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
            WHERE e.kind = 'calls' AND s.file_path = 'caller.go' AND t.file_path = 'callee.go'
              AND s.name = 'E1Caller' AND t.name = 'E1Callee'
            ORDER BY e.line, e.col
        """))


def index(node, tree, dependencies):
    run = subprocess.run([node, str(ROOT / "dist/bin/codegraph.js"), "init", str(tree), "--yes"],
                         cwd=tree, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                         env=dict(os.environ, CODEGRAPH_E1_DEPENDENCIES=str(dependencies), GIT_NO_LAZY_FETCH="1"))
    if run.returncode:
        sys.stderr.write(run.stdout)
        run.check_returncode()


def read_probes(node, tree, output):
    run = subprocess.run([node, "-e", READ_PROBES, str(ROOT / "dist/index.js"), str(tree)],
                         cwd=tree, text=True, stdout=subprocess.PIPE, check=True)
    write(output, run.stdout)


def invoke(command, expected):
    run = subprocess.run(command, text=True, stdout=subprocess.PIPE)
    result = json.loads(run.stdout)
    if run.returncode != expected:
        print(run.stdout, end="")
        raise SystemExit(f"comparison exited {run.returncode}, expected {expected}")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scratch", type=Path, help="new directory on the worker's mounted scratch")
    parser.add_argument("--node", default="node")
    args = parser.parse_args()
    scratch = args.scratch.resolve()
    scratch.mkdir(mode=0o700)
    base, oracle, candidate = (scratch / label for label in ("base", "oracle", "candidate"))
    make_tree(base, repeated=True)
    make_tree(oracle, repeated=False)
    oracle_rows = scratch / "oracle.ndjson"
    index(args.node, base, scratch / "base.ndjson")
    index(args.node, oracle, oracle_rows)
    prior, expected = calls(base / DATABASE), calls(oracle / DATABASE)
    if len(prior) != 2 or len(expected) != 1 or prior[0] != expected[0]:
        raise SystemExit("stock must persist exactly two Go calls before the edit and one after")

    # This is the comparator's planted fault. The expected output stays in an
    # independent stock build. Plant only the stale prior-state occurrence.
    shutil.copytree(oracle, candidate, ignore=shutil.ignore_patterns(".codegraph"))
    (candidate / DATABASE.parent).mkdir()
    with read_only(oracle / DATABASE) as source, closing(sqlite3.connect(candidate / DATABASE)) as dest:
        source.backup(dest)
    with closing(sqlite3.connect(candidate / DATABASE)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute(f"INSERT INTO edges ({EDGE_FIELDS}) VALUES (?, ?, ?, ?, ?, ?, ?)", prior[1])

    candidate_reads, oracle_reads = scratch / "candidate-reads.json", scratch / "oracle-reads.json"
    read_probes(args.node, candidate, candidate_reads)
    read_probes(args.node, oracle, oracle_reads)
    command = [sys.executable, str(ROOT / "scripts/e1-replay-compare.py"), "--scratch", str(scratch),
               "--candidate-db", str(candidate / DATABASE), "--oracle-db", str(oracle / DATABASE),
               "--candidate-reads", str(candidate_reads), "--oracle-reads", str(oracle_reads)]
    # Reconstruct the otherwise intact raw log once for the comparator control.
    # The managed replay's occurrence output instead comes from the update itself.
    candidate_rows = scratch / "candidate.ndjson"
    shutil.copyfile(oracle_rows, candidate_rows)
    stats = json.loads((scratch / "oracle.ndjson.stats.json").read_text())
    for label, path in (("candidate", candidate_rows), ("oracle", oracle_rows)):
        command.extend([f"--{label}-occurrences", str(path), f"--{label}-occurrence-count", str(stats["inventory"])])

    bad = invoke(command, 1)
    edge_delta = bad["stored"]["tables"]["edges"]
    if edge_delta["onlyCandidate"] != 1 or edge_delta["onlyOracle"] != 0:
        raise SystemExit("parity must count exactly one stale persisted call occurrence")
    if bad["reopenedReads"]["differingOutputs"] != 2:
        raise SystemExit("both reopened directions must observe the stale call occurrence")

    with closing(sqlite3.connect(candidate / DATABASE)) as db, db:
        db.execute("DELETE FROM edges WHERE source = ? AND target = ? AND kind = ? AND line = ? AND col = ?",
                   (prior[1][0], prior[1][1], prior[1][2], prior[1][4], prior[1][5]))
    read_probes(args.node, candidate, candidate_reads)
    good = invoke(command, 0)
    print(json.dumps({"staleOccurrence": bad, "afterWithdrawal": good}, separators=(",", ":")))


if __name__ == "__main__":
    main()
