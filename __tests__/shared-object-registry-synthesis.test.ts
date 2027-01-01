import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import {
  OBJECT_REGISTRY_BOUNDARY, OBJECT_REGISTRY_PASS,
} from '../src/resolution/object-registry-synthesizer';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import { synthPassEvaluators } from '../src/resolution/synthesis-pass-evaluators';
import { attachImmutableBase } from '../src/shared/attachment';
import { priorDerivedReads, publishDerivedPartitions } from '../src/shared/replay-derived-dependencies';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { activeSynthesisPasses, settleSynthesisPartitioners, synthesisActivityReads } from '../src/shared/scoped-synthesis';
import { openSynthesisProposalReceipt } from '../src/shared/synthesis-proposals';

it('the registry driver revisits an unchanged registry with no prior edges when a handler name becomes callable', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-object-registry-'));
  const before = path.join(root, 'before');
  const after = path.join(root, 'after');
  const stage = createDatabase(':memory:').db;
  let base: CodeGraph | undefined;
  let fresh: CodeGraph | undefined;
  try {
    const registry = `const handlers = { late: LateHandler, other: OtherHandler };
export function dispatch(key: string) {
  return handlers[key]();
}
`;
    for (const checkout of [before, after]) {
      fs.mkdirSync(checkout);
      fs.writeFileSync(path.join(checkout, 'registry.ts'), registry);
    }
    fs.writeFileSync(path.join(after, 'handler.ts'), 'export function LateHandler() {}\n');

    const registryCalls = `SELECT source, target, line, metadata FROM edges
      WHERE json_extract(metadata, '$.synthesizedBy') = 'object-registry'`;
    base = await CodeGraph.init(before, { silent: true });
    expect(await base.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true }))
      .toMatchObject({ success: true, filesErrored: 0 });
    expect(base['db'].getDb().prepare(registryCalls).all()).toEqual([]);
    base.close();
    base = undefined;

    fresh = await CodeGraph.init(after, { silent: true });
    expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
    const calls = fresh['db'].getDb().prepare(registryCalls).all();
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.line).toBe(3);
    expect(JSON.parse(call.metadata)).toEqual({ synthesizedBy: 'object-registry', via: 'LateHandler', registeredAt: 'registry.ts:1' });

    attachImmutableBase(stage, getDatabasePath(before));
    // An empty prior overlay, as the first sync after the base has.
    const overlay = createDatabase(path.join(root, 'prior-overlay.db')).db;
    const seal = new ResolutionDependencyCapture(overlay);
    publishDerivedPartitions(overlay, [{ boundary: 'unrelated', pass: 'unrelated', partition: 'x', reads: [] }]);
    seal.seal();
    overlay.close();
    stage.prepare('ATTACH DATABASE ? AS prior_overlay').run(path.join(root, 'prior-overlay.db'));
    const priorReads = priorDerivedReads(stage);
    expect([...priorReads.byLookup(OBJECT_REGISTRY_BOUNDARY, OBJECT_REGISTRY_PASS, 'name', 'LateHandler')])
      .toMatchObject([{ partition: 'registry.ts', empty: true }]);
    const receipt = openSynthesisProposalReceipt(stage, SYNTH_PASSES.map(({ name }) => name));
    expect(receipt, 'the base opens its synthesis receipt').toBeDefined();
    // The registry driver settles registryEdges: the shared lookup meets registry.ts's
    // missed handler name, and handler.ts, a changed registry file, is a candidate.
    const settle = async (touched: { kind: string; key: string }[]) => {
      const change = { changedFiles: ['handler.ts'], changedNodes: [], touched };
      const activity = activeSynthesisPasses(synthesisActivityReads(stage, priorReads), priorReads, change,
        { previous: new Set(['typescript']), next: new Set(['typescript']) });
      return settleSynthesisPartitioners({
        queries: fresh!['queries'], context: fresh!['resolver'].getResolutionContext(), prior: priorReads,
        seekProposals: receipt!.seek, change, activity, onYield: () => undefined,
      }, synthPassEvaluators());
    };
    // Without the name lookup only handler.ts is evaluated, and no pair changes.
    const omitted = await settle([{ kind: 'source', key: 'handler.ts' }]);
    expect(omitted.work[OBJECT_REGISTRY_PASS]?.partitionsEvaluated).toEqual(['handler.ts']);
    expect(omitted.registryUpdates.filter(({ pass }) => pass === OBJECT_REGISTRY_PASS)).toEqual([]);

    const scoped = await settle([{ kind: 'source', key: 'handler.ts' }, { kind: 'name', key: 'LateHandler' }]);
    expect(scoped.settledPasses).toContain(OBJECT_REGISTRY_PASS);
    expect(scoped.work[OBJECT_REGISTRY_PASS]?.partitionsEvaluated).toEqual(['handler.ts', 'registry.ts']);
    expect(scoped.registryUpdates.filter(({ pass }) => pass === OBJECT_REGISTRY_PASS)).toEqual([{
      source: call.source,
      target: call.target,
      pass: OBJECT_REGISTRY_PASS,
      proposals: [{
        pass: OBJECT_REGISTRY_PASS,
        ordinal: 0,
        edge: {
          source: call.source, target: call.target, line: call.line,
          kind: 'calls', provenance: 'heuristic', metadata: JSON.parse(call.metadata),
        },
        order: { partition: 'registry.ts', file: 'registry.ts', offset: 0, ordinal: 0 },
      }],
    }]);
  } finally {
    base?.close();
    fresh?.close();
    stage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
