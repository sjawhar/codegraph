import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import {
  OBJECT_REGISTRY_BOUNDARY, OBJECT_REGISTRY_PASS,
} from '../src/resolution/object-registry-synthesizer';
import { attachImmutableBase } from '../src/shared/attachment';
import { priorDerivedReads } from '../src/shared/replay-derived-dependencies';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { planScopedObjectRegistrySynthesis } from '../src/shared/scoped-object-registry-synthesis';

it('revisits an unchanged registry with no prior edges when a handler name becomes callable', async () => {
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
    new ResolutionDependencyCapture(stage).seal();
    const priorReads = priorDerivedReads(stage, 'main');
    expect([...priorReads.byLookup(OBJECT_REGISTRY_BOUNDARY, OBJECT_REGISTRY_PASS, 'name', 'LateHandler')])
      .toMatchObject([{ partition: 'registry.ts', empty: true }]);
    const input = {
      queries: fresh['queries'],
      context: fresh['resolver'].getResolutionContext(),
      changedFiles: ['handler.ts'],
      changedLookups: [{ kind: 'name', key: 'LateHandler' }],
      activePasses: new Set([OBJECT_REGISTRY_PASS]),
      onYield: () => undefined,
    };
    const omitted = await planScopedObjectRegistrySynthesis({
      ...input,
      priorReads: {
        ...priorReads,
        byLookup(boundary, pass, kind, key) {
          if (kind === 'name' && key === 'LateHandler') return [];
          return priorReads.byLookup(boundary, pass, kind, key);
        },
      },
    });
    expect(omitted.registryUpdates).toEqual([]);

    const scoped = await planScopedObjectRegistrySynthesis({ ...input, priorReads });
    expect(scoped.settledPasses).toEqual([OBJECT_REGISTRY_PASS]);
    expect(scoped.registryUpdates).toEqual([{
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
