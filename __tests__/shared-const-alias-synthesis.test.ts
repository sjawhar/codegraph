import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { CONST_ALIAS_PASS, CONST_ALIAS_VALUE, ConstAliasGlobalRead,
  createConstAliasEvaluator } from '../src/resolution/const-alias-synthesizer';
import { attachImmutableBase } from '../src/shared/attachment';
import { priorDerivedReads } from '../src/shared/replay-derived-dependencies';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { planScopedConstAliasSynthesis } from '../src/shared/scoped-const-alias-synthesis';

it('uses a dormant reverse link to reach an unchanged alias when a relative import gains an export', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-const-alias-'));
  const before = path.join(root, 'before');
  const after = path.join(root, 'after');
  const stage = createDatabase(':memory:').db;
  let base: CodeGraph | undefined;
  let fresh: CodeGraph | undefined;
  try {
    for (const checkout of [before, after]) {
      fs.mkdirSync(checkout);
      fs.writeFileSync(path.join(checkout, 'bridge.ts'), "import { handler } from './target';\nexport const bridge = handler;\n");
      fs.writeFileSync(path.join(checkout, 'entry.ts'), "import { bridge } from './bridge';\nexport const entry = bridge;\n");
    }
    fs.writeFileSync(path.join(before, 'target.ts'), 'export function other() {}\n');
    fs.writeFileSync(path.join(after, 'target.ts'), 'export function other() {}\nexport function handler() {}\n');
    const aliasCalls = `SELECT e.source, e.target, s.name AS caller, t.name AS callee FROM edges e
      JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE json_extract(e.metadata, '$.synthesizedBy') = 'const-alias' ORDER BY s.name`;
    base = await CodeGraph.init(before, { silent: true });
    expect(await base.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true }))
      .toMatchObject({ success: true, filesErrored: 0 });
    expect(base['db'].getDb().prepare(aliasCalls).all()).toEqual([]);
    base.close();
    base = undefined;

    fresh = await CodeGraph.init(after, { silent: true });
    expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
    const calls = fresh['db'].getDb().prepare(aliasCalls).all();
    expect(calls).toMatchObject([{ caller: 'bridge', callee: 'handler' }, { caller: 'entry', callee: 'bridge' }]);
    const [direct, upstream] = calls;
    attachImmutableBase(stage, getDatabasePath(before));
    new ResolutionDependencyCapture(stage).seal();
    const priorReads = priorDerivedReads(stage, 'main');
    const input = {
      queries: fresh['queries'],
      context: fresh['resolver'].getResolutionContext(),
      changedFiles: ['target.ts'],
      changedLookups: [{ kind: 'export-name', key: JSON.stringify(['target.ts', 'handler']) }],
      changedNodes: [],
      activePasses: new Set([CONST_ALIAS_PASS]),
      onYield: () => undefined,
    };
    const omitted = await planScopedConstAliasSynthesis({
      ...input,
      priorReads: {
        ...priorReads,
        byLookup(boundary, pass, kind, key) {
          if (kind === CONST_ALIAS_VALUE && key === direct!.source) return [];
          return priorReads.byLookup(boundary, pass, kind, key);
        },
      },
    });
    expect(omitted.registryUpdates.map(({ source, target }) => [source, target]))
      .toEqual([[direct!.source, direct!.target]]);

    const scoped = await planScopedConstAliasSynthesis({ ...input, priorReads });
    expect(scoped.globalPasses).toEqual([]);
    expect(scoped.work.evaluatedFiles).toBeGreaterThan(0);
    expect(scoped.work.inventoryRequired).toBe(false);
    expect(scoped.settledPasses).toEqual([CONST_ALIAS_PASS]);
    expect(scoped.registryUpdates.map(({ source, target }) => [source, target])).toEqual([
      [direct!.source, direct!.target], [upstream!.source, upstream!.target],
    ]);
  } finally {
    base?.close();
    fresh?.close();
    stage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('distinguishes a cold workspace inventory from ambient declaration discovery', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-const-alias-workspace-'));
  const packageDir = path.join(root, 'libs', 'handlers');
  let graph: CodeGraph | undefined;
  try {
    fs.mkdirSync(packageDir, { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ workspaces: ['libs/*'] }));
    fs.writeFileSync(path.join(packageDir, 'package.json'),
      JSON.stringify({ name: '@fixture/handlers', main: './handlers.ts' }));
    fs.writeFileSync(path.join(packageDir, 'handlers.ts'), 'export function handler(): void {}\n');
    fs.writeFileSync(path.join(root, 'entry.ts'), "import { handler } from '@fixture/handlers';\nexport const entry = handler;\n");
    graph = await CodeGraph.init(root, { silent: true });
    expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
    const queries = graph['queries'];
    const context = new ReferenceResolver(root, queries).getResolutionContext();
    const candidates = queries.getNodesByFile('entry.ts');
    const evaluate = createConstAliasEvaluator(context, true, true);
    expect(() => evaluate('entry.ts', candidates)).toThrow(
      new ConstAliasGlobalRead('workspace-manifest-inventory'),
    );
    expect(context.getWorkspacePackages?.()?.byName.has('@fixture/handlers')).toBe(true);
    expect(() => evaluate('entry.ts', candidates)).toThrow(
      new ConstAliasGlobalRead('ambient-declaration-inventory'),
    );
  } finally {
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
