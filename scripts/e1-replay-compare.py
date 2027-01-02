#!/usr/bin/env python3
"""Compare a published E1 candidate with an independent fresh edited-tree index."""

import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import tempfile


SIDES = ("candidate", "oracle")
# Exclude physical row IDs and clock fields. Node IDs are the public symbol
# identifiers and remain exact. Check relative row order where stock reads it.
TABLES = {
    "files": {"modified_at", "indexed_at"},
    "nodes": {"updated_at"},
    "edges": {"id"},
    "unresolved_refs": {"id"},
    "object_members": {"id"},
    "synthesis_inputs": set(),
    "project_metadata": {"updated_at"},
    "schema_versions": {"applied_at"},
    "name_segment_vocab": set(),
}
# These are auxiliary search indexes. A table-content read of an external
# content FTS5 index can show all nodes even if its postings are stale.
FTS_TABLES = {"nodes_fts", "object_members_fts"}


class InvalidInput(Exception):
    pass


def require(condition, code):
    if not condition:
        raise InvalidInput(code)


def encoded(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False)


def quote(name):
    return '"' + name.replace('"', '""') + '"'


def count_differences(db, left, right, fields):
    # Group occurrence counts on each side, then count their directional
    # differences. EXCEPT alone would hide a missing identical reference row.
    keys = ", ".join(quote(field) for field in fields)
    counts = db.execute(f"""
        WITH combined AS (
            SELECT {keys}, count(*) AS left_count, 0 AS right_count FROM ({left}) GROUP BY {keys}
            UNION ALL
            SELECT {keys}, 0, count(*) FROM ({right}) GROUP BY {keys}
        ), paired AS (
            SELECT sum(left_count) AS l, sum(right_count) AS r FROM combined GROUP BY {keys}
        )
        SELECT coalesce(sum(l), 0), coalesce(sum(r), 0),
               coalesce(sum(max(l-r, 0)), 0), coalesce(sum(max(r-l, 0)), 0)
        FROM paired
    """).fetchone()
    return dict(zip(("candidateRows", "oracleRows", "onlyCandidate", "onlyOracle"), counts))


def has_differences(counts):
    return counts.get("onlyCandidate", 0) > 0 or counts.get("onlyOracle", 0) > 0


def schema_tables(db, side):
    # `table_list` distinguishes FTS shadow implementation tables from the
    # logical tables visible to graph readers.
    return {name for _, name, kind, *_ in db.execute(f"PRAGMA {side}.table_list")
            if kind in ("table", "virtual") and not name.startswith("sqlite_")}


def field_types(db, side, table):
    return [(name, kind, not_null, default, pk) for _, name, kind, not_null, default, pk
            in db.execute(f"PRAGMA {side}.table_info({quote(table)})")]


def compare_tables(db):
    table_sets = [schema_tables(db, side) for side in SIDES]
    tables = {}
    schema_differences = 0
    for table, ignored in TABLES.items():
        left, right = [field_types(db, side, table) for side in SIDES]
        if not left or not right or left != right:
            tables[table] = {"schemaMatches": False, "candidateColumns": len(left), "oracleColumns": len(right)}
            schema_differences += 1
            continue
        fields = [field for field, *_ in left if field not in ignored]
        columns = ", ".join(quote(field) for field in fields)
        statements = (f"SELECT {columns} FROM {side}.{quote(table)}" for side in SIDES)
        tables[table] = {"schemaMatches": True, **count_differences(db, *statements, fields)}
    # Deleted names remain as vocabulary proposals by design (schema.sql).
    # Their actual search visibility is checked through reopened reader output.
    tables["name_segment_vocab"]["diagnosticOnly"] = True
    unhandled = (table_sets[0] | table_sets[1]) - TABLES.keys() - FTS_TABLES
    return tables, schema_differences, len(unhandled), len((table_sets[0] ^ table_sets[1]) & FTS_TABLES)


