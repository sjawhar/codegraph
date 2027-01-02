#!/usr/bin/env python3
"""Score E1's affected references against two fresh CodeGraph SQLite indexes.

Stdout contains aggregate JSON. Keep the inputs, replay selection, optional
postings database, and the temporary comparison database on worker scratch.
"""

import argparse
from collections import Counter, defaultdict
from contextlib import closing
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import tempfile


SIDES = ("base", "oracle")
SCOPES = ("goToGo", "goToOther", "otherToGo")
MISSING = object()
MAX_ANCHOR_BYTES = 2 * 1024 * 1024


class InvalidInput(Exception):
    """A fixed error code safe for aggregate output."""


def require(condition, code):
    if not condition:
        raise InvalidInput(code)


def encoded(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=True, separators=(",", ":"))


def project_path(value):
    return (isinstance(value, str) and value and "\\" not in value and "\0" not in value
            and all(part not in ("", ".", "..") for part in value.split("/")))


def key_tuple(value):
    require(isinstance(value, list) and value and all(isinstance(part, str) for part in value)
            and value[0], "invalid_dependency_key")
    return tuple(value)


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def load_changes(path):
    data = read_json(path)
    require(isinstance(data, dict) and data.get("version") == 1
            and type(data.get("complete")) is bool, "invalid_summary_version")
    paths, keys, files = (data.get(field) for field in ("changedPaths", "keys", "files"))
    require(isinstance(paths, list) and paths and all(project_path(p) for p in paths)
            and len(paths) == len(set(paths)) and isinstance(keys, list)
            and isinstance(files, list), "invalid_change_summary")
    go_paths = {p for p in paths if p.endswith(".go")}
    body_only_paths = set()
    for file in files:
        require(isinstance(file, dict) and project_path(file.get("path"))
                and file["path"] in paths, "invalid_summary_file")
        if file.get("bodyOnly") is True:
            body_only_paths.add(file["path"])
    return data["complete"], set(paths), {key_tuple(key) for key in keys}, (
        len(paths) == 1 and go_paths == body_only_paths and bool(go_paths)
    )


def open_index(path):
    return sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)


@dataclass(slots=True)
class Node:
    id: str
    file: str
    language: str
    kind: str
    name: str
    qualified: str
    signature: str | None
    line: int
    column: int
    end_line: int
    end_column: int
    identity: int = 0
    ambiguous: bool = False

    def label(self):
        return self.kind, self.name, self.qualified

    def position(self):
        return self.line, self.column, self.end_line, self.end_column


def read_files(db):
    return {path: digest for path, digest in db.execute("SELECT path, content_hash FROM files")}


def read_nodes(db):
    return {row[0]: Node(*row) for row in db.execute("""
        SELECT id, file_path, language, kind, name, qualified_name, signature,
               start_line, start_column, end_line, end_column FROM nodes
    """)}


def structural_groups(db, nodes):
    owners = defaultdict(set)
    for source, target in db.execute("""
        SELECT source, target FROM edges WHERE kind = 'contains'
          AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.synthesizedBy') END IS NULL
    """):
        first, second = nodes.get(source), nodes.get(target)
        if first and second and first.file == second.file and first.kind != "file" and source != target:
            owners[target].add(first.label())
    groups = defaultdict(list)
    for node in nodes.values():
        owner_labels = tuple(sorted(owners.get(node.id, ())))
        groups[(node.file, node.language, node.label(), owner_labels)].append(node)
    return groups


