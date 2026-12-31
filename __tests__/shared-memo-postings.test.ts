/**
 * The ruling 190 posting check (expectSecondReaderPostings) and the base
 * reader rule it rests on (readBaseDependencies): a later reader must post a
 * key that names a changed file and no ('scope','project'), a memo it hit must
 * have been filled once by a reader in another file, and finding no later
 * reader fails.
 */
import { describe, expect, it } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import {
  type BaseDependencies, type BasePosting, type BaseReference, expectKeyedTargetParity, expectSecondReaderPostings,
  type MemoCase, type MemoEvent, type MemoRun, readBaseDependencies, runMemoCase,
} from './shared-memo-fixture';

const spec: MemoCase = {
  before: {
    'lib.ts': 'export function alpha() {}\n',
    'a.ts': "import { alpha } from './lib';\nexport function first() {\n  alpha();\n}\n",
    'c.ts': "import { alpha } from './lib';\nexport function second() {\n  alpha();\n}\n",
  },
  change: { 'lib.ts': 'export function alpha() {}\nexport function beta() {}\n' },
};

const node = (id: string): BasePosting => ({ kind: 'node', key: id, empty: false });
const source = (file: string): BasePosting => ({ kind: 'source', key: file, empty: false });
const scope: BasePosting = { kind: 'scope', key: 'project', empty: false };

function reference(producer: number, file: string, caller: string, postings: BasePosting[], nodePosting = true): BaseReference {
  return { producer, file, callerId: `n-${caller}`, caller, line: 3, column: 2, referenceName: 'alpha', referenceKind: 'calls',
    nodePosting, postings: nodePosting ? [node(`n-${caller}`), ...postings] : postings };
}
const edge = (from: string, to: string) => JSON.stringify([from, 'calls', to, 3, 2, 'static', null]);
const memoUse = (events: MemoEvent[]): BaseDependencies['memo'] => ({ begun: 2, events });
const shared: MemoEvent[] = [
  { op: 'fill', memo: 1, key: 'lib.ts\0alpha', producer: 1, reads: [source('lib.ts')] },
  { op: 'hit', memo: 1, key: 'lib.ts\0alpha', producer: 2, reads: [source('lib.ts')] },
];

/** The first reader (a.ts) keeps its target; the later reader in c.ts moves from alpha to beta. */
function constructed(second: BasePosting[], base: Partial<BaseDependencies> = {}, changes = true): MemoRun {
  const parent = { edges: [edge('a.ts:first', 'lib.ts:alpha'), edge('c.ts:second', 'lib.ts:alpha')], refs: [] };
  const target = changes ? { edges: [edge('a.ts:first', 'lib.ts:alpha'), edge('c.ts:second', 'lib.ts:beta')], refs: [] } : parent;
  return {
    routes: [{ route: 'keyed' }], synced: target, target, parent,
    base: {
      files: ['a.ts', 'c.ts', 'lib.ts'], others: [0],
      references: [reference(1, 'a.ts', 'first', [source('lib.ts')]), reference(2, 'c.ts', 'second', second)],
      memo: memoUse(shared), ...base,
    },
  };
}

