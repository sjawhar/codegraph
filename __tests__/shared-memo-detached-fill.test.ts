import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import type { InputOperation } from '../src/resolution/input-reader';
import {
  DEPENDENCY_POSTINGS, INPUT_OPERATION_POSTING_KIND, ResolutionDependencyCapture,
} from '../src/shared/resolution-dependencies';
import { inputOperationKey } from '../src/shared/witnesses';

// R9 repair plan D4 (PR c2, item 3e). A dependency memo can be filled while no
// occurrence records reads (a read before the first producer begins, or between
// two producers) and then hit by a producer. The hit must post the reads that
// filled the entry, input operations included, so that a change to one of them
// selects the producer. The fill itself belongs to no producer and posts its
// reads to none.

const config: InputOperation = { op: 'readText', path: 'tsconfig.json', profile: 'resolver' };

let db: SqliteDatabase;
beforeEach(() => { db = createDatabase(':memory:').db; });
afterEach(() => db.close());

function postings(producer: number) {
  return db.prepare(`SELECT kind, key, empty FROM ${DEPENDENCY_POSTINGS} WHERE producer = ? ORDER BY kind, key`).all(producer);
}

function fill(capture: ResolutionDependencyCapture, memo: object): string {
  return capture.captureMemo(memo, 'aliases', () => {
    capture.read('source', 'tsconfig.json');
    capture.read('name', 'Absent', true);
    capture.readInputOperation(config);
    return 'filled';
  });
}

describe('D4: a memo filled outside an occurrence', () => {
  test('a later hit posts the reads that filled it', () => {
    const capture = new ResolutionDependencyCapture(db);
    const memo = {};
    expect(fill(capture, memo)).toBe('filled');
    capture.begin(7, 'reader-node');
    capture.replayMemo(memo, 'aliases');
    capture.end(true);
    capture.flush();
    expect(postings(7)).toEqual([
      { kind: INPUT_OPERATION_POSTING_KIND, key: inputOperationKey(config), empty: 0 },
      { kind: 'name', key: 'Absent', empty: 1 },
      { kind: 'node', key: 'reader-node', empty: 0 },
      { kind: 'source', key: 'tsconfig.json', empty: 0 },
    ]);
  });

  test('a memo filled inside that fill gives its reads to the outer entry', () => {
    const capture = new ResolutionDependencyCapture(db);
    const outer = {};
    const inner = {};
    capture.captureMemo(outer, 'layout', () => fill(capture, inner));
    capture.begin(8, 'reader-node');
    capture.replayMemo(outer, 'layout');
    capture.end(true);
    capture.flush();
    expect(postings(8).map(({ kind, key }) => `${kind}|${key}`)).toEqual([
      `${INPUT_OPERATION_POSTING_KIND}|${inputOperationKey(config)}`, 'name|Absent', 'node|reader-node', 'source|tsconfig.json',
    ]);
  });

  test('the fill posts its reads to no producer', () => {
    const capture = new ResolutionDependencyCapture(db);
    fill(capture, {});
    capture.flush();
    expect(db.prepare(`SELECT kind, key, producer FROM ${DEPENDENCY_POSTINGS} WHERE producer <> 0`).all()).toEqual([]);
  });
});

// A hit on an entry that no fill of this capture saved has no reads to post. With
// an occurrence recording reads it is an unkeyed read and fails loudly; with
// none, nothing is recorded and the hit is free.
describe('D4: a memo hit with no saved reads', () => {
  test('throws while an occurrence records reads', () => {
    const capture = new ResolutionDependencyCapture(db);
    capture.begin(9, 'reader-node');
    expect(() => capture.replayMemo({}, 'aliases')).toThrow(/aliases/);
    capture.end(false);
  });

  test('throws inside a detached fill, whose saved reads would miss it', () => {
    const capture = new ResolutionDependencyCapture(db);
    expect(() => capture.captureMemo({}, 'layout', () => capture.replayMemo({}, 'aliases'))).toThrow(/aliases/);
  });

  test('posts nothing and does not throw while no occurrence records reads', () => {
    const capture = new ResolutionDependencyCapture(db);
    expect(() => capture.replayMemo({}, 'aliases')).not.toThrow();
    capture.flush();
    expect(db.prepare(`SELECT kind, key, producer FROM ${DEPENDENCY_POSTINGS}`).all()).toEqual([]);
  });
});
