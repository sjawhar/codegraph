#!/usr/bin/env python3
"""Persist Go occurrence records and select old-state replay work by indexed key."""

from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3

from e1_cases import require


SCHEMA = '''
CREATE TABLE occurrence (
    id INTEGER PRIMARY KEY,
    path TEXT NOT NULL,
    source TEXT NOT NULL,
    line INTEGER NOT NULL,
    col INTEGER NOT NULL,
    deferred INTEGER NOT NULL,
    row_json TEXT NOT NULL CHECK(json_valid(row_json))
);
CREATE INDEX occurrence_by_path ON occurrence(path, id);
CREATE INDEX occurrence_by_site ON occurrence(source, line, col, id);
CREATE INDEX occurrence_deferred ON occurrence(id) WHERE deferred = 1;
CREATE TABLE posting (
    key TEXT NOT NULL,
    occurrence INTEGER NOT NULL REFERENCES occurrence ON DELETE CASCADE,
    PRIMARY KEY(key, occurrence)
) WITHOUT ROWID;
CREATE INDEX posting_by_occurrence ON posting(occurrence);
CREATE TABLE escape_posting (
    path TEXT NOT NULL,
    occurrence INTEGER NOT NULL REFERENCES occurrence ON DELETE CASCADE,
    PRIMARY KEY(path, occurrence)
) WITHOUT ROWID;
CREATE INDEX escape_by_occurrence ON escape_posting(occurrence);
CREATE TABLE contribution (
    edge TEXT NOT NULL,
    occurrence INTEGER NOT NULL REFERENCES occurrence ON DELETE CASCADE,
    PRIMARY KEY(edge, occurrence)
) WITHOUT ROWID;
CREATE INDEX contribution_by_occurrence ON contribution(occurrence);
'''


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def connect(path):
    database = sqlite3.connect(path)
    database.execute('PRAGMA foreign_keys = ON')
    return database


def validate_capture(path):
    stats = json.loads(Path(str(path) + '.stats.json').read_bytes())
    require(stats['version'] == 1 and stats['complete'] and stats['inventory'] == stats['rows'],
            'posting_capture_incomplete')
    return stats


def read_capture(path):
    with path.open() as stream:
        for line in stream:
            require(line.strip(), 'blank_occurrence_record')
            row = json.loads(line)
            require(type(row['id']) is int and row['id'] > 0 and row['file'].endswith('.go'),
                    'invalid_go_occurrence_record')
            yield row


def edge_identity(row, edge):
    return encode([row['sourceId'], edge['targetId'], edge['kind'], edge['line'], edge['column']])


def occurrence_identity(row):
    return tuple(row[key] for key in ('file', 'sourceId', 'line', 'column', 'kind', 'name'))


def is_deferred(kind, name):
    return ((kind == 'calls' and re.fullmatch(r'.+\(\)\.\w+', name, re.ASCII) is not None) or
            (kind == 'function_ref' and name.startswith('this.')))


def insert_capture(db, source, *, first_id=1, stale_postings=None):
    stats = validate_capture(source)
    readers = 0
    seen_capture_ids = set()
    for row in read_capture(source):
        require(row['id'] not in seen_capture_ids, 'duplicate_capture_occurrence_id')
        seen_capture_ids.add(row['id'])
        # The postings slot is independent of the original graph reference ID.
        slot = first_id + readers
        deferred = is_deferred(row['kind'], row['name'])
        db.execute('INSERT INTO occurrence VALUES (?, ?, ?, ?, ?, ?, ?)',
                   (slot, row['file'], row['sourceId'], row['line'], row['column'], deferred, encode(row)))
        keys = set(encode(key) for key in row['keys'])
        if stale_postings is not None:
            old = stale_postings.get(occurrence_identity(row))
            if old is not None and old != keys:
                stale_postings['planted'] += 1
                keys = old
        db.executemany('INSERT INTO posting VALUES (?, ?)', ((key, slot) for key in keys))
        db.executemany('INSERT INTO escape_posting VALUES (?, ?)', ((path, slot) for path in set(row['escapes'])))
        db.executemany('INSERT INTO contribution VALUES (?, ?)',
                       ((key, slot) for key in {edge_identity(row, edge) for edge in row['edges']}))
        readers += 1
    require(readers == stats['rows'], 'posting_capture_row_count_mismatch')
    return readers


def counts(db):
    references, = db.execute('SELECT COUNT(*) FROM occurrence').fetchone()
    keys, = db.execute('SELECT COUNT(*) FROM posting').fetchone()
    escapes, = db.execute('SELECT COUNT(DISTINCT occurrence) FROM escape_posting').fetchone()
    return {'goReferences': references, 'dependencyKeys': keys, 'escapeReaders': escapes}


def create_store(target, source):
    target.touch(exist_ok=False)
    with closing(connect(target)) as db, db:
        db.executescript(SCHEMA)
        require(insert_capture(db, source) > 0, 'posting_capture_empty_base')
        result = counts(db)
    return {**result, 'postingBytes': target.stat().st_size}


