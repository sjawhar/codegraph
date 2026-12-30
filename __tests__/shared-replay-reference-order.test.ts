import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { DatabaseConnection } from '../src/db';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { scanDirectory } from '../src/extraction';
import { attachImmutableBase } from '../src/shared/attachment';
import { bundleCoordinates, openBundleReferenceOrder, publishBundleOrder } from '../src/shared/replay-bundle-coordinates';
import { captureBaseFacts } from '../src/shared/replay-facts';
import type { ReferenceBundlePatch } from '../src/shared/replay-reference-bundles';
import { createReplayReferenceOrder, openBaseReferenceOrder, type ReplayReferenceOrder } from '../src/shared/replay-reference-order';
import { ResolutionProducers, type ReferencePhase } from '../src/shared/resolution-producers';

const phases = ['prerequisite', 'dependent'] as const;
type Input = { id: number; phase: ReferencePhase };
type Files = ReadonlyMap<string, readonly Input[]>;
const prerequisite = (id: number): Input => ({ id, phase: 'prerequisite' });
const dependent = (id: number): Input => ({ id, phase: 'dependent' });
const counts = (refs: readonly Input[]) => ({ raw: refs.length, prerequisite: refs.filter(r => r.phase === 'prerequisite').length });

function bundlePatch(before: Files, after: Files, changed: readonly string[]): ReferenceBundlePatch {
  const raw = (file: string, refs: readonly Input[] = []) => refs.map(ref => ({
    id: ref.id, file_path: file, reference_kind: ref.phase === 'prerequisite' ? 'imports' : 'calls',
  }));
  const changes = changed.map(file => ({ path: file, before: raw(file, before.get(file)), after: raw(file, after.get(file)) }));
  const inserted = changes.flatMap(change => change.after);
  return { changes, inserted, withdrawn: new Set(changes.flatMap(change => change.before.map(ref => ref.id))),
    highWaterMark: Math.max(0, ...inserted.map(ref => ref.id)) };
}

function onOrderDatabase<T>(
  basePath: string, overlayPath: string, alias: 'main' | 'prior_overlay', use: (db: SqliteDatabase) => T,
): T {
  const db = createDatabase(alias === 'main' ? overlayPath : ':memory:').db;
  try {
    attachImmutableBase(db, basePath);
    if (alias === 'prior_overlay') db.prepare('ATTACH DATABASE ? AS prior_overlay').run(overlayPath);
    return use(db);
  } finally {
    db.close();
  }
}

function publishOrder(basePath: string, overlayPath: string, patch: Parameters<typeof publishBundleOrder>[1]): void {
  onOrderDatabase(basePath, overlayPath, 'main', db => db.transaction(() => publishBundleOrder(db, patch))());
}

function sourcePositions(paths: readonly string[]): ReadonlyMap<string, number> {
  return new Map(paths.map((file, index) => [file, index] as const));
}

function sealFixture(basePath: string, files: Files, batchSize: number): void {
  const base = DatabaseConnection.initialize(basePath);
  try {
    const db = base.getDb();
    const putFile = db.prepare(`INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at)
      VALUES (?, 'fixture', 'typescript', 1, 0, 0)`);
    const putNode = db.prepare(`INSERT INTO nodes (id, kind, name, qualified_name, file_path, language,
      start_line, end_line, start_column, end_column, updated_at)
      VALUES (?, 'file', 'fixture', 'fixture', ?, 'typescript', 1, 1, 0, 1, 0)`);
    const putRef = db.prepare(`INSERT INTO unresolved_refs (id, from_node_id, reference_name, reference_kind,
      line, col, file_path, language) VALUES (?, ?, 'missing', ?, 1, 0, ?, 'typescript')`);
    for (const [file, refs] of files) {
      putFile.run(file);
      putNode.run(file, file);
      for (const ref of refs) putRef.run(ref.id, file, ref.phase === 'prerequisite' ? 'imports' : 'calls', file);
    }
    captureBaseFacts(db);
    const producers = new ResolutionProducers(db);
    producers.capturePostExtractReferences();
    let batch = 0;
    for (const phase of phases) {
      const ids = [...files.values()].flat().filter(ref => ref.phase === phase).map(ref => ref.id);
      for (let start = 0; start < ids.length; start += batchSize) {
        producers.recordReferences(phase, batch++, [], ids.slice(start, start + batchSize), new Set());
      }
    }
    for (const [file, refs] of files) {
      for (const ref of refs) {
        producers.dependencies.begin(ref.id, file);
        producers.dependencies.end(true);
      }
    }
    db.exec("UPDATE unresolved_refs SET status = 'failed'");
    producers.seal();
  } finally {
    base.close();
  }
}

