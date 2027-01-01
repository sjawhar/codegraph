import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { synthPassEvaluators, type SynthesisProposalEmit } from '../src/resolution/synthesis-pass-evaluators';
import { captureQueries } from '../src/resolution/synthesis-queries';
import { SynthesisReads } from '../src/resolution/synthesis-reads';
import {
  FIELD_CHANNEL_BOUNDARY, FIELD_CHANNEL_PASS, fieldChannelEdges, fieldChannelFile,
} from '../src/resolution/field-channel-synthesizer';
import { attachImmutableBase } from '../src/shared/attachment';
import { priorDerivedReads } from '../src/shared/replay-derived-dependencies';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { synthesisSelection } from '../src/shared/scoped-synthesis';

const store = `export class Store {
  handlers = new Set<Function>();
  subscribe(cb: Function) { this.handlers.add(cb); }
  emit() { this.handlers.forEach(h => h()); }
}
`;
const wire = `import { Store } from './store';
export class Wire {
  store = new Store();
  wire() { this.store.subscribe(this.handle); }
  handle() {}
}
`;

function fieldCalls(graph: CodeGraph) {
  return graph['db'].getDb().prepare(`SELECT source, target, line, metadata FROM edges
    WHERE json_extract(metadata, '$.synthesizedBy') = 'callback' ORDER BY id`).all();
}