def compare_order(db):
    # getUnresolvedInFile orders by position. Verify relative insertion order
    # at ties as well, while ignoring absolute row IDs. Ruby parameter-flow
    # facts read per-file edges/references in insertion order. Route sync
    # resurrects a filtered subsequence of route edges in insertion order.
    refs = """
        SELECT from_node_id, reference_name, reference_kind, line, col, candidates,
               file_path, language, status, name_tail,
               row_number() OVER (PARTITION BY file_path, line, col ORDER BY id) AS position
        FROM {side}.unresolved_refs
    """
    ruby_refs = refs.replace("file_path, line, col ORDER BY id", "file_path ORDER BY id") + """
        WHERE language = 'ruby' AND reference_kind IN ('calls','extends','implements')
    """
    ruby_edges = """
        SELECT e.source, e.target, e.kind, e.line, e.col, e.provenance, e.metadata,
               row_number() OVER (PARTITION BY n.file_path ORDER BY e.id) AS position
        FROM {side}.edges e JOIN {side}.nodes n ON n.id = e.source
        WHERE n.language = 'ruby' AND e.kind IN ('calls','extends','implements')
    """
    route_edges = ruby_edges.replace("PARTITION BY n.file_path ORDER BY", "ORDER BY").replace(
        "n.language = 'ruby' AND e.kind IN ('calls','extends','implements')",
        "n.kind = 'route' AND e.kind != 'contains' AND e.provenance IS NOT 'heuristic'",
    )
    ref_fields = ("from_node_id", "reference_name", "reference_kind", "line", "col", "candidates",
                  "file_path", "language", "status", "name_tail", "position")
    edge_fields = ("source", "target", "kind", "line", "col", "provenance", "metadata", "position")
    return {name: count_differences(db, *(query.format(side=side) for side in SIDES), fields)
            for name, query, fields in (("unresolvedCoordinateTies", refs, ref_fields),
                                        ("rubyReferenceFacts", ruby_refs, ref_fields),
                                        ("rubyEdgeFacts", ruby_edges, edge_fields),
                                        ("routeReplayOrder", route_edges, edge_fields))}


def stored_comparison(db):
    tables, schemas, unknown, fts_difference = compare_tables(db)
    graph_tables_match = all(tables[table]["schemaMatches"] for table in ("nodes", "edges", "unresolved_refs"))
    orders = compare_order(db) if graph_tables_match else None
    dangling = {side: sum(1 for _ in db.execute(f"PRAGMA {side}.foreign_key_check")) for side in SIDES}
    ready = {}
    if tables["project_metadata"]["schemaMatches"]:
        for side in SIDES:
            metadata = dict(db.execute(f"SELECT key, value FROM {side}.project_metadata WHERE key IN "
                                       "('index_state', 'indexed_with_version', 'indexed_with_extraction_version')"))
            ready[side] = (metadata.get("index_state") == "complete" and bool(metadata.get("indexed_with_version"))
                           and bool(metadata.get("indexed_with_extraction_version")))
    different = (schemas or fts_difference or dangling["candidate"] > dangling["oracle"]
                 or any(has_differences(value) for value in tables.values() if not value.get("diagnosticOnly"))
                 or any(has_differences(value) for value in (orders or {}).values()))
    enough = (len(ready) == 2 and all(ready.values()) and not unknown and not any(dangling.values())
              and all(tables[table].get(f"{side}Rows", 0) for side in SIDES for table in ("files", "nodes", "edges")))
    return {
        "status": "FAIL" if different else "PASS" if enough else "INCONCLUSIVE",
        "tables": tables, "observableOrder": orders, "foreignKeyViolations": dangling,
        "schemaDifferences": schemas, "searchIndexSchemaDifferences": fts_difference,
        "uncomparedLogicalTables": unknown, "completedIndexMetadata": ready,
    }


def read_manifest(path):
    with path.open(encoding="utf-8") as stream:
        data = json.load(stream)
    require(isinstance(data, dict) and data.get("version") == 1 and type(data.get("complete")) is bool
            and isinstance(data.get("reads"), list), "invalid_reopened_reads")
    reads = {}
    for row in data["reads"]:
        require(isinstance(row, dict) and isinstance(row.get("id"), str) and row["id"]
                and "output" in row and row["id"] not in reads, "invalid_read_probe")
        reads[row["id"]] = encoded(row["output"])
    witnesses = data.get("witnesses", {})
    require(isinstance(witnesses, dict) and all(type(value) is int and 0 <= value <= len(reads)
            for value in witnesses.values()), "invalid_read_witness_counts")
    return data["complete"], reads, witnesses


def compare_reads(paths):
    if not all(paths):
        return {"status": "INCONCLUSIVE", "missingInputs": sum(path is None for path in paths)}
    candidate_result, oracle_result = (read_manifest(path) for path in paths)
    candidate_complete, candidate, candidate_witnesses = candidate_result
    oracle_complete, oracle, oracle_witnesses = oracle_result
    shared = candidate.keys() & oracle.keys()
    different = sum(candidate[probe] != oracle[probe] for probe in shared)
    only_candidate = len(candidate) - len(shared)
    only_oracle = len(oracle) - len(shared)
    complete = candidate_complete and oracle_complete
    return {
        "status": "FAIL" if different or (complete and (only_candidate or only_oracle)) else
        "PASS" if complete and shared else "INCONCLUSIVE",
        "candidateProbes": len(candidate), "oracleProbes": len(oracle), "sharedProbes": len(shared),
        "differingOutputs": different, "onlyCandidate": only_candidate, "onlyOracle": only_oracle,
        "completeManifests": complete,
        "candidateWitnesses": candidate_witnesses, "oracleWitnesses": oracle_witnesses,
    }