function positions(paths: readonly string[]) {
  const byPath = new Map(paths.map((file, index) => [file, index] as const));
  return (file: string) => byPath.get(file);
}

function expectCoordinates(
  order: ReplayReferenceOrder, files: Files, paths: string[], batchSize: number,
) {
  const sourcePosition = positions(paths);
  const byFile = [...files.entries()].reverse().flatMap(([file, refs]) => refs.map((ref, rawOffset) => ({
    ...ref, file, rawOffset, phaseOffset: refs.slice(0, rawOffset).filter(r => r.phase === ref.phase).length,
  })));
  const sorted = byFile.slice().sort((a, b) => sourcePosition(a.file)! - sourcePosition(b.file)! || a.rawOffset - b.rawOffset);
  const byPhase = {
    prerequisite: sorted.filter(ref => ref.phase === 'prerequisite'), dependent: sorted.filter(ref => ref.phase === 'dependent'),
  };
  expect(order.totals).toEqual({ raw: sorted.length, prerequisite: byPhase.prerequisite.length, dependent: byPhase.dependent.length });
  return new Map(byFile.map(ref => {
    const actual = order.coordinate(ref.file, ref);
    const phaseOrdinal = byPhase[ref.phase].indexOf(ref);
    expect(actual).toEqual({
      rawOrdinal: sorted.indexOf(ref) + 1, phaseOrdinal,
      batch: Math.floor(phaseOrdinal / batchSize) + (ref.phase === 'dependent' ? Math.ceil(byPhase.prerequisite.length / batchSize) : 0),
      phaseTotal: byPhase[ref.phase].length,
    });
    return [ref.id, actual] as const;
  }));
}

