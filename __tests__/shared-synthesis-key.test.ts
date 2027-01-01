/**
 * The `synthesis-key` read kind (INFRA-6812 R9, ruling 216; c4 `key-contract.md`).
 *
 * - The touch code: `bundleSynthesisInputs` addresses every key that
 *   `touchedSynthesisKeys` gives for the change's old and new rows and its paths,
 *   for every family of `SYNTHESIS_KEY_FAMILIES` (enumerated at run time).
 * - A stored `synthesis-key` read meets the partition whose key the edit touches
 *   through the shared activity code, and no other partition.
 * - The reader helper `lookUpSynthesisKeys` posts its keys in the active partition
 *   and runs the look-up with no read recorded (an unmapped range query included).
 * - `getNodesOfKindInPathRange` answers one kind in a path range, in
 *   `getNodesByKind` order.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect } from 'vitest';
import { QueryBuilder } from '../src/db/queries';
import { DatabaseConnection } from '../src/db';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import { svelteResolver } from '../src/resolution/frameworks/svelte';
import { SYNTH_PASS_BOUNDARY } from '../src/resolution/synthesis-pass-evaluators';
import { captureQueries, UncapturedQueryError } from '../src/resolution/synthesis-queries';
import { SynthesisReads } from '../src/resolution/synthesis-reads';
import { ROUTE_PREFIX_FAMILY, routePrefixKey } from '../src/resolution/tail-synthesis/route-prefix-keys';
import {
  lookUpSynthesisKeys, SYNTHESIS_KEY_FAMILIES, SYNTHESIS_KEY_KIND, synthesisKey, touchedSynthesisKeys,
} from '../src/resolution/tail-synthesis/synthesis-keys';
import type { ResolutionContext } from '../src/resolution/types';
import type { BundleSettlement } from '../src/shared/replay-bundle-settlement';
import type { DependencySelection } from '../src/shared/replay-dependency-selection';
import { DEPENDENCY_POST_EXTRACT_NODES } from '../src/shared/replay-dependency-stage';
import { publishDerivedPartitions } from '../src/shared/replay-derived-dependencies';
import { ResolutionDependencyCapture, writeDerivedReads, type DerivedRead } from '../src/shared/resolution-dependencies';
import { bundleSynthesisInputs } from '../src/shared/replay-synthesis-inputs';
import { metSynthesisPartitions, synthesisActivityReads, touchedByKind } from '../src/shared/scoped-synthesis';
import type { Node } from '../src/types';
import { expectedRedTableTest, expectedRedTest } from './expected-red';

const RED = {
  'the touch code addresses every synthesis-key key of the old and new rows and the paths':
    { pr: 'c4', reason: /the synthesis-key lookups of the change/ },
  'a stored synthesis-key read meets its partition when the edit touches its key, and no other':
    { pr: 'c4', reason: /the edit meets the touched partition/ },
  'lookUpSynthesisKeys posts its keys in the active partition and records no read of the look-up':
    { pr: 'c4', reason: /lookUpSynthesisKeys\W* is not a function/ },
  'getNodesOfKindInPathRange answers one kind in a path range, in getNodesByKind order':
    { pr: 'c4', reason: /getNodesOfKindInPathRange is not a function/ },
};
const test = expectedRedTest(RED);
expectedRedTableTest(RED);

const LINK = 'svelteKitLinkEdges';
/** The route row `frameworks/svelte.ts` emits for a page file. */
const routeRow = (file: string): Node => {
  const rows = svelteResolver.extract!(file, '').nodes.filter(node => node.kind === 'route');
  expect(rows, `one route row for ${file}`).toHaveLength(1);
  return rows[0]!;
};
const fileRow = (db: SqliteDatabase, file: string) => db.prepare(
  `INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at, node_count)
   VALUES (?, 'h', 'svelte', 0, 0, 0, 1)`).run(file);

const REMOVED = 'src/routes/about/+page.svelte';
const ADDED = 'src/routes/blog/[slug]/+page.svelte';
const OTHER_ROOT = 'apps/web/src/routes/x/+page.svelte';

let root: string;
let main: DatabaseConnection;
let db: SqliteDatabase;
let stored: { a: string; b: string };