def occurrences(path):
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            row = json.loads(line)
            require(isinstance(row, dict) and type(row.get("id")) is int
                    and all(isinstance(row.get(key), str) for key in ("sourceId", "file", "kind", "name"))
                    and all(type(row.get(key)) is int for key in ("line", "column")) and "targetId" in row
                    and all(isinstance(row.get(key), list) for key in ("edges", "keys", "escapes", "negative")),
                    "invalid_reference_occurrence")
            identifier = row.pop("id")
            # Every declared occurrence contributes a row, even when it has an
            # identical source site and result to another reference occurrence.
            yield identifier, encoded(row)


def compare_occurrences(db, paths, inventory):
    if not all(paths):
        return {"status": "INCONCLUSIVE", "missingInputs": sum(path is None for path in paths)}
    for side, path in zip(SIDES, paths):
        db.execute(f"CREATE TEMP TABLE {side}_refs (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)")
        db.executemany(f"INSERT INTO {side}_refs VALUES (?, ?)", occurrences(path))
    result = count_differences(db, "SELECT payload FROM candidate_refs", "SELECT payload FROM oracle_refs", ("payload",))
    candidate_complete, oracle_complete = (
        count is not None and count > 0 and count == result[f"{side}Rows"]
        for side, count in zip(SIDES, inventory)
    )
    # Without independent inventory, a missing reference in a file could be
    # a truncated observation. Report the observed difference with that gap.
    result["status"] = ("FAIL" if has_differences(result) and candidate_complete and oracle_complete else
                        "PASS" if candidate_complete and oracle_complete else "INCONCLUSIVE")
    result["candidateInventory"] = inventory[0]
    result["oracleInventory"] = inventory[1]
    result["candidateInventoryMatches"] = candidate_complete
    result["oracleInventoryMatches"] = oracle_complete
    return result


def checked_boundary(compare, *args):
    try:
        return compare(*args)
    except InvalidInput as exc:
        return {"status": "INCONCLUSIVE", "error": str(exc)}
    except (OSError, ValueError, sqlite3.Error, OverflowError):
        return {"status": "INCONCLUSIVE", "error": "invalid_or_unreadable_comparison_input"}


def compare(args):
    inputs = args.candidate_db, args.oracle_db
    require(not inputs[0].samefile(inputs[1]), "candidate_and_oracle_are_same_file")
    scratch = (args.scratch or inputs[0].resolve().parent).resolve()
    with tempfile.TemporaryDirectory(dir=scratch, prefix="e1-replay-compare-") as temp:
        # SQLite's sorter and TEMP schema can spill private rows. Keep both on
        # the worker volume beside the private inputs.
        os.environ["SQLITE_TMPDIR"] = temp
        with closing(sqlite3.connect(":memory:", uri=True)) as db:
            db.execute("PRAGMA temp_store=FILE")
            for side, path in zip(SIDES, inputs):
                db.execute(f"ATTACH DATABASE ? AS {side}", (path.resolve().as_uri() + "?mode=ro",))
            db.execute("BEGIN")
            stored = checked_boundary(stored_comparison, db)
            occurrence_rows = checked_boundary(compare_occurrences, db,
                                               (args.candidate_occurrences, args.oracle_occurrences),
                                               (args.candidate_occurrence_count, args.oracle_occurrence_count))
    reads = checked_boundary(compare_reads, (args.candidate_reads, args.oracle_reads))
    statuses = {result["status"] for result in (stored, occurrence_rows, reads)}
    return {"version": 1, "status": "FAIL" if "FAIL" in statuses else "PASS" if statuses == {"PASS"}
            else "INCONCLUSIVE", "stored": stored, "occurrences": occurrence_rows, "reopenedReads": reads}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for side in SIDES:
        parser.add_argument(f"--{side}-db", type=Path, required=True)
        parser.add_argument(f"--{side}-reads", type=Path)
        parser.add_argument(f"--{side}-occurrences", type=Path)
        parser.add_argument(f"--{side}-occurrence-count", type=int)
    parser.add_argument("--scratch", type=Path)
    try:
        result = compare(parser.parse_args())
    except InvalidInput as exc:
        result = {"version": 1, "status": "INCONCLUSIVE", "error": str(exc)}
    except (OSError, ValueError, sqlite3.Error, OverflowError):
        result = {"version": 1, "status": "INCONCLUSIVE", "error": "invalid_or_unreadable_comparison_input"}
    print(encoded(result))
    return {"PASS": 0, "FAIL": 1, "INCONCLUSIVE": 2}[result["status"]]


if __name__ == "__main__":
    raise SystemExit(main())