test('matches a full sort after insertions, deletions, phase changes, moves, and a revert', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-reference-ranks-'));
  const db = createDatabase(':memory:').db;
  try {
    const batchSize = 3;
    const sealed: Files = new Map([
      ['z-first.ts', [dependent(1), prerequisite(2), dependent(3), prerequisite(4)]], ['empty.ts', []],
      ['middle.ts', [prerequisite(5), dependent(6)]], ['later.ts', [dependent(7), prerequisite(8), dependent(9)]],
      ['last.ts', [prerequisite(10), dependent(11)]],
    ]);
    const basePath = path.join(root, 'base.db');
    sealFixture(basePath, sealed, batchSize);
    attachImmutableBase(db, basePath);
    const base = openBaseReferenceOrder(db, batchSize)!;
    const sealedPaths = [...sealed.keys()];
    const stored = db.prepare('SELECT id, file_path FROM base.raw_unresolved_refs ORDER BY id').all();
    expect(stored).toHaveLength(11);
    expect(base.file('empty.ts')).toBeUndefined();
    const initial = createReplayReferenceOrder(base, { sourcePosition: positions(sealedPaths), replacements: new Map() });
    const initialRanks = expectCoordinates(initial, sealed, sealedPaths, batchSize);
    for (const [file, refs] of sealed) {
      for (const [rawOffset, { id, phase }] of refs.entries()) {
        const phaseOffset = refs.slice(0, rawOffset).filter(ref => ref.phase === phase).length;
        expect(base.occurrence(id)).toEqual({ path: file, rawOffset, phase, phaseOffset });
      }
    }
    const flat = [...sealed.values()].flat();
    for (let cut = 1; cut <= flat.length + 1; cut++) {
      const prior = flat.slice(0, cut - 1);
      expect(base.prefix(cut)).toEqual({ raw: prior.length, prerequisite: prior.filter(r => r.phase === 'prerequisite').length,
        dependent: prior.filter(r => r.phase === 'dependent').length });
    }

    const first = new Map(sealed);
    first.delete('middle.ts');
    first.set('new.ts', [prerequisite(90), dependent(91)]);
    first.set('z-first.ts', [prerequisite(101), dependent(102), dependent(103), prerequisite(104), prerequisite(105)]);
    const firstPaths = ['new.ts', 'z-first.ts', 'empty.ts', 'later.ts', 'last.ts'];
    const firstReplacements = new Map(['middle.ts', 'new.ts', 'z-first.ts'].map(file => [file, counts(first.get(file) ?? [])]));
    const firstOrder = createReplayReferenceOrder(base, { sourcePosition: positions(firstPaths), replacements: firstReplacements });
    const firstRanks = expectCoordinates(firstOrder, first, firstPaths, batchSize);
    expect(initialRanks.get(8)).toEqual({ rawOrdinal: 8, phaseOrdinal: 3, batch: 1, phaseTotal: 5 });
    expect(firstRanks.get(8)).toEqual({ rawOrdinal: 9, phaseOrdinal: 4, batch: 1, phaseTotal: 6 });
    expect(initialRanks.get(7)!.batch).toBe(3);
    expect(firstRanks.get(7)!.batch).toBe(3);

    const second = new Map(first);
    second.set('new.ts', [dependent(106)]);
    second.set('empty.ts', [prerequisite(107), prerequisite(108)]);
    second.set('tail.ts', [dependent(109)]);
    const secondPaths = ['later.ts', 'new.ts', 'empty.ts', 'z-first.ts', 'last.ts', 'tail.ts'];
    const secondReplacements = new Map(firstReplacements);
    for (const file of ['new.ts', 'empty.ts', 'later.ts', 'tail.ts']) secondReplacements.set(file, counts(second.get(file)!));
    const secondOrder = createReplayReferenceOrder(base, { sourcePosition: positions(secondPaths), replacements: secondReplacements,
      baseBoundary: file => file === 'empty.ts' ? base.file('last.ts')!.firstRawId : undefined });
    const secondRanks = expectCoordinates(secondOrder, second, secondPaths, batchSize);
    expect(secondRanks.get(8)).toEqual({ rawOrdinal: 2, phaseOrdinal: 0, batch: 0, phaseTotal: 7 });
    expect(secondRanks.get(7)!.batch).toBe(3);
    expect(secondRanks.get(11)!.batch).toBe(4);
    expect(secondRanks.get(102)!.rawOrdinal).toBe(8);
    expect(secondOrder.coordinate('middle.ts', { rawOffset: 0, phase: 'prerequisite', phaseOffset: 0 })).toBeUndefined();

    const reverted = createReplayReferenceOrder(base, { sourcePosition: positions(sealedPaths), replacements: new Map() });
    expect(expectCoordinates(reverted, sealed, sealedPaths, batchSize)).toEqual(initialRanks);
    expect(db.prepare('SELECT id, file_path FROM base.raw_unresolved_refs ORDER BY id').all()).toEqual(stored);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('seeks both phase tails when one phase spans most of the raw order', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-reference-ranks-phase-tail-'));
  const db = createDatabase(':memory:').db;
  try {
    const basePath = path.join(root, 'base.db');
    sealFixture(basePath, new Map([
      ['one.ts', [prerequisite(1)]],
      ['many.ts', Array.from({ length: 29 }, (_, i) => dependent(i + 2))],
      ['last.ts', [dependent(31), prerequisite(32)]],
    ]), 3);
    attachImmutableBase(db, basePath);
    const base = openBaseReferenceOrder(db, 3)!;
    expect(base.prefix(25)).toEqual({ raw: 24, prerequisite: 1, dependent: 23 });
    const order = createReplayReferenceOrder(base, {
      sourcePosition: positions(['one.ts', 'many.ts', 'inserted.ts', 'last.ts']),
      replacements: new Map([['inserted.ts', { raw: 2, prerequisite: 1 }]]),
    });
    expect(order.coordinate('inserted.ts', { rawOffset: 1, phase: 'prerequisite', phaseOffset: 0 }))
      .toEqual({ rawOrdinal: 32, phaseOrdinal: 1, batch: 0, phaseTotal: 3 });
    expect(order.coordinate('last.ts', base.occurrence(32)!))
      .toEqual({ rawOrdinal: 34, phaseOrdinal: 2, batch: 0, phaseTotal: 3 });
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test.each(phases)('handles a zero-reference base and a new checkout with only the %s phase', phase => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-reference-ranks-empty-'));
  const db = createDatabase(':memory:').db;
  try {
    const basePath = path.join(root, 'base.db');
    sealFixture(basePath, new Map([['empty.ts', []]]), 1);
    attachImmutableBase(db, basePath);
    const base = openBaseReferenceOrder(db, 1)!;
    expect(base.totals).toEqual({ raw: 0, prerequisite: 0, dependent: 0 });
    expect(base.prefix(1)).toEqual(base.totals);
    expect(base.occurrence(1)).toBeUndefined();
    const files = new Map([['empty.ts', []], ['new.ts', [{ id: 40, phase }, { id: 41, phase }]]]);
    const paths = [...files.keys()];
    const order = createReplayReferenceOrder(base, { sourcePosition: positions(paths), replacements: new Map([['new.ts', counts(files.get('new.ts')!)]]) });
    const ranks = expectCoordinates(order, files, paths, 1);
    expect(ranks.get(40)).toEqual({ rawOrdinal: 1, phaseOrdinal: 0, batch: 0, phaseTotal: 2 });
    expect(order.coordinate('empty.ts', { rawOffset: 0, phase, phaseOffset: 0 })).toBeUndefined();
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('uses real extraction order for non-BMP paths and a byte-identical Git promotion', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-reference-ranks-git-'));
  const db = createDatabase(':memory:').db;
  try {
    const bmp = '\uE000.ts';
    const nonBmp = '\u{10000}.ts';
    const untracked = 'a-untracked.ts';
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    git('init', '-q');
    for (const [i, file] of [bmp, nonBmp, untracked].entries()) {
      fs.writeFileSync(path.join(root, file), `export function caller${i}() { return missing${i}(); }\n`);
    }
    git('add', '--', nonBmp, bmp);
    const before = scanDirectory(root);
    expect(before).toEqual([bmp, nonBmp, untracked]);
    expect([...before].sort()).toEqual([untracked, nonBmp, bmp]);
    const graph = await CodeGraph.init(root);
    try {
      expect(await graph.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true })).toMatchObject({ success: true, filesIndexed: 3 });
    } finally {
      graph.close();
    }
    attachImmutableBase(db, getDatabasePath(root));
    const base = openBaseReferenceOrder(db, 5000)!;
    expect(base.totals).toEqual({ raw: 3, prerequisite: 0, dependent: 3 });
    const stored = db.prepare('SELECT id, file_path FROM base.raw_unresolved_refs ORDER BY id').all();
    expect(stored).toEqual(before.map((file_path, i) => ({ id: i + 1, file_path })));
    const old = createReplayReferenceOrder(base, { sourcePosition: positions(before), replacements: new Map() });
    git('add', '--', untracked);
    const after = scanDirectory(root);
    expect(after).toEqual([untracked, bmp, nonBmp]);
    const newOrder = createReplayReferenceOrder(base, { sourcePosition: positions(after),
      replacements: new Map([[untracked, { raw: 1, prerequisite: 0 }]]) });
    for (const { id, file_path } of stored) {
      const ref = base.occurrence(id)!;
      expect(old.coordinate(file_path, ref)?.rawOrdinal).toBe(id);
      expect(newOrder.coordinate(file_path, ref)?.rawOrdinal).toBe(after.indexOf(file_path) + 1);
    }
    expect(db.prepare('SELECT id, file_path FROM base.raw_unresolved_refs ORDER BY id').all()).toEqual(stored);

    const basePath = getDatabasePath(root);
    const overlayPath = path.join(root, 'order-overlay.db');
    const original: Files = new Map(before.map((file, i) => [file, [dependent(i + 1)]]));
    const initialPatch = onOrderDatabase(basePath, overlayPath, 'prior_overlay', stage => {
      const coords = bundleCoordinates(stage, bundlePatch(original, original, []), sourcePositions(after), 5000, new Set([untracked]));
      expect(after.map(file => coords.coordinate(original.get(file)![0]!.id).coordinate.rawOrdinal)).toEqual([1, 2, 3]);
      return coords.orderPatch;
    });
    publishOrder(basePath, overlayPath, initialPatch);

    git('rm', '-f', '--', bmp);
    const added = 'b-added.ts';
    fs.writeFileSync(path.join(root, added), 'export function added() { return missingAdded(); }\n');
    git('add', '--', added);
    const next = scanDirectory(root);
    expect(next).toEqual([untracked, added, nonBmp]);
    const edited = new Map(original);
    edited.delete(bmp);
    edited.set(added, [dependent(30)]);
    const withAddDelete = onOrderDatabase(basePath, overlayPath, 'prior_overlay', stage => {
      const coords = bundleCoordinates(stage, bundlePatch(original, edited, [bmp, added]), sourcePositions(next), 5000);
      expect([3, 30, 2].map(id => coords.coordinate(id).coordinate.rawOrdinal)).toEqual([1, 2, 3]);
      expect(() => coords.coordinate(1)).toThrow();
      return coords.orderPatch;
    });
    publishOrder(basePath, overlayPath, withAddDelete);
    onOrderDatabase(basePath, overlayPath, 'main', reopened => {
      const coords = openBundleReferenceOrder(reopened, 5000, 'main')!;
      expect([3, 30, 2].map(id => coords.coordinate(id).coordinate.rawOrdinal)).toEqual([1, 2, 3]);
      expect(() => coords.coordinate(1)).toThrow();
    });
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('seeks and updates a fixed closure as prior overlay file runs grow', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-reference-ranks-growth-'));
  try {
    const batchSize = 3;
    const basePath = path.join(root, 'base.db');
    const base: Files = new Map([
      ['head.ts', [dependent(1)]], ['pivot.ts', [prerequisite(2), dependent(3)]], ['tail.ts', [dependent(4)]],
    ]);
    sealFixture(basePath, base, batchSize);
    const populations: number[] = [];
    for (const population of [13, 97, 521]) {
      const overlayPath = path.join(root, `overlay-${population}.db`);
      const background = Array.from({ length: population }, (_, i) => `noise-${i}.ts`);
      const files = new Map(base);
      background.forEach((file, i) => files.set(file, [dependent(100 + i)]));
      files.set('pivot.ts', [prerequisite(50)]);
      const firstOrder = ['head.ts', ...background, 'pivot.ts', 'tail.ts'];
      const seed = onOrderDatabase(basePath, overlayPath, 'prior_overlay', stage =>
        bundleCoordinates(stage, bundlePatch(base, files, ['pivot.ts', ...background]), sourcePositions(firstOrder), batchSize).orderPatch);
      publishOrder(basePath, overlayPath, seed);
      const work = onOrderDatabase(basePath, overlayPath, 'prior_overlay', stage => {
        const predecessor = openBundleReferenceOrder(stage, batchSize, 'prior_overlay')!;
        populations.push(predecessor.totals.raw);
        expect(predecessor.coordinate(50).coordinate).toEqual({
          rawOrdinal: population + 2, phaseOrdinal: 0, phaseTotal: 1, batch: 0,
        });
        const second = new Map(files);
        second.set('pivot.ts', [dependent(51), prerequisite(52)]);
        const coords = bundleCoordinates(stage, bundlePatch(files, second, ['pivot.ts']), sourcePositions(firstOrder), batchSize);
        expect(coords.coordinate(52).coordinate).toEqual({
          rawOrdinal: population + 3, phaseOrdinal: 0, phaseTotal: 1, batch: 0,
        });
        expect(coords.coordinate(4).coordinate).toEqual({
          rawOrdinal: population + 4, phaseOrdinal: population + 2, phaseTotal: population + 3,
          batch: 1 + Math.floor((population + 2) / batchSize),
        });
        expect(coords.coordinate(100 + population - 1).coordinate.rawOrdinal).toBe(population + 1);
        expect(() => coords.coordinate(50)).toThrow();
        return { second, patch: coords.orderPatch, read: coords.work.indexRowsRead, written: coords.work.indexRowsWritten };
      });
      expect(work.read).toBeGreaterThan(0);
      expect(work.read).toBeLessThanOrEqual(100);
      expect(work.written).toBeGreaterThan(0);
      expect(work.written).toBeLessThanOrEqual(32);
      publishOrder(basePath, overlayPath, work.patch);
      const reverted = onOrderDatabase(basePath, overlayPath, 'prior_overlay', stage => {
        const first = background[0]!;
        const next = new Map(work.second);
        next.delete(first);
        next.set('pivot.ts', [prerequisite(53)]);
        const order = ['head.ts', ...background.slice(1), 'pivot.ts', 'tail.ts'];
        const coords = bundleCoordinates(stage, bundlePatch(work.second, next, [first, 'pivot.ts']), sourcePositions(order), batchSize);
        expect(coords.totals).toEqual({ raw: population + 2, prerequisite: 1, dependent: population + 1 });
        expect(coords.coordinate(53).coordinate.rawOrdinal).toBe(population + 1);
        expect(() => coords.coordinate(100)).toThrow();
        return coords.orderPatch;
      });
      publishOrder(basePath, overlayPath, reverted);
      onOrderDatabase(basePath, overlayPath, 'main', reopened => {
        const coords = openBundleReferenceOrder(reopened, batchSize, 'main')!;
        expect(coords.coordinate(53).coordinate.rawOrdinal).toBe(population + 1);
        expect(coords.coordinate(4).coordinate.rawOrdinal).toBe(population + 2);
      });
    }
    expect(populations).toEqual([16, 100, 524]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