it('the fieldEdges partitioner re-runs an unchanged field channel whose incoming call appears', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-field-channel-'));
  const before = path.join(root, 'before');
  const after = path.join(root, 'after');
  const stage = createDatabase(':memory:').db;
  let base: CodeGraph | undefined;
  let fresh: CodeGraph | undefined;
  try {
    for (const checkout of [before, after]) {
      fs.mkdirSync(checkout);
      fs.writeFileSync(path.join(checkout, 'store.ts'), store);
      fs.writeFileSync(path.join(checkout, 'stable-store.ts'), store.replace('class Store', 'class StableStore'));
      fs.writeFileSync(path.join(checkout, 'stable-wire.ts'), wire.replaceAll('Store', 'StableStore')
        .replace('./store', './stable-store').replace('class Wire', 'class StableWire'));
      fs.writeFileSync(path.join(checkout, 'background.go'), 'package main\nfunc dispatch() {}\n');
      fs.writeFileSync(path.join(checkout, 'settings.yaml'), 'enabled: false\n');
    }
    fs.writeFileSync(path.join(before, 'wire.ts'), wire.replace('this.store.subscribe(this.handle);', ''));
    fs.writeFileSync(path.join(after, 'wire.ts'), wire);
    fs.writeFileSync(path.join(after, 'background.go'), 'package main\nfunc dispatch() { println(1) }\n');
    fs.writeFileSync(path.join(after, 'settings.yaml'), 'enabled: true\n');

    base = await CodeGraph.init(before, { silent: true });
    expect(await base.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true }))
      .toMatchObject({ success: true, filesErrored: 0 });
    const retained = fieldCalls(base);
    expect(retained).toHaveLength(1);
    expect(JSON.parse(retained[0]!.metadata).registeredAt).toBe('stable-wire.ts:4');
    base.close();
    base = undefined;

    fresh = await CodeGraph.init(after, { silent: true });
    expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
    const full = fieldCalls(fresh);
    expect(full).toHaveLength(2);
    expect(full).toEqual(expect.arrayContaining(retained));
    const expected = full.filter(row => JSON.parse(row.metadata).registeredAt === 'wire.ts:4');
    expect(expected).toHaveLength(1);
    expect(JSON.parse(expected[0]!.metadata)).toEqual({
      synthesizedBy: 'callback', via: 'subscribe', field: 'handlers', registeredAt: 'wire.ts:4',
    });

    attachImmutableBase(stage, getDatabasePath(before));
    new ResolutionDependencyCapture(stage).seal();
    const priorReads = priorDerivedReads(stage, 'main');
    const queries = fresh['queries'];
    const context = fresh['resolver'].getResolutionContext();
    const registrar = queries.getNodesByName('subscribe').find(node => node.qualifiedName === 'Store::subscribe')!;
    const key = JSON.stringify([registrar.id, 'calls']);
    const members = [...priorReads.byPartition(FIELD_CHANNEL_BOUNDARY, FIELD_CHANNEL_PASS, 'store.ts')]
      .filter(row => row.lookupKind === 'candidate').map(row => JSON.parse(row.lookupKey));
    expect(members).toEqual(expect.arrayContaining([
      ['registrar', registrar.id, 'handlers'], ['dispatcher', expected[0]!.source, 'handlers'],
    ]));
    expect([...priorReads.byLookup(FIELD_CHANNEL_BOUNDARY, FIELD_CHANNEL_PASS, 'incoming', key)])
      .toMatchObject([{ partition: 'store.ts', empty: true }]);
    // The shared lookup meets store.ts through its stored incoming-call read; the
    // partitioner's candidates add no file: wire.ts holds no registrar or dispatcher.
    const evaluator = synthPassEvaluators().find(candidate => candidate.pass === FIELD_CHANNEL_PASS)!;
    const partitioner = evaluator.partitioner!;
    const viewOf = () => {
      const reads = new SynthesisReads(evaluator.boundary, evaluator.pass);
      return { reads, ctx: reads.context(context), queries: captureQueries(queries, reads) };
    };
    const change = {
      changedFiles: ['wire.ts'], changedNodes: [],
      touched: [{ kind: 'source', key: 'wire.ts' }, { kind: 'incoming', key }],
    };
    expect([...partitioner.candidates(change, viewOf())]).toEqual([]);
    const view = viewOf();
    const emits: SynthesisProposalEmit[] = [];
    await partitioner.evaluate(synthesisSelection(priorReads, evaluator, ['store.ts'], change), view, emit => { emits.push(emit); },
      () => undefined);
    const caller = queries.getNodesByName('wire').find(node => node.qualifiedName === 'Wire::wire')!;
    expect(view.reads.reads('store.ts')).toEqual(expect.arrayContaining([
      expect.objectContaining({ lookupKind: 'source', lookupKey: 'wire.ts', empty: false }),
      expect.objectContaining({ lookupKind: 'caller-line', lookupKey: '["wire.ts",4]', empty: false }),
      expect.objectContaining({ lookupKind: 'outgoing', lookupKey: JSON.stringify([caller.id, 'references']), empty: false }),
      expect.objectContaining({ lookupKind: 'function-reference', lookupKey: JSON.stringify([caller.id, 4, 'this.handle']), empty: false }),
    ]));
    expect(emits.map(({ edge }) => ({
      source: edge.source, target: edge.target, line: edge.line, metadata: JSON.stringify(edge.metadata),
    }))).toEqual(expected);
    expect(emits.every(emit => emit.ordered && emit.order?.partition === 'store.ts')).toBe(true);

    // An unrelated edit: the Go dispatch function has a dispatcher name, so its file is a
    // candidate, but it dispatches no field: the evaluation emits and reads nothing.
    const unrelated = { changedFiles: ['background.go', 'settings.yaml'], changedNodes: [],
      touched: [{ kind: 'source', key: 'background.go' }, { kind: 'graph-file', key: 'settings.yaml' }] };
    const named = [...partitioner.candidates(unrelated, viewOf())];
    expect(named).toEqual(['background.go']);
    const quiet = viewOf();
    const none: SynthesisProposalEmit[] = [];
    await partitioner.evaluate(synthesisSelection(priorReads, evaluator, named, unrelated), quiet, emit => { none.push(emit); }, () => undefined);
    expect(none).toEqual([]);
    expect(quiet.reads.reads('background.go')).toEqual([]);
  } finally {
    base?.close();
    fresh?.close();
    stage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('keeps the first registrar at a duplicate pair and checks the cap between incoming calls', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-field-channel-cap-'));
  let graph: CodeGraph | undefined;
  try {
    fs.writeFileSync(path.join(root, 'store.ts'), store.replace('\n}\n', `
  notify() { this.handlers.forEach(h => h()); }
  trigger() { this.handlers.forEach(h => h()); }
  register(cb: Function) { this.handlers.add(cb); }
}
`));
    const handlers = Array.from({ length: 15 }, (_, i) => `  handler${i}() {}`);
    const calls = Array.from({ length: 15 }, (_, i) => `    this.store.subscribe(this.handler${i});`);
    // A separate caller keeps the repeated handler names visible as function references.
    fs.writeFileSync(path.join(root, 'wire.ts'), `import { Store } from './store';
export class Wire {
  store = new Store();
  wire() {
${calls.join('\n')}
  }
  wireLater() {
    this.store.register(this.handler0);
    this.store.register(this.handler14);
  }
${handlers.join('\n')}
}
`);
    graph = await CodeGraph.init(root, { silent: true });
    expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
    const queries = graph['queries'];
    const context = graph['resolver'].getResolutionContext();
    const edges = await fieldChannelEdges(queries, context, () => undefined);
    const keyed = await fieldChannelFile(queries, context, 'store.ts', () => undefined);
    expect(keyed?.proposals.map(({ edge }) => edge)).toEqual(edges);
    expect(edges).toHaveLength(45);
    const describe = (edge: typeof edges[number]) => [graph!.getNode(edge.source)?.name,
      graph!.getNode(edge.target)?.name, edge.metadata?.via, edge.metadata?.registeredAt];
    expect(edges.slice(0, 3).map(describe)).toEqual([
      ['emit', 'handler0', 'subscribe', 'wire.ts:5'],
      ['notify', 'handler0', 'subscribe', 'wire.ts:5'],
      ['trigger', 'handler0', 'subscribe', 'wire.ts:5'],
    ]);
    expect(edges.slice(39).map(describe)).toEqual([
      ['emit', 'handler13', 'subscribe', 'wire.ts:18'],
      ['notify', 'handler13', 'subscribe', 'wire.ts:18'],
      ['trigger', 'handler13', 'subscribe', 'wire.ts:18'],
      ['emit', 'handler14', 'register', 'wire.ts:23'],
      ['notify', 'handler14', 'register', 'wire.ts:23'],
      ['trigger', 'handler14', 'register', 'wire.ts:23'],
    ]);
  } finally {
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
