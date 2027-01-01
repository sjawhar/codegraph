/**
 * A base build records every dependency read of every witnessed reference:
 * about four million on this repository's own tree. A read looked its key up
 * as one string joined from its kind and key (`${kind}\0${key}`), built and
 * hashed anew on every read, and a repeated miss stored a fresh copy of a key
 * it already held. A profile of that build put 9% of its resolve time in the
 * read itself, 70% of it on the joined lookup. A read must look its key up by
 * kind and key as given, and store a key only the first time it sees it.
 */
import { expect, it } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';

/** Every string handed to a Map during `run`, and how many entries it stored or replaced. */
function mapTraffic(run: () => void): { keys: string[]; stores: number; copies: number } {
  const { get, has, set } = Map.prototype;
  const slice = String.prototype.slice;
  const keys: string[] = [];
  let stores = 0;
  let copies = 0;
  Map.prototype.get = function (this: Map<unknown, unknown>, key: unknown) {
    if (typeof key === 'string') keys.push(key);
    return get.call(this, key);
  };
  Map.prototype.has = function (this: Map<unknown, unknown>, key: unknown) {
    if (typeof key === 'string') keys.push(key);
    return has.call(this, key);
  };
  Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
    if (typeof key === 'string') keys.push(key);
    stores++;
    return set.call(this, key, value);
  };
  // A read keeps its own copy of a key (shared-dependency-key-retention): count the copies it makes.
  String.prototype.slice = function (this: string, ...args: [number?, number?]) {
    copies++;
    return slice.apply(this, args);
  };
  try {
    run();
  } finally {
    Map.prototype.get = get;
    Map.prototype.has = has;
    Map.prototype.set = set;
    String.prototype.slice = slice;
  }
  return { keys, stores, copies };
}

const READS: ReadonlyArray<readonly [kind: string, key: string, empty?: boolean]> = [
  ['name', 'helper'],
  ['source', 'src/app.ts'],
  ['source', 'src/lib.ts', true],
  ['name', 'helper', true],
  ['graph-file', 'src/app.ts'],
];

function postings(db: ReturnType<typeof createDatabase>['db']): unknown[] {
  return db.prepare('SELECT kind, key, producer, empty FROM resolution_dependency_posting ORDER BY kind, key, producer').all();
}

it('looks a dependency read up by its kind and key, never by a string joined from them', () => {
  const { db } = createDatabase(':memory:');
  try {
    const capture = new ResolutionDependencyCapture(db);
    capture.begin(7, 'node:7');
    const given = new Set(READS.flatMap(([kind, key]) => [kind, key]));
    const traffic = mapTraffic(() => {
      for (const [kind, key, empty] of READS) capture.read(kind, key, empty);
    });
    capture.end(true);
    capture.flush();
    // At 5bb52cd8 every read hands the Map `${kind}\0${key}`: 5 lookups and 4 stores of joined keys.
    expect(traffic.keys.filter(key => !given.has(key))).toEqual([]);
    expect(postings(db)).toEqual([
      { kind: 'graph-file', key: 'src/app.ts', producer: 7, empty: 0 },
      { kind: 'name', key: 'helper', producer: 7, empty: 1 },
      { kind: 'node', key: 'node:7', producer: 7, empty: 0 },
      { kind: 'source', key: 'src/app.ts', producer: 7, empty: 0 },
      { kind: 'source', key: 'src/lib.ts', producer: 7, empty: 1 },
    ]);
  } finally {
    db.close();
  }
});

it('stores and copies nothing for a read the occurrence already holds', () => {
  const { db } = createDatabase(':memory:');
  try {
    const capture = new ResolutionDependencyCapture(db);
    capture.begin(7, 'node:7');
    for (const [kind, key, empty] of READS) capture.read(kind, key, empty);
    // The same reads again, misses included: each answer is already held, an empty one as empty.
    const repeated = mapTraffic(() => {
      for (let round = 0; round < 50; round++) {
        for (const [kind, key, empty] of READS) capture.read(kind, key, empty);
      }
    });
    capture.end(true);
    capture.flush();
    // At 5bb52cd8 each repeated miss stores a new copy of its key: 100 stores and 100 copies here.
    expect({ stores: repeated.stores, copies: repeated.copies }).toEqual({ stores: 0, copies: 0 });
    expect(postings(db)).toHaveLength(5);
    expect(postings(db)).toContainEqual({ kind: 'name', key: 'helper', producer: 7, empty: 1 });
  } finally {
    db.close();
  }
});