/**
 * Base: the page REMOVED (its route row) and the stored reads of LINK: partition a
 * read a key the added page touches, b one under another app root. Next: the
 * page ADDED. The edit changes both files.
 */
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-synthesis-key-'));
  const touchedByAdded = touchedSynthesisKeys([routeRow(ADDED)], []).filter(key => key.startsWith(LINK + '\u001f'));
  stored = {
    a: touchedByAdded[0] ?? '',
    b: synthesisKey(LINK, routePrefixKey(['address', 'apps/web/', '/x'])),
  };
  const connections = ['base', 'prior', 'next'].map(name => DatabaseConnection.initialize(path.join(root, `${name}.db`)));
  const [base, prior, next] = connections.map(connection => connection.getDb()) as [SqliteDatabase, SqliteDatabase, SqliteDatabase];
  try {
    fileRow(base, REMOVED);
    new QueryBuilder(base).insertNode(routeRow(REMOVED));
    const seal = new ResolutionDependencyCapture(base);
    const read = (partition: string, lookupKey: string): DerivedRead => ({
      boundary: SYNTH_PASS_BOUNDARY, pass: LINK, partition, lookupKind: SYNTHESIS_KEY_KIND, lookupKey, empty: false,
    });
    writeDerivedReads(base, [read('a', stored.a), read('b', stored.b)]);
    seal.seal();
    // The prior overlay holds no derived read; its posting tables exist, as a sync's overlay's do.
    const sealPrior = new ResolutionDependencyCapture(prior);
    publishDerivedPartitions(prior, []);
    sealPrior.seal();
    prior.exec('CREATE TABLE IF NOT EXISTS mask_node (node_id TEXT PRIMARY KEY)');
    prior.exec('CREATE TABLE IF NOT EXISTS mask_path (path TEXT PRIMARY KEY)');
    for (const file of [ADDED, OTHER_ROOT]) {
      fileRow(next, file);
      new QueryBuilder(next).insertNode(routeRow(file));
    }
  } finally {
    for (const connection of connections) connection.close();
  }
  main = DatabaseConnection.initialize(':memory:');
  db = main.getDb();
  db.prepare('ATTACH DATABASE ? AS base').run(path.join(root, 'base.db'));
  db.prepare('ATTACH DATABASE ? AS prior_overlay').run(path.join(root, 'prior.db'));
  db.prepare('ATTACH DATABASE ? AS next').run(path.join(root, 'next.db'));
  db.exec('CREATE TEMP TABLE nodes AS SELECT * FROM base.nodes WHERE 0');
  db.exec('CREATE TEMP TABLE files AS SELECT * FROM base.files WHERE 0');
  db.exec(`CREATE TEMP TABLE ${DEPENDENCY_POST_EXTRACT_NODES} (id TEXT PRIMARY KEY)`);
  db.prepare('INSERT INTO temp.nodes SELECT * FROM next.nodes WHERE file_path = ?').run(ADDED);
  db.prepare('INSERT INTO temp.files SELECT * FROM next.files WHERE path = ?').run(ADDED);
});