class Positions:
    """Only normalize positions on unchanged, unique source lines on both sides."""

    def __init__(self, files, roots):
        self.files = files
        self.roots = roots
        self.maps = {}
        self.counts = Counter()

    def unchanged(self, path):
        return path in self.files[0] and self.files[0][path] == self.files[1].get(path)

    def read_lines(self, side, path):
        if not self.roots[side] or path not in self.files[side] or not project_path(path):
            return None
        item = self.roots[side] / path
        try:
            if not item.resolve().is_relative_to(self.roots[side]):
                return None
            with item.open("rb") as stream:
                data = stream.read(MAX_ANCHOR_BYTES + 1)
        except OSError:
            return None
        if len(data) > MAX_ANCHOR_BYTES or hashlib.sha256(data).hexdigest() != self.files[side][path]:
            return None
        # Compare the exact bytes on each LF-delimited line.
        return data.split(b"\n")

    def locate(self, side, path, line):
        if line is None or line <= 0 or self.unchanged(path):
            return False, line
        if path not in self.maps:
            left, right = (self.read_lines(index, path) for index in (0, 1))
            both_maps = ({}, {})
            self.maps[path] = both_maps
            if left is None or right is None:
                self.counts["filesWithoutVerifiedText"] += 1
            else:
                self.counts["verifiedChangedFiles"] += 1
                old_counts, new_counts = Counter(left), Counter(right)
                new_lines = {text: index for index, text in enumerate(right, 1) if new_counts[text] == 1}
                for old_index, text in enumerate(left, 1):
                    new_index = new_lines.get(text)
                    if text.strip() and old_counts[text] == 1 and new_index is not None:
                        both_maps[0][old_index] = old_index
                        both_maps[1][new_index] = old_index
        old_line = self.maps[path][side].get(line)
        return (True, old_line) if old_line is not None else (False, line)


def unique_pairs(left, right, get_key):
    groups = (defaultdict(list), defaultdict(list))
    for side, rows in enumerate((left, right)):
        for node in rows:
            if node.identity == 0:
                value = get_key(side, node)
                if value is not None:
                    groups[side][value].append(node)
    for key, first in groups[0].items():
        second = groups[1].get(key)
        if len(first) == 1 and second and len(second) == 1:
            yield first[0], second[0]


def map_nodes(groups, positions):
    counts = Counter()
    next_identity = 0

    def pair(left, right, method):
        nonlocal next_identity
        next_identity += 1
        left.identity = right.identity = next_identity
        counts[method] += 1

    for key in groups[0].keys() | groups[1].keys():
        left, right = (groups[side].get(key, ()) for side in (0, 1))
        if len(left) == len(right) == 1:
            pair(left[0], right[0], "uniqueStructuralNodes")
        elif left and right:
            counts["repeatedStructuralGroups"] += 1
            if positions.unchanged(key[0]):
                for first, second in unique_pairs(left, right, lambda _, node: node.position()):
                    pair(first, second, "siblingsMatchedByUnchangedPosition")
            else:
                def anchor(side, node):
                    verified, line = positions.locate(side, node.file, node.line)
                    return (line, node.column) if verified else None

                for first, second in unique_pairs(left, right, anchor):
                    pair(first, second, "siblingsMatchedByVerifiedLine")
                for first, second in unique_pairs(left, right, lambda _, node: node.signature or None):
                    pair(first, second, "siblingsMatchedBySignature")
        # A remaining row is a definite addition/removal if the other side has
        # no remaining sibling. Repeated groups with possible partners stay ambiguous.
        unmatched = ([n for n in left if n.identity == 0], [n for n in right if n.identity == 0])
        ambiguous = bool(unmatched[0] and unmatched[1])
        if ambiguous:
            counts["ambiguousSiblingGroups"] += 1
        for side, rows in enumerate(unmatched):
            for node in rows:
                next_identity += 1
                node.identity = next_identity
                node.ambiguous = ambiguous
                counts[f"{SIDES[side]}{'AmbiguousNodes' if ambiguous else 'UnpairedNodes'}"] += 1
    return counts


@dataclass(slots=True)
class Ref:
    id: int
    source: str
    file: str
    line: int
    column: int
    kind: str
    name: str
    keys: tuple
    escapes: tuple
    target: str | None
    edges: tuple

    def site(self):
        return self.source, self.line, self.column, self.kind, self.name


def edge_token(target, kind, line, column):
    return target, kind, -1 if line is None else line, -1 if column is None else column


def optional_position(value):
    return value is None or type(value) is int and value >= -1