describe('expectSecondReaderPostings on constructed runs', () => {
  it('passes for a later reader that posts a key naming the changed file', () => {
    expect(() => expectSecondReaderPostings(constructed([source('lib.ts')]), spec)).not.toThrow();
  });

  it("throws for a later reader that posts ('scope','project')", () => {
    expect(() => expectSecondReaderPostings(constructed([source('lib.ts'), scope]), spec))
      .toThrow(/producer 2 \(c\.ts second 3:2 calls "alpha"\) posts \('scope','project'\)/);
  });

  it("skips only the ('scope','project') clause for a resolver reader marked c2", () => {
    const options = { resolverScopeProject: 'c2' } as const;
    expect(() => expectSecondReaderPostings(constructed([source('lib.ts'), scope]), spec, [], options)).not.toThrow();
    expect(() => expectSecondReaderPostings(constructed([scope]), spec, [], options)).toThrow(/producer 2 .* posts no key naming a changed file/);
  });

  it('throws for a later reader that posts no key naming the changed file', () => {
    expect(() => expectSecondReaderPostings(constructed([{ kind: 'name', key: 'alpha', empty: false }]), spec))
      .toThrow(/producer 2 \(c\.ts second 3:2 calls "alpha"\) posts no key naming a changed file \(lib\.ts\)/);
  });

  it('takes a key the case names as an input key', () => {
    const name = { kind: 'name', key: 'alpha', empty: false };
    expect(() => expectSecondReaderPostings(constructed([name]), spec, [['name', 'alpha']])).not.toThrow();
  });

  it('throws when no later reader exists', () => {
    expect(() => expectSecondReaderPostings(constructed([source('lib.ts')], {}, false), spec)).toThrow(/no later reader/);
  });

  it('throws when the only differing edge comes from the changed file', () => {
    const run = constructed([source('lib.ts')], {}, false);
    run.target = { ...run.target, edges: [...run.target.edges, edge('lib.ts:beta', 'lib.ts:alpha')] };
    expect(() => expectSecondReaderPostings(run, spec)).toThrow(/no later reader/);
  });

  it('throws when the reference at the later reader posts no node posting of its own', () => {
    const run = constructed([source('lib.ts')]);
    run.base!.references[1] = reference(2, 'c.ts', 'second', [source('lib.ts')], false);
    expect(() => expectSecondReaderPostings(run, spec)).toThrow(/posts no \('node', "n-second"\) in the base, so it is no reader there/);
  });

  it('throws when the run holds no base or an unreadable one', () => {
    const run = constructed([source('lib.ts')]);
    expect(() => expectSecondReaderPostings({ ...run, base: undefined }, spec)).toThrow(/holds no base postings/);
    expect(() => expectSecondReaderPostings({ ...run, base: { ...run.base!, unreadable: 'gone' } }, spec)).toThrow(/could not be read: gone/);
  });

  it('throws when no later reader hit a memo, or the build left no memo record', () => {
    expect(() => expectSecondReaderPostings(constructed([source('lib.ts')], { memo: memoUse([shared[0]!]) }), spec))
      .toThrow(/no later reader hit any memo/);
    expect(() => expectSecondReaderPostings(constructed([source('lib.ts')], { memo: undefined }), spec))
      .toThrow(/began no occurrence in this process/);
  });

  it('throws when the memo the later reader hit was filled twice, in its own file, without a producer or without the read', () => {
    const fill = shared[0]!;
    const hit = shared[1]!;
    const cases: Array<[MemoEvent[], RegExp]> = [
      [[fill, { ...fill, producer: 1 }, hit], /filled 2 times/],
      [[{ ...fill, producer: 2 }, hit], /its filler, producer 2, is in the reader's own file/],
      [[{ ...fill, producer: undefined, reads: undefined }, { ...hit, reads: undefined }], /found no stored reads/],
      [[fill, { ...hit, reads: [{ kind: 'name', key: 'alpha', empty: false }] }], /stored reads name no changed file/],
    ];
    for (const [events, message] of cases) {
      expect(() => expectSecondReaderPostings(constructed([source('lib.ts')], { memo: memoUse(events) }), spec)).toThrow(message);
    }
  });

  it("takes a hit by another producer in the filler's own file only with memoHit 'same-file-producer', never the filler's own hit", () => {
    const options = { memoHit: 'same-file-producer' } as const;
    const withFillerInC = (events: MemoEvent[]) => {
      const run = constructed([source('lib.ts')], { memo: memoUse(events) });
      run.base!.references.push(reference(3, 'c.ts', 'third', [source('lib.ts')]));
      return run;
    };
    const hit = shared[1]!;
    const sameFile = [{ ...shared[0]!, producer: 3 }, hit];
    expect(() => expectSecondReaderPostings(withFillerInC(sameFile), spec)).toThrow(/its filler, producer 3, is in the reader's own file/);
    expect(() => expectSecondReaderPostings(withFillerInC(sameFile), spec, [], options)).not.toThrow();
    expect(() => expectSecondReaderPostings(withFillerInC([{ ...shared[0]!, producer: 2 }, hit]), spec, [], options))
      .toThrow(/its filler, producer 2, is the reader itself/);
  });

  /** The later reader's position (c.ts second 3:2) holds `readers`; its differing edge has `kind` and `metadata`. */
  function onePosition(kind: string, metadata: string | null, readers: BaseReference[]): MemoRun {
    const moved = (to: string) => JSON.stringify(['c.ts:second', kind, to, 3, 2, 'static', metadata]);
    const parent = { edges: [edge('a.ts:first', 'lib.ts:alpha'), moved('lib.ts:alpha')], refs: [] };
    const target = { edges: [edge('a.ts:first', 'lib.ts:alpha'), moved('lib.ts:beta')], refs: [] };
    return {
      routes: [{ route: 'keyed' }], synced: target, target, parent,
      base: {
        files: ['a.ts', 'c.ts', 'lib.ts'], others: [0],
        references: [reference(1, 'a.ts', 'first', [source('lib.ts')]), ...readers], memo: memoUse(shared),
      },
    };
  }
  const at = (producer: number, referenceName: string, referenceKind: string, postings: BasePosting[]): BaseReference =>
    ({ ...reference(producer, 'c.ts', 'second', postings), referenceName, referenceKind });
  const problems = (run: MemoRun): string => {
    try { expectSecondReaderPostings(run, spec); return ''; } catch (error) { return (error as Error).message; }
  };
  const lib = [source('lib.ts')];

  it('takes as the reader of an edge only the reference that made it, when another reference shares its position', () => {
    // Go `new(Big).Run()`: two calls references at one position; the edge's refName names its producer.
    expect(problems(onePosition('calls', JSON.stringify({ refName: 'new(Big).Run' }), [at(2, 'new(Big).Run', 'calls', lib), at(3, 'new', 'calls', [])]))).toBe('');
    // Ruby `Widget.new.assist`: an instantiates reference at the calls reader's position; an edge without refName names its kind.
    expect(problems(onePosition('calls', null, [at(2, 'Widget.new.assist', 'calls', lib), at(3, 'Widget', 'instantiates', [])]))).toBe('');
    // A promoted edge kind (calls -> instantiates) names the reference's own kind in refKind.
    const promoted = JSON.stringify({ refName: 'Widget', refKind: 'calls' });
    expect(problems(onePosition('instantiates', promoted, [at(2, 'Widget', 'calls', lib), at(3, 'Widget', 'instantiates', [])]))).toBe('');
  });

  it('holds the reference that made the edge to the key clause, and takes every reference at the position when none has its name or kind', () => {
    const named = problems(onePosition('calls', JSON.stringify({ refName: 'new(Big).Run' }), [at(2, 'new(Big).Run', 'calls', []), at(3, 'new', 'calls', lib)]));
    expect(named).toMatch(/producer 2 \(c\.ts second 3:2 calls "new\(Big\)\.Run"\) posts no key naming a changed file/);
    expect(named).not.toMatch(/producer 3/);
    const unmatched = problems(onePosition('references', JSON.stringify({ refName: 'gone' }), [at(2, 'one', 'calls', lib), at(3, 'two', 'calls', [])]));
    expect(unmatched).toMatch(/producer 3 \(c\.ts second 3:2 calls "two"\) posts no key naming a changed file/);
  });
});

describe('readBaseDependencies', () => {
  it("takes a producer as a reader only of the caller its own reference names, not of a node it read", () => {
    const { db } = createDatabase(':memory:');
    try {
      db.exec(`CREATE TABLE nodes (id TEXT PRIMARY KEY, name TEXT, file_path TEXT);
        CREATE TABLE files (path TEXT PRIMARY KEY);
        CREATE TABLE raw_unresolved_refs (id INTEGER, from_node_id TEXT, reference_name TEXT, reference_kind TEXT,
          line INTEGER, col INTEGER, file_path TEXT);
        CREATE TABLE resolution_dependency_posting (kind TEXT, key TEXT, producer INTEGER, empty INTEGER);
        INSERT INTO nodes VALUES ('n-first', 'first', 'a.ts'), ('n-second', 'second', 'c.ts');
        INSERT INTO files VALUES ('a.ts'), ('c.ts'), ('lib.ts');
        INSERT INTO raw_unresolved_refs VALUES (1, 'n-first', 'alpha', 'calls', 3, 2, 'a.ts'), (2, 'n-second', 'alpha', 'calls', 3, 2, 'c.ts');
        -- Producer 1 also read n-second (a getNodeById); producer 2 lost its own node posting.
        INSERT INTO resolution_dependency_posting VALUES ('node', 'n-first', 1, 0), ('node', 'n-second', 1, 0),
          ('source', 'lib.ts', 1, 0), ('source', 'lib.ts', 2, 0), ('input-operation', '["readText","lib.ts"]', 0, 0);`);
      const base = readBaseDependencies(db, '/store/source');
      expect(base.files).toEqual(['a.ts', 'c.ts', 'lib.ts']);
      expect(base.references.map(({ producer, file, caller, nodePosting }) => ({ producer, file, caller, nodePosting }))).toEqual([
        { producer: 1, file: 'a.ts', caller: 'first', nodePosting: true },
        { producer: 2, file: 'c.ts', caller: 'second', nodePosting: false },
      ]);
      expect(base.others).toEqual([0, 2]);
      const run = constructed([]);
      run.base = { ...base, memo: memoUse(shared) };
      expect(() => expectSecondReaderPostings(run, spec)).toThrow(/producer 2 \(c\.ts second 3:2 calls "alpha"\) posts no \('node', "n-second"\)/);
    } finally {
      db.close();
    }
  });
});

describe.runIf(process.platform === 'linux')('expectSecondReaderPostings through runMemoCase', () => {
  // import-resolver exportedSymbolMemos (findExportedSymbol) has the ruling 190
  // route: its key is the barrel and the name, so the call in c_second.ts hits
  // what the call in b_first.ts filled from barrel.ts. The manual mock gives
  // the TypeScript references one shared view (name-matcher mocklessContextFor).
  const barrel: MemoCase = {
    before: {
      '__mocks__/mocked.ts': 'export function mockedOnly() {}\n',
      'v1.ts': 'export function make() {}\n',
      'v2.ts': 'export function make() {}\n',
      'barrel.ts': "export { make } from './v1';\n",
      'b_first.ts': "import { make } from './barrel';\nexport function first() {\n  make();\n}\n",
      'c_second.ts': "import { make } from './barrel';\nexport function second() {\n  make();\n}\n",
    },
    change: { 'barrel.ts': "export { make } from './v2';\n" },
  };

  it('passes for a routed memo filled in one file and hit by a reader in another', async () => {
    const run = await runMemoCase(barrel);
    expect(run.base?.unreadable).toBeUndefined();
    expect(run.base?.memo?.begun, 'the base build resolves in this process').toBeGreaterThan(0);
    expectKeyedTargetParity(run);
    expectSecondReaderPostings(run, barrel);
  }, 120_000);
});
