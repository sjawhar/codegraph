import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import {
  VUEX_COLLECTION_BOUNDARY, VUEX_COLLECTION_LOOKUP, VUEX_DISPATCH_BOUNDARY, VUEX_DISPATCH_PASS,
  vuexCollectionClaimKind,
} from '../src/resolution/vuex-dispatch-synthesizer';
import { attachImmutableBase } from '../src/shared/attachment';
import { priorDerivedReads } from '../src/shared/replay-derived-dependencies';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { planScopedVuexDispatchSynthesis } from '../src/shared/scoped-vuex-dispatch-synthesis';

it.each([false, true])('selects an unchanged caller when a collection lookup changes (shadowing claim: %s)', async shadowed => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-vuex-dispatch-'));
  const before = path.join(root, 'before');
  const after = path.join(root, 'after');
  const stage = createDatabase(':memory:').db;
  let base: CodeGraph | undefined;
  let fresh: CodeGraph | undefined;
  try {
    const caller = 'export function onTouch(at) {\n  return dispatch("touchStart", at);\n}\n';
    const collection = 'export default {\n  touchStart(context, at) { return at; },\n};\n';
    const actions = "import actions from './collection';\nexport const store = createStore({ actions });\n";
    const getters = "import getters from './collection';\nexport const store = createStore({ getters });\n";
    for (const checkout of [before, after]) {
      fs.mkdirSync(checkout);
      fs.writeFileSync(path.join(checkout, 'caller.js'), caller);
      fs.writeFileSync(path.join(checkout, 'collection.js'), collection);
    }
    if (shadowed) {
      fs.writeFileSync(path.join(before, 'a-store.js'), getters);
      fs.writeFileSync(path.join(before, 'z-store.js'), actions);
    }
    fs.writeFileSync(path.join(after, 'z-store.js'), actions);

    const vuexCalls = `SELECT s.name AS caller, t.name AS handler, t.file_path AS target_file,
      e.source, e.target, e.line, e.metadata FROM edges e
      JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE json_extract(e.metadata, '$.synthesizedBy') = 'vuex-dispatch'`;
    base = await CodeGraph.init(before, { silent: true });
    expect(await base.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true }))
      .toMatchObject({ success: true, filesErrored: 0 });
    expect(base['db'].getDb().prepare(vuexCalls).all()).toEqual([]);
    base.close();
    base = undefined;

    fresh = await CodeGraph.init(after, { silent: true });
    expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
    const calls = fresh['db'].getDb().prepare(vuexCalls).all();
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    const metadata = { synthesizedBy: 'vuex-dispatch', via: 'touchStart', registeredAt: 'caller.js:2' };
    expect(call).toMatchObject({ caller: 'onTouch', handler: 'touchStart', target_file: 'collection.js', line: 2 });
    expect(JSON.parse(call.metadata)).toEqual(metadata);

    attachImmutableBase(stage, getDatabasePath(before));
    new ResolutionDependencyCapture(stage).seal();
    const priorReads = priorDerivedReads(stage, 'main');
    expect([...priorReads.byLookup(VUEX_DISPATCH_BOUNDARY, VUEX_DISPATCH_PASS, VUEX_COLLECTION_LOOKUP, 'collection.js')])
      .toMatchObject([{ partition: 'caller.js', empty: !shadowed }]);
    expect([...priorReads.byLookup(VUEX_COLLECTION_BOUNDARY, VUEX_DISPATCH_PASS,
      vuexCollectionClaimKind('actions'), 'collection.js')].map(row => row.partition))
      .toEqual(shadowed ? ['z-store.js'] : []);

    const context = fresh['resolver'].getResolutionContext();
    const input = {
      queries: fresh['queries'],
      context: { ...context, getAllFiles() { throw new Error('Vuex replay enumerated the file inventory'); } },
      changedFiles: [shadowed ? 'a-store.js' : 'z-store.js'],
      changedLookups: [],
      activePasses: new Set([VUEX_DISPATCH_PASS]),
      previousVuexActive: true,
      vuexActive: true,
      onYield: () => undefined,
    };
    const omitted = await planScopedVuexDispatchSynthesis({
      ...input,
      priorReads: {
        ...priorReads,
        *byLookup(boundary, pass, kind, key) {
          for (const row of priorReads.byLookup(boundary, pass, kind, key)) {
            if (boundary === VUEX_DISPATCH_BOUNDARY && kind === VUEX_COLLECTION_LOOKUP &&
                key === 'collection.js' && row.partition === 'caller.js') continue;
            yield row;
          }
        },
      },
    });
    expect(omitted.registryUpdates).toEqual([]);
    const scoped = await planScopedVuexDispatchSynthesis({ ...input, priorReads });
    expect(scoped.settledPasses).toEqual([VUEX_DISPATCH_PASS]);
    expect(scoped.registryUpdates).toEqual([{
      source: call.source,
      target: call.target,
      pass: VUEX_DISPATCH_PASS,
      proposals: [{
        pass: VUEX_DISPATCH_PASS,
        ordinal: 0,
        edge: { source: call.source, target: call.target, line: 2, kind: 'calls', provenance: 'heuristic', metadata },
        order: { partition: 'caller.js', file: 'caller.js', offset: 0, ordinal: 0 },
      }],
    }]);

    const unrelated = await planScopedVuexDispatchSynthesis({
      ...input,
      context: {
        ...input.context,
        readFile(file) { throw new Error(`Vuex replay read unrelated source ${file}`); },
        fileExists(file) { throw new Error(`Vuex replay probed unrelated path ${file}`); },
      },
      priorReads,
      changedFiles: ['tools/unrelated.go', 'config/unrelated.yaml'],
      changedLookups: [
        { kind: 'source', key: 'tools/unrelated.go' },
        { kind: 'path-exists', key: 'tools/unrelated.go' },
        { kind: 'name', key: 'unrelated' },
        { kind: 'source', key: 'config/unrelated.yaml' },
        { kind: 'path-exists', key: 'config/unrelated.yaml' },
      ],
    });
    expect(unrelated.settledPasses).toEqual([VUEX_DISPATCH_PASS]);
    expect(unrelated.derivedPartitions).toEqual([]);
    expect(unrelated.registryUpdates).toEqual([]);
  } finally {
    base?.close();
    fresh?.close();
    stage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