def prepare_selection(db, changes, selected_rows, omit=None):
    require(changes['complete'] and changes['changedPaths'], 'posting_changes_unavailable')
    db.executescript('''
      CREATE TEMP TABLE changed_path(path TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TEMP TABLE changed_key(key TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TEMP TABLE selected(id INTEGER PRIMARY KEY);
    ''')
    paths = set(changes['changedPaths'])
    db.executemany('INSERT INTO changed_path VALUES (?)', ((path,) for path in paths))
    keys = {encode(key) for key in changes['keys'] if key[0] != omit}
    db.executemany('INSERT INTO changed_key VALUES (?)', ((key,) for key in keys))
    # These include deleted occurrences, even when the edited extraction returns no replacements.
    db.execute('INSERT OR IGNORE INTO selected SELECT o.id FROM changed_path p JOIN occurrence o USING(path)')
    own, = db.execute('SELECT COUNT(*) FROM selected').fetchone()
    db.execute('INSERT OR IGNORE INTO selected SELECT p.occurrence FROM changed_key c JOIN posting p USING(key)')
    db.execute('INSERT OR IGNORE INTO selected SELECT e.occurrence FROM changed_path p JOIN escape_posting e USING(path)')
    db.execute('INSERT OR IGNORE INTO selected SELECT id FROM occurrence WHERE deferred = 1')
    # Replaying a single owner of a physical edge would change its arbitration against old owners.
    # Iterate to closure because a reader admitted by one occurrence may also own other physical edges.
    seed_count, = db.execute('SELECT COUNT(*) FROM selected').fetchone()
    while True:
        same_site = db.execute('''INSERT OR IGNORE INTO selected SELECT other.id
          FROM selected s JOIN occurrence o ON o.id = s.id
          JOIN occurrence other ON other.source = o.source AND other.line = o.line AND other.col = o.col''').rowcount
        same_edge = db.execute('''INSERT OR IGNORE INTO selected SELECT other.occurrence
          FROM selected s JOIN contribution c ON s.id = c.occurrence JOIN contribution other USING(edge)''').rowcount
        if same_site == 0 and same_edge == 0:
            break
    selected = 0
    with selected_rows.open('x') as out:
        for (row_json,) in db.execute('''SELECT o.row_json FROM selected s JOIN occurrence o USING(id)
                                      ORDER BY json_extract(o.row_json, '$.id')'''):
            row = json.loads(row_json)
            row['fromReplacedFile'] = row['file'] in paths
            row['retainedEdges'] = []
            out.write(encode(row) + '\n')
            selected += 1
    return {'selectedPriorOccurrences': selected, 'ownPriorOccurrences': own,
            'closureOccurrences': selected - seed_count, 'changedKeys': len(keys)}


def publish_selection(db, replacements, *, retain_old_keys=False):
    # The updating process works on its own copy. Its caller admits the graph and this store only after exit zero.
    with db:
        next_id, = db.execute('SELECT COALESCE(MAX(id), 0) + 1 FROM occurrence').fetchone()
        stale_postings = None
        if retain_old_keys:
            stale_postings = {'planted': 0}
            previous = db.execute('''SELECT o.row_json FROM selected s JOIN occurrence o USING(id)
                WHERE NOT EXISTS (SELECT 1 FROM changed_path f WHERE f.path = o.path)''')
            for (row_json,) in previous:
                row = json.loads(row_json)
                stale_postings[occurrence_identity(row)] = {encode(key) for key in row['keys']}
        db.execute('DELETE FROM occurrence WHERE id IN (SELECT id FROM selected)')
        inserted = insert_capture(db, replacements, first_id=next_id, stale_postings=stale_postings)
        if retain_old_keys:
            require(stale_postings['planted'] > 0, 'two_edit_control_left_no_stale_postings')
        require(db.execute('SELECT 1 FROM occurrence LIMIT 1').fetchone(), 'posting_replay_empty_publication')
    return {'newOccurrences': inserted, 'stalePostingsPlanted': stale_postings['planted'] if retain_old_keys else 0}


def export_occurrences(db, out_occurrences):
    with out_occurrences.open('x') as out:
        for slot, row_json in db.execute('SELECT id, row_json FROM occurrence ORDER BY id'):
            row = json.loads(row_json)
            row['id'] = slot
            out.write(encode(row) + '\n')


def audit_reverse_postings(path):
    """Compare serialized occurrence observations with the reverse tables a later sync will query."""
    expected = {
        'posting': '''SELECT value, occurrence.id FROM occurrence, json_each(row_json, '$.keys')''',
        'escape_posting': '''SELECT value, occurrence.id FROM occurrence, json_each(row_json, '$.escapes')''',
        'contribution': '''SELECT json_array(json_extract(row_json, '$.sourceId'), json_extract(value, '$.targetId'),
            json_extract(value, '$.kind'), json_extract(value, '$.line'), json_extract(value, '$.column')),
            occurrence.id FROM occurrence, json_each(row_json, '$.edges')''',
    }
    result = {}
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
        for table, wanted in expected.items():
            actual = f'SELECT * FROM {table}'
            extra, = db.execute(f'SELECT count(*) FROM ({actual} EXCEPT {wanted})').fetchone()
            missing, = db.execute(f'SELECT count(*) FROM ({wanted} EXCEPT {actual})').fetchone()
            result[table] = {'extra': extra, 'missing': missing}
        field_mismatches = 0
        for path, source, line, column, deferred, payload in db.execute(
                'SELECT path, source, line, col, deferred, row_json FROM occurrence'):
            row = json.loads(payload)
            expected_fields = row['file'], row['sourceId'], row['line'], row['column'], is_deferred(row['kind'], row['name'])
            field_mismatches += (path, source, line, column, deferred) != expected_fields
        result['selectionFields'] = {'mismatches': field_mismatches}
    return result
