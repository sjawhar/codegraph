import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { ReferenceResolver } from '../src/resolution';
import { REACT_RENDER_BOUNDARY, REACT_RENDER_PASS, reactRenderEdges } from '../src/resolution/react-render-synthesizer';
import {
  ResolutionDependencyCapture, seekDerivedReadsByLookup, seekDerivedReadsByPartition, writeDerivedReads,
} from '../src/shared/resolution-dependencies';
import { reactRenderSettler } from '../src/shared/scoped-react-render-synthesis';
import type { Node } from '../src/types';

let root: string;
let db: DatabaseConnection;
let queries: QueryBuilder;
const onYield = () => undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-react-render-'));
  db = DatabaseConnection.initialize(path.join(root, 'test.db'));
  queries = new QueryBuilder(db.getDb());
  new ResolutionDependencyCapture(db.getDb());
});

afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function node(id: string, kind: Node['kind'], filePath: string, name = id): Node {
  return { id, kind, filePath, name, qualifiedName: name, language: 'java',
    startLine: 1, endLine: 1, startColumn: 0, endColumn: 0, updatedAt: Date.now() };
}

function context() {
  return new ReferenceResolver(root, queries).getResolutionContext();
}

function contains(source: string, ...targets: string[]) {
  queries.insertEdges(targets.map(target => ({ source, target, kind: 'contains' })));
}

function setState(file: string) {
  fs.writeFileSync(path.join(root, file), 'void update() { this.setState(1); }\n');
}

async function seal() {
  return reactRenderEdges(queries, context(), onYield, 1, partition => writeDerivedReads(db.getDb(), partition.reads));
}

const prior = {
  byLookup: (boundary: string, pass: string, kind: string, key: string) =>
    seekDerivedReadsByLookup(db.getDb(), 'main', boundary, pass, kind, key),
  byPartition: (boundary: string, pass: string, partition: string) =>
    seekDerivedReadsByPartition(db.getDb(), 'main', boundary, pass, partition),
};

/**
 * The settler adapter as the driver calls it: the met partitions are the stored
 * reads the touched addresses meet (the shared lookup, every kind), and the
 * candidates are the settler's own.
 */
async function settle(touched: { kind: string; key: string }[], omit?: (kind: string, key: string) => boolean) {
  const settler = reactRenderSettler(1);
  const change = { changedFiles: touched.filter(({ kind }) => kind === 'source').map(({ key }) => key), changedNodes: [], touched };
  const met = new Set<string>();
  for (const { kind, key } of touched) {
    if (omit?.(kind, key)) continue;
    for (const read of prior.byLookup(REACT_RENDER_BOUNDARY, REACT_RENDER_PASS, kind, key)) if (read.partition) met.add(read.partition);
  }
  const ctx = context();
  return settler.settle({
    queries, context: ctx, prior, seekProposals: () => [], change, languages: { previous: new Set(), next: new Set() },
    met: new Map(met.size ? [[REACT_RENDER_BOUNDARY, met]] : []), candidates: new Set(settler.candidates(change, queries, ctx)), onYield,
  });
}

it('gives the later class its next sibling when the earlier class takes a shared pair', async () => {
  queries.insertNodes([
    node('a-late', 'class', 'z-owner.java'), node('z-early', 'class', 'a-owner.java'),
    node('render', 'method', 'view.java'), node('z-render', 'method', 'other.java', 'render'),
    node('a', 'method', 'first.java'), node('b', 'method', 'second.java'), node('c', 'method', 'third.java'),
  ]);
  contains('a-late', 'z-render', 'render', 'c', 'b');
  contains('z-early', 'z-render', 'b', 'render', 'a');
  setState('first.java');
  setState('second.java');
  setState('third.java');
  expect((await seal()).map(({ source, target }) => [source, target])).toEqual([['a', 'render'], ['b', 'render']]);

  fs.writeFileSync(path.join(root, 'first.java'), 'void update() {}\n');
  const result = await settle([{ kind: 'source', key: 'first.java' }]);
  expect(result.proposalReplacements.map(({ partition, proposals }) => [partition,
    proposals.map(({ edge }) => [edge.source, edge.target]),
  ])).toEqual([['z-early', [['b', 'render']]], ['a-late', [['c', 'render']]]]);
  expect(result.registryUpdates.find(pair => pair.source === 'a')?.proposals).toEqual([]);
  expect((await reactRenderEdges(queries, context(), onYield, 1)).map(edge => edge.source)).toEqual(['b', 'c']);
});

it('retains a missing sibling source for a render class with no proposals', async () => {
  queries.insertNodes([
    node('owner', 'class', 'view.java'), node('render', 'method', 'view.java'),
    node('update', 'method', 'missing.java'),
  ]);
  contains('owner', 'render', 'update');
  expect(await seal()).toEqual([]);
  expect([...seekDerivedReadsByLookup(db.getDb(), 'main', REACT_RENDER_BOUNDARY, REACT_RENDER_PASS,
    'source', 'missing.java')]).toMatchObject([{ partition: 'owner', empty: true }]);
  setState('missing.java');

  const touched = [{ kind: 'source', key: 'missing.java' }];
  const omitted = await settle(touched, (kind, key) => kind === 'source' && key === 'missing.java');
  expect(omitted.registryUpdates).toEqual([]);
  const result = await settle(touched);
  expect(result.registryUpdates).toMatchObject([{
    source: 'update', target: 'render', proposals: [{ edge: {
      line: 1, provenance: 'heuristic',
      metadata: { synthesizedBy: 'react-render', via: 'setState', registeredAt: 'view.java:1' },
    } }],
  }]);
});

it('discovers the first render in a previously absent class partition when its contains edge appears', async () => {
  queries.insertNodes([
    node('owner', 'class', 'view.java'), node('render', 'method', 'view.java'),
    node('update', 'method', 'update.java'),
  ]);
  contains('owner', 'update');
  setState('update.java');
  expect(await seal()).toEqual([]);

  contains('owner', 'render');
  const result = await settle([{ kind: 'outgoing', key: JSON.stringify(['owner', 'contains']) }]);
  expect(result.registryUpdates).toMatchObject([{ source: 'update', target: 'render' }]);
});