def read_refs(path, nodes):
    refs, bad_ids = {}, set()
    counts = Counter()
    shared_keys = {}
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            row = json.loads(line)
            require(isinstance(row, dict), "invalid_dependency_row")
            rid = row.get("id")
            source, file, kind, name = (row.get(key) for key in ("sourceId", "file", "kind", "name"))
            row_line, col = row.get("line"), row.get("column")
            target = row.get("targetId", MISSING)
            require(type(rid) is int and 0 < rid < 2**63 and all(isinstance(value, str) for value in
                    (source, kind, name)) and project_path(file) and type(row_line) is int
                    and row_line >= 0 and type(col) is int and col >= 0
                    and (target is None or isinstance(target, str)), "invalid_dependency_identity")
            require(isinstance(row.get("keys"), list) and isinstance(row.get("escapes"), list)
                    and all(isinstance(path, str) and path for path in row["escapes"])
                    and isinstance(row.get("edges"), list), "invalid_dependency_payload")
            keys = tuple(sorted({key_tuple(key) for key in row["keys"]}))
            persisted = set()
            for item in row["edges"]:
                require(isinstance(item, dict) and isinstance(item.get("targetId"), str)
                        and isinstance(item.get("kind"), str) and optional_position(item.get("line", MISSING))
                        and optional_position(item.get("column", MISSING)), "invalid_observed_edge")
                persisted.add(edge_token(item["targetId"], item["kind"], item["line"], item["column"]))
            counts["observedRows"] += 1
            if rid in refs or rid in bad_ids:
                counts["duplicateRefRows"] += 1
                refs.pop(rid, None)
                bad_ids.add(rid)
                continue
            if source not in nodes or nodes[source].file != file or nodes[source].language != "go":
                counts["invalidRefSourceRows"] += 1
                bad_ids.add(rid)
                continue
            if bool(persisted) != (target is not None) or (target is not None and not any(
                token[0] == target for token in persisted
            )):
                counts["inconsistentObserverOutcomes"] += 1
            refs[rid] = Ref(rid, source, nodes[source].file, row_line, col, kind, name,
                            tuple(shared_keys.setdefault(key, key) for key in keys),
                            tuple(sorted(set(row["escapes"]))), target, tuple(sorted(persisted)))
    counts["usableRefRows"] = len(refs)
    return refs, counts


def audit_retained(db, refs, counts):
    retained = set()
    for rid, source, line, col, kind, name, file, status in db.execute("""
        SELECT id, from_node_id, line, col, reference_kind, reference_name, file_path, status
        FROM unresolved_refs WHERE language = 'go'
    """):
        counts["retainedGoRefRows"] += 1
        if status != "failed":
            counts["retainedNotFailed"] += 1
        ref = refs.get(rid)
        if ref is None:
            counts["retainedWithoutObserverRow"] += 1
        else:
            retained.add(rid)
            if ref.site() != (source, line, col, kind, name) or ref.file != file:
                counts["retainedIdentityMismatches"] += 1
            if ref.edges:
                counts["retainedDespiteObserverEdge"] += 1
    counts["nullOutcomesWithoutRetainedRow"] = sum(
        ref.target is None and ref.id not in retained for ref in refs.values()
    )


def site_rows(refs, nodes, changed_paths):
    sites = defaultdict(list)
    for ref in refs.values():
        if ref.file not in changed_paths:
            sites[(nodes[ref.source].identity, ref.file, ref.line, ref.column, ref.kind, ref.name)].append(ref.id)
    return sites


def continuation(base, oracle, nodes, paths):
    base_sites = site_rows(base, nodes[0], paths)
    oracle_sites = site_rows(oracle, nodes[1], paths)
    forward, backward = {}, {}
    audit = Counter()
    for site in base_sites.keys() | oracle_sites.keys():
        left, right = base_sites.get(site, ()), oracle_sites.get(site, ())
        if len(left) == len(right) == 1:
            forward[left[0]], backward[right[0]] = right[0], left[0]
        else:
            audit["baseUnmatchedUnchangedRefs"] += len(left)
            audit["oracleUnmatchedUnchangedRefs"] += len(right)
            audit["ambiguousRefSites"] += int(len(left) > 1 or len(right) > 1)
    audit["matchedUnchangedRefs"] = len(forward)
    return forward, backward, audit


