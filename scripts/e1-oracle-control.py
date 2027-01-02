#!/usr/bin/env python3
"""Exercise the omission with two fresh indexes of a small valid Go module."""

import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]
NEEDLE = "E1ControlNeedle"


def put(path, text):
    path.write_text(text, encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scratch", type=Path, help="new directory on the worker's mounted scratch")
    parser.add_argument("--node", default="node")
    args = parser.parse_args()
    scratch = args.scratch.resolve()
    scratch.mkdir(mode=0o700)
    paths = scratch / "paths.json"
    changes = scratch / "changes.json"
    put(paths, json.dumps(["declarations.go", "excluded.go"]))
    for label in ("base", "oracle"):
        tree = scratch / label
        tree.mkdir()
        put(tree / "go.mod", "module example.test/e1control\n\ngo 1.20\n")
        put(tree / "codegraph.json", '{"exclude":["excluded.go"]}\n')
        put(tree / "caller.go", f"package control\n\nfunc Caller() {{ {NEEDLE}() }}\n")
        declaration = f"\nfunc {NEEDLE}() {{}}\n"
        put(tree / "declarations.go", "package control\n\nfunc Anchor() {}\n" + (
            declaration if label == "oracle" else ""
        ))
        put(tree / "excluded.go", "package control\n" + (declaration if label == "base" else ""))

    subprocess.run([
        args.node, str(ROOT / "scripts/e1-go-summary.cjs"), "--base-root", str(scratch / "base"),
        "--target-root", str(scratch / "oracle"), "--changed-paths", str(paths), "--output", str(changes),
    ], check=True)
    databases = {}
    for label in ("base", "oracle"):
        tree = scratch / label
        env = dict(os.environ, CODEGRAPH_E1_DEPENDENCIES=str(scratch / f"{label}.ndjson"), GIT_NO_LAZY_FETCH="1")
        index = subprocess.run([
            args.node, str(ROOT / "dist/bin/codegraph.js"), "init", str(tree), "--yes",
        ], cwd=tree, env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        if index.returncode:
            sys.stderr.write(index.stdout)
            index.check_returncode()
        databases[label] = tree / ".codegraph/codegraph.db"

    # Independent check against stock persistence. A logger-only target, or an
    # extraction/synthesis edge for the same names, cannot satisfy the control.
    for label, expected in (("base", 0), ("oracle", 1)):
        with closing(sqlite3.connect(databases[label].as_uri() + "?mode=ro", uri=True)) as db:
            (calls,) = db.execute("""
                SELECT count(*) FROM edges e
                JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
                WHERE s.file_path = 'caller.go' AND s.name = 'Caller' AND t.name = ?
                  AND t.file_path = 'declarations.go' AND e.kind = 'calls'
                  AND json_extract(e.metadata, '$.refName') = ?
            """, (NEEDLE, NEEDLE)).fetchone()
        if calls != expected:
            raise SystemExit(f"fixture {label}: expected {expected} persisted control calls, got {calls}")

    selection = scratch / "selection.json"
    command = [sys.executable, str(ROOT / "scripts/e1-oracle.py"), "--changes", str(changes),
               "--selection-out", str(selection)]
    for label in ("base", "oracle"):
        command.extend([
            f"--{label}-db", str(databases[label]), f"--{label}-root", str(scratch / label),
            f"--{label}-deps", str(scratch / f"{label}.ndjson"),
            f"--{label}-stats", str(scratch / f"{label}.ndjson.stats.json"),
        ])
    run = subprocess.run(command + ["--omit-key-kind", "go-name-any", "--require-control"],
                         text=True, stdout=subprocess.PIPE)
    if run.returncode:
        print(run.stdout, end="")
    run.check_returncode()
    result = json.loads(run.stdout)
    if result["omissionVerdict"] != "FAIL" or result["control"]["omissionIntroducedUncoveredEdges"] != 1:
        raise SystemExit("omitting the name posting must uncover the one persisted control call")
    if result["referenceStatus"] != "PASS" or result["edges"]["uncoveredEdges"] != 0:
        raise SystemExit("intact postings must cover every attributable changed edge")
    oracle_deps = scratch / "oracle.ndjson"
    observer_rows = [json.loads(line) for line in oracle_deps.read_text().splitlines()]
    caller_ids = {row["id"] for row in observer_rows if row["file"] == "caller.go" and row["name"] == NEEDLE}
    found_ids = set(json.loads(selection.read_text())["refIds"])
    if len(caller_ids) != 1 or not caller_ids <= found_ids:
        raise SystemExit("replay selection must contain the oracle-local ID of the control call")

    # Put a real SQL edge outside the observer's coverage and verify that
    # it becomes unscorable, even though measured uncovered stays zero.
    missing = scratch / "oracle-without-caller.ndjson"
    put(missing, "".join(json.dumps(row) + "\n" for row in observer_rows if row["id"] not in caller_ids))
    gap_command = [*command, "--oracle-deps", str(missing),
                   "--selection-out", str(scratch / "selection-with-gap.json")]
    run = subprocess.run(gap_command, check=True, text=True, stdout=subprocess.PIPE)
    gap = json.loads(run.stdout)
    if (gap["referenceStatus"] != "INCONCLUSIVE" or gap["edges"]["uncoveredEdges"] != 0
            or gap["edges"].get("unscorable_missingObserverReference") != 1):
        raise SystemExit("a missing observer record must leave the persisted call unscorable")
    result["missingObserverControl"] = {"referenceStatus": gap["referenceStatus"],
                                        "unscorableEdges": gap["edges"]["unscorable_missingObserverReference"]}
    print(json.dumps(result, separators=(",", ":")))


if __name__ == "__main__":
    main()