afterEach(() => {
  main.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const inputs = () => {
  const bundle = {
    selected: [], bundles: { withdrawn: [] }, synthesisInputs: () => ({ changedLookups: [], competingPairs: [] }),
  } as unknown as BundleSettlement;
  const selection = { changedNodes: [], changedLookups: [] } as unknown as DependencySelection;
  return bundleSynthesisInputs(db, bundle, selection, new Set([REMOVED, ADDED]), []);
};

test('every key family names a synthesis pass and touches through a row or a path', () => {
  const passes = new Set(SYNTH_PASSES.map(pass => pass.name));
  expect(SYNTHESIS_KEY_FAMILIES.length, 'the registry holds no family').toBeGreaterThan(0);
  expect(SYNTHESIS_KEY_FAMILIES.filter(family => !passes.has(family.pass) || !(family.touchedByRow || family.touchedByPath))
    .map(family => `${family.pass} ${family.family}`)).toEqual([]);
});

test('the touch code addresses every synthesis-key key of the old and new rows and the paths', () => {
  const result = inputs();
  const changedIds = [...new Set(result.changedNodes.map(node => node.id))].sort();
  expect(changedIds, 'the changed rows').toEqual([routeRow(ADDED).id, routeRow(REMOVED).id].sort());
  const expected = touchedSynthesisKeys(result.changedNodes, [REMOVED, ADDED]);
  // Each changed route row touches keys of every route-prefix family: no empty enumeration.
  for (const node of result.changedNodes) {
    for (const family of SYNTHESIS_KEY_FAMILIES.filter(f => f.family === ROUTE_PREFIX_FAMILY)) {
      expect(touchedSynthesisKeys([node], []).some(key => key.startsWith(`${family.pass}\u001f${ROUTE_PREFIX_FAMILY}:`)),
        `${node.id} touches ${family.pass}`).toBe(true);
    }
  }
  const actual = result.changedLookups.filter(lookup => lookup.kind === SYNTHESIS_KEY_KIND).map(lookup => lookup.key);
  expect([...new Set(actual)].sort(), 'the synthesis-key lookups of the change').toEqual([...new Set(expected)].sort());
});

test('a stored synthesis-key read meets its partition when the edit touches its key, and no other', () => {
  expect(stored.a, 'the added page touches a key of the link pass').not.toBe('');
  const touched = inputs().changedLookups;
  expect(touched.some(lookup => lookup.kind === SYNTHESIS_KEY_KIND && lookup.key === stored.b), 'b is touched').toBe(false);
  const { met, partitions } = metSynthesisPartitions(synthesisActivityReads(db), { pass: LINK, boundary: SYNTH_PASS_BOUNDARY },
    touchedByKind(touched));
  expect({ met, partitions: [...partitions].sort() }, 'the edit meets the touched partition').toEqual({ met: true, partitions: ['a'] });
});

/** A graph of its own (the test database's temp tables would hide its main ones) with the route rows of ADDED and OTHER_ROOT. */
function routeGraph<T>(run: (queries: QueryBuilder) => T): T {
  const connection = DatabaseConnection.initialize(path.join(root, 'routes.db'));
  try {
    const queries = new QueryBuilder(connection.getDb());
    for (const file of [ADDED, OTHER_ROOT]) {
      fileRow(connection.getDb(), file);
      queries.insertNode(routeRow(file));
    }
    return run(queries);
  } finally {
    connection.close();
  }
}

test('lookUpSynthesisKeys posts its keys in the active partition and records no read of the look-up', () => routeGraph(queries => {
  const reads = new SynthesisReads(SYNTH_PASS_BOUNDARY, LINK);
  const view = { reads, ctx: {} as ResolutionContext, queries: captureQueries(queries, reads) };
  const range = ['route', 'src/', 'src/\uffff'] as const;
  const found = reads.inPartition('p', () => lookUpSynthesisKeys(view, LINK, ['k1', 'k2'],
    q => q.getNodesOfKindInPathRange(...range)));
  expect(found.map(node => node.filePath)).toEqual([ADDED]);
  expect(reads.reads('p').map(read => [read.lookupKind, read.lookupKey]))
    .toEqual([[SYNTHESIS_KEY_KIND, synthesisKey(LINK, 'k1')], [SYNTHESIS_KEY_KIND, synthesisKey(LINK, 'k2')]]);
  // Control: the range query has no read key, so outside the helper it fails while reads are recorded.
  expect(() => reads.inPartition('q', () => view.queries.getNodesOfKindInPathRange(...range))).toThrow(UncapturedQueryError);
}));

test('getNodesOfKindInPathRange answers one kind in a path range, in getNodesByKind order', () => routeGraph(queries => {
  queries.insertNode({ ...routeRow(ADDED), id: 'not-a-route', kind: 'function', name: 'f', qualifiedName: `${ADDED}::f` });
  const inRange = (from: string, to: string) => queries.getNodesByKind('route')
    .filter(node => node.filePath >= from && node.filePath < to).map(node => node.id);
  for (const [from, to] of [['src/', 'src/\uffff'], ['apps/', 'apps/\uffff'], ['', '\uffff']] as const) {
    expect(queries.getNodesOfKindInPathRange('route', from, to).map(node => node.id), `${from}..`).toEqual(inRange(from, to));
  }
  // The ranges differ: the query does not answer the whole kind.
  expect(inRange('src/', 'src/\uffff')).toHaveLength(1);
  expect(inRange('', '\uffff')).toHaveLength(2);
}));