def selected_refs(base, oracle, paths, keys, forward):
    base_ids = set()
    target_ids = {ref.id for ref in oracle.values() if ref.file in paths}
    counts = Counter()
    for ref in base.values():
        own = ref.file in paths
        key_hit = any(key in keys for key in ref.keys)
        escape_hit = any(path in paths for path in ref.escapes)
        counts["baseChangedFileRefs"] += own
        counts["baseChangedKeyReaders"] += key_hit
        counts["baseChangedEscapeReaders"] += escape_hit
        if own or key_hit or escape_hit:
            base_ids.add(ref.id)
            if not own:
                oracle_id = forward.get(ref.id)
                if oracle_id is None:
                    counts["selectedBaseRefsWithoutOracleMatch"] += 1
                else:
                    target_ids.add(oracle_id)
    counts["oracleChangedFileRefs"] = sum(ref.file in paths for ref in oracle.values())
    counts["affectedBaseRefs"] = len(base_ids)
    counts["affectedOracleRefs"] = len(target_ids)
    counts["baseAffectedFraction"] = len(base_ids) / len(base) if base else None
    counts["oracleAffectedFraction"] = len(target_ids) / len(oracle) if oracle else None
    changed = counts["baseChangedFileRefs"]
    counts["affectedOverChangedFileRefs"] = len(base_ids) / changed if changed else None
    oracle_changed = counts["oracleChangedFileRefs"]
    counts["oracleAffectedOverChangedFileRefs"] = len(target_ids) / oracle_changed if oracle_changed else None
    return (base_ids, target_ids), dict(counts)


def raw_sites(refs):
    sites = defaultdict(list)
    for ref in refs.values():
        sites[ref.site()].append(ref)
    return sites


def classify_edge(metadata, source, observed, token, line, col, provenance):
    if metadata is MISSING:
        return "malformedMetadata", None
    if metadata.get("synthesizedBy") is not None:
        return "synthesis", None
    if isinstance(metadata.get("refName"), str):
        if source.language != "go":
            return "otherLanguageReference", None
        reference_kind = metadata.get("refKind", token[1])
        if not isinstance(reference_kind, str):
            return "malformedMetadata", None
        site = (source.id, line, col, reference_kind, metadata["refName"])
        candidates = observed.get(site, ())
        matches = [candidate for candidate in candidates if token in candidate.edges]
        if len(matches) > 1:
            return "ambiguousReferenceSite", None
        if not matches:
            return ("unobservedResolutionEdge" if candidates else "missingObserverReference"), None
        ref = matches[0]
        return "goReference", ref.id
    if metadata.get("resolvedBy") is not None:
        return "resolutionWithoutReferenceIdentity", None
    if provenance == "heuristic":
        return "otherHeuristic", None
    return "extractionOrFramework", None


def normalize_metadata(metadata, side, positions, audit):
    # `registeredAt` is a project path with a trailing line. Leave all other
    # strings, nested fields, and unverified position fields as JSON values.
    if isinstance(metadata, dict) and metadata.get("synthesizedBy") is not None:
        registered = metadata.get("registeredAt")
        if isinstance(registered, str):
            match = re.fullmatch(r"(.+):([1-9][0-9]*)", registered)
            if match and project_path(match[1]):
                mapped, line = positions.locate(side, match[1], int(match[2]))
                if mapped:
                    audit["normalizedRegistrationPositions"] += 1
                    # Keep a separate line component to distinguish raw metadata.
                    return {**metadata, "registeredAt": match[1]}, line
    return metadata, None


def read_edges(db, side, nodes, refs, positions, audit):
    sites = raw_sites(refs)
    observed_edges = set()
    for source, target, kind, raw, line, col, provenance in db.execute("""
        SELECT source, target, kind, metadata, line, col, provenance FROM edges
    """):
        origin_node, target_node = nodes.get(source), nodes.get(target)
        if origin_node is None or target_node is None:
            audit["danglingEdgeRows"] += 1
            continue
        source_go, target_go = origin_node.language == "go", target_node.language == "go"
        if not (source_go or target_go):
            continue
        audit["goIncidentEdges"] += 1
        scope = "goToGo" if source_go and target_go else "goToOther" if source_go else "otherToGo"
        audit[scope] += 1
        try:
            decoded = json.loads(raw) if raw is not None else None
        except (json.JSONDecodeError, TypeError):
            decoded = MISSING
        metadata = decoded if isinstance(decoded, dict) else {} if decoded is None else MISSING
        token = edge_token(target, kind, line, col)
        route, ref = classify_edge(metadata, origin_node, sites, token, line, col, provenance)
        audit[route] += 1
        if ref is not None:
            observed_edges.add((ref, token))
        ambiguous = origin_node.ambiguous or target_node.ambiguous
        if metadata is MISSING:
            value, registered = raw, None
        else:
            value, registered = normalize_metadata(decoded, side, positions, audit)
        # Resolver line/column is ref.original's position. Stock Go method
        # containment stores method.startLine in the target file instead.
        coordinate_file = None
        if isinstance(metadata, dict):
            if metadata.get("synthesizedBy") == "go-method-contains":
                coordinate_file = target_node.file
            elif isinstance(metadata.get("refName"), str) or (
                kind == "contains" and metadata.get("synthesizedBy") is None
                and origin_node.file == target_node.file
            ):
                coordinate_file = origin_node.file
        anchored = False
        if coordinate_file:
            anchored, line = positions.locate(side, coordinate_file, line)
            audit["normalizedEdgePositions"] += anchored
            audit["rawChangedEdgePositions"] += bool(line is not None and not anchored
                                                     and not positions.unchanged(coordinate_file))
        elif line is not None:
            audit["rawEdgePositionsWithoutKnownFile"] += 1
        identity = encoded((origin_node.identity, target_node.identity, kind, anchored,
                            -1 if line is None else line, token[3], provenance, value, registered,
                            metadata is MISSING))
        yield identity, scope, route, ref, ambiguous, origin_node.file
    audit["observerEdgesNotPersistedExactly"] = sum(
        (ref.id, token) not in observed_edges for ref in refs.values() for token in ref.edges
    )


def write_edge_comparison(db, indexes, nodes, refs, positions, counts):
    # Keep the normalized edge sets on the worker disk. Python keeps only the
    # declaration and reference lookup tables, not millions of edge payloads.
    db.execute("PRAGMA journal_mode=OFF")
    for name, index, side_nodes, side_refs, audit in zip(SIDES, indexes, nodes, refs, counts):
        db.execute(f"""
            CREATE TABLE {name} (
                edge TEXT PRIMARY KEY, scope TEXT, origin TEXT, ref INTEGER,
                ambiguous INTEGER, source_file TEXT
            ) WITHOUT ROWID
        """)
        side = SIDES.index(name)
        db.executemany(f"INSERT INTO {name} VALUES (?, ?, ?, ?, ?, ?)",
                       read_edges(index, side, side_nodes, side_refs, positions, audit))
    db.commit()


def differences(db, selected, continuations, paths, reduced=None):
    totals = Counter()
    scopes = {scope: Counter() for scope in SCOPES}
    origins = Counter()
    for side, name in enumerate(SIDES):
        other = SIDES[1 - side]
        rows = db.execute(f"""
            SELECT scope, origin, ref, ambiguous, source_file FROM {name} r
            WHERE NOT EXISTS (SELECT 1 FROM {other} o WHERE o.edge = r.edge)
        """)
        for scope, origin, ref, ambiguous, source_file in rows:
            totals["differingEdges"] += 1
            totals["removedEdges" if side == 0 else "addedEdges"] += 1
            scopes[scope]["differingEdges"] += 1
            origins[origin] += 1
            reason = None
            if ambiguous:
                reason = "ambiguousNodeIdentity"
            elif ref is None:
                reason = origin
            elif source_file not in paths and ref not in continuations[side]:
                reason = "missingOracleContinuation" if side == 0 else "missingBaseContinuation"
            if reason:
                status = "unscorableEdges"
                totals[f"unscorable_{reason}"] += 1
            elif ref in selected[side]:
                status = "affectedEdges"
                if reduced is not None and ref not in reduced[side]:
                    totals["omissionIntroducedUncoveredEdges"] += 1
            else:
                status = "uncoveredEdges"
            totals[status] += 1
            scopes[scope][status] += 1
    fields = ("differingEdges", "affectedEdges", "uncoveredEdges", "unscorableEdges")
    for field in fields + ("addedEdges", "removedEdges", "omissionIntroducedUncoveredEdges"):
        totals.setdefault(field, 0)
    totals["comparableEdges"] = totals["affectedEdges"] + totals["uncoveredEdges"]
    totals["unchangedNormalizedEdges"] = db.execute("SELECT count(*) FROM base").fetchone()[0] - totals["removedEdges"]
    return {
        **totals, "byScope": {scope: {field: values[field] for field in fields} for scope, values in scopes.items()},
        "byOrigin": dict(origins),
    }


def store_postings(path, refs):
    with tempfile.TemporaryDirectory(dir=path.parent, prefix="e1-postings-") as temp:
        staged = Path(temp) / "postings.db"
        with closing(sqlite3.connect(staged)) as db, db:
            db.executescript("""
                CREATE TABLE reference (
                    id INTEGER PRIMARY KEY, source TEXT NOT NULL, file TEXT NOT NULL,
                    line INTEGER NOT NULL, col INTEGER NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL
                );
                CREATE INDEX reference_by_file ON reference(file);
                CREATE TABLE key_posting (key TEXT, ref INTEGER, PRIMARY KEY (key, ref)) WITHOUT ROWID;
                CREATE TABLE escape_posting (file TEXT, ref INTEGER, PRIMARY KEY (file, ref)) WITHOUT ROWID;
            """)
            db.executemany("INSERT INTO reference VALUES (?, ?, ?, ?, ?, ?, ?)",
                           ((r.id, r.source, r.file, r.line, r.column, r.kind, r.name) for r in refs.values()))
            db.executemany("INSERT INTO key_posting VALUES (?, ?)",
                           ((encoded(key), r.id) for r in refs.values() for key in r.keys))
            db.executemany("INSERT INTO escape_posting VALUES (?, ?)",
                           ((file, r.id) for r in refs.values() for file in r.escapes))
        size = staged.stat().st_size
        staged.chmod(0o600)
        os.replace(staged, path)
        return size


def save_selection(path, target_ids):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as stream:
        staged = Path(stream.name)
        json.dump({"refIds": sorted(target_ids)}, stream, separators=(",", ":"))
        stream.write("\n")
    try:
        os.replace(staged, path)
    finally:
        staged.unlink(missing_ok=True)


def run(args, indexes, work_db):
    complete, paths, keys, body_only = load_changes(args.changes)
    manifests = tuple(read_files(index) for index in indexes)
    indexed_changes = {file for file in manifests[0].keys() | manifests[1].keys()
                       if manifests[0].get(file) != manifests[1].get(file)}
    nodes = tuple(read_nodes(index) for index in indexes)
    positions = Positions(manifests, (args.base_root, args.oracle_root))
    node_audit = map_nodes(tuple(structural_groups(db, ns) for db, ns in zip(indexes, nodes)), positions)
    (base, base_audit), (oracle, oracle_audit) = (
        read_refs(path, ns) for path, ns in zip((args.base_deps, args.oracle_deps), nodes)
    )
    for index, refs, audit in zip(indexes, (base, oracle), (base_audit, oracle_audit)):
        audit_retained(index, refs, audit)
    forward, reverse, reference_audit = continuation(base, oracle, nodes, paths)
    continuations = forward, reverse
    edge_audits = Counter(), Counter()
    write_edge_comparison(work_db, indexes, nodes, (base, oracle), positions, edge_audits)

    control = None
    reduced = None
    if args.omit_key_kind:
        reduced_keys = {key for key in keys if key[0] != args.omit_key_kind}
        reduced, omitted_affected = selected_refs(base, oracle, paths, reduced_keys, forward)
        control = differences(work_db, reduced, continuations, paths)
        control["omittedChangedKeys"] = len(keys) - len(reduced_keys)
        control["affected"] = omitted_affected
        control["status"] = "INCONCLUSIVE"

    reference_gap_fields = (
        "duplicateRefRows", "invalidRefSourceRows", "inconsistentObserverOutcomes",
        "retainedNotFailed", "retainedWithoutObserverRow", "retainedIdentityMismatches",
        "retainedDespiteObserverEdge", "nullOutcomesWithoutRetainedRow",
    )
    go_ref_gap_edges = (
        "ambiguousReferenceSite", "missingObserverReference", "unobservedResolutionEdge",
    )
    reference_population_complete = True
    for index, stats_path, audit in zip(indexes, (args.base_stats, args.oracle_stats), (base_audit, oracle_audit)):
        audit["indexCompleted"] = index.execute(
            "SELECT value FROM project_metadata WHERE key = 'index_state'"
        ).fetchone() == ("complete",)
        stats = observer_stats(stats_path)
        audit["preBatchGoRefs"] = stats["inventory"] if stats else None
        audit["observerStatsComplete"] = stats["complete"] if stats else None
        audit["unsupportedReads"] = stats.get("unsupportedReads") if stats else None
        if not stats or not stats["complete"] or stats["inventory"] <= 0 or (
            stats["inventory"] != audit["usableRefRows"] or stats["rows"] != audit["observedRows"]
        ):
            reference_population_complete = False
        if any(audit[field] for field in reference_gap_fields):
            reference_population_complete = False

    logged_keys = sum(len(ref.keys) for ref in base.values())
    escape_refs = sum(bool(ref.escapes) for ref in base.values())
    posting_bytes = store_postings(args.postings_db, base) if args.postings_db else None
    result = {
        "version": 1,
        "summary": {"complete": complete, "changedPaths": len(paths), "changedKeys": len(keys),
                    "bodyOnlyOneGoFile": body_only,
                    "undeclaredIndexedFileChanges": len(indexed_changes - paths)},
        "base": dict(base_audit), "oracle": dict(oracle_audit),
        "referenceMapping": dict(reference_audit), "nodeMapping": dict(node_audit),
        "positionNormalization": {"anchorFileByteLimit": MAX_ANCHOR_BYTES, **positions.counts},
        "edgeInventory": {name: dict(audit) for name, audit in zip(SIDES, edge_audits)},
        "dependencyRecords": {"baseRefs": len(base), "keyPostings": logged_keys,
                              "refsWithEscapes": escape_refs,
                              "escapePostings": sum(len(r.escapes) for r in base.values()),
                              "averageKeysPerRef": logged_keys / len(base) if base else None,
                              "escapeRate": escape_refs / len(base) if base else None,
                              "sqliteBytes": posting_bytes,
                              "referencePopulationComplete": reference_population_complete},
        "control": control, "omissionVerdict": "INCONCLUSIVE" if control is not None else None,
        "affected": None, "edges": None, "referenceStatus": "INCONCLUSIVE",
        "soundnessStatus": "INCONCLUSIVE", "selectionWritten": False,
    }
    # Only an attributable diff outside the reduced A is a control failure.
    # In required-control mode an empty or inconclusive arm cannot unlock full A.
    if args.require_control and (not complete or not control["uncoveredEdges"]):
        return result, 1

    full, affected = selected_refs(base, oracle, paths, keys, forward)
    result["affected"] = affected
    score = differences(work_db, full, continuations, paths, reduced)
    result["edges"] = score
    if control is not None:
        control["omissionIntroducedUncoveredEdges"] = score["omissionIntroducedUncoveredEdges"]
        if complete and control["omissionIntroducedUncoveredEdges"] > 0:
            control["status"] = "FAILED_AS_EXPECTED"
            result["omissionVerdict"] = "FAIL"
        if args.require_control and (control["status"] != "FAILED_AS_EXPECTED" or score["uncoveredEdges"]):
            return result, 1

    comparison_complete = (complete and not (indexed_changes - paths) and reference_population_complete
                           and all(audit["goIncidentEdges"] > 0 and not audit["danglingEdgeRows"]
                                   for audit in edge_audits)
                           and base_audit["indexCompleted"] and oracle_audit["indexCompleted"]
                           and not reference_audit["baseUnmatchedUnchangedRefs"]
                           and not reference_audit["oracleUnmatchedUnchangedRefs"])
    if comparison_complete and score["uncoveredEdges"] > 0:
        result["referenceStatus"] = result["soundnessStatus"] = "FAIL"
    elif comparison_complete and not any(
        audit[field] for audit in edge_audits for field in go_ref_gap_edges + ("observerEdgesNotPersistedExactly",)
    ) and not any(score.get("unscorable_" + name, 0) for name in (
        "ambiguousNodeIdentity", "otherLanguageReference", "resolutionWithoutReferenceIdentity",
        "missingBaseContinuation", "missingOracleContinuation", "malformedMetadata",
    )):
        result["referenceStatus"] = "PASS"
        if score["unscorableEdges"] == 0 and all(
            audit["unsupportedReads"] == 0 for audit in (base_audit, oracle_audit)
        ):
            result["soundnessStatus"] = "PASS"

    if complete:
        save_selection(args.selection_out, full[1])
        result["selectionWritten"] = True
    return result, 0


def observer_stats(path):
    if path is None:
        return None
    stats = read_json(path)
    require(isinstance(stats, dict) and stats.get("version") == 1
            and type(stats.get("complete")) is bool
            and all(type(stats.get(field)) is int and stats[field] >= 0 for field in ("inventory", "rows")),
            "invalid_observer_stats")
    return stats


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("base-db", "oracle-db", "base-deps", "oracle-deps", "changes", "selection-out"):
        parser.add_argument("--" + flag, type=Path, required=True)
    for flag in ("base-root", "oracle-root", "base-stats", "oracle-stats", "postings-db"):
        parser.add_argument("--" + flag, type=Path)
    parser.add_argument("--omit-key-kind")
    parser.add_argument("--require-control", action="store_true")
    args = parser.parse_args()
    if args.require_control and not args.omit_key_kind:
        parser.error("--require-control requires --omit-key-kind")
    if bool(args.base_root) != bool(args.oracle_root):
        parser.error("supply both source roots to normalize moved source lines")
    if args.base_root:
        args.base_root, args.oracle_root = args.base_root.resolve(), args.oracle_root.resolve()
    try:
        inputs = {path.resolve() for path in (
            args.base_db, args.oracle_db, args.base_deps, args.oracle_deps, args.changes,
            args.base_stats, args.oracle_stats,
        ) if path is not None}
        outputs = [path.resolve() for path in (args.selection_out, args.postings_db) if path is not None]
        require(len(set(outputs)) == len(outputs) and not inputs.intersection(outputs), "overlapping_outputs")
        with closing(open_index(args.base_db)) as base, closing(open_index(args.oracle_db)) as oracle:
            with tempfile.TemporaryDirectory(dir=args.selection_out.parent, prefix="e1-edge-compare-") as temp:
                with closing(sqlite3.connect(Path(temp) / "compare.db")) as db:
                    result, code = run(args, (base, oracle), db)
    except InvalidInput as exc:
        result, code = {"version": 1, "error": str(exc)}, 2
    except (ValueError, OSError, sqlite3.Error, OverflowError):
        # Exception text can contain private paths, SQL values, and input fragments.
        result, code = {"version": 1, "error": "invalid_or_unreadable_experiment_input"}, 2
    print(encoded(result))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
