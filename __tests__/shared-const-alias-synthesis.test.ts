import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { CONST_ALIAS_PASS, CONST_ALIAS_VALUE, createConstAliasEvaluator } from '../src/resolution/const-alias-synthesizer';
import { inventoryKey, PACKAGE_INVENTORY_KIND } from '../src/resolution/manifest-scope';
import type { ResolutionContext } from '../src/resolution/types';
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

/** A workspace whose `entry.ts` aliases an export of the workspace package `@fixture/handlers`. */
function writeWorkspace(root: string): void {
  const packageDir = path.join(root, 'libs', 'handlers');
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ workspaces: ['libs/*'] }));
  fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: '@fixture/handlers', main: './handlers.ts' }));
  fs.writeFileSync(path.join(packageDir, 'handlers.ts'), 'export function handler(): void {}\n');
  fs.writeFileSync(path.join(root, 'entry.ts'), "import { handler } from '@fixture/handlers';\nexport const entry = handler;\n");
}

// L9 (INFRA-6812): the scoped view used to throw ConstAliasGlobalRead here, `workspace-manifest-inventory`
// with a cold workspace map and `ambient-declaration-inventory` with a warm one, and the keyed sync
// then left the route. Both are keyed reads now, read the same way in a scoped and a full pass and
// whichever evaluation filled the resolver's workspace map.
it('keys the workspace, package and declaration-file inventories in a scoped evaluation as a full pass reads them', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-const-alias-workspace-'));
  let graph: CodeGraph | undefined;
  try {
    writeWorkspace(root);
    graph = await CodeGraph.init(root, { silent: true });
    expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
    const queries = graph['queries'];
    const candidates = queries.getNodesByFile('entry.ts');
    // Each evaluation has a resolver of its own: cold, its workspace map unread; warm, read first.
    const evaluate = (scoped: boolean, warm: boolean, wrap = (context: ResolutionContext) => context) => {
      const context = wrap(new ReferenceResolver(root, queries).getResolutionContext());
      if (warm) context.getWorkspacePackages?.();
      const { bindings, reads } = createConstAliasEvaluator(context, true, scoped)('entry.ts', candidates);
      return {
        links: bindings.flatMap(binding => binding.links.map(link => link.via)),
        reads: reads.map(read => [read.lookupKind, read.lookupKey, read.empty] as const).sort(),
      };
    };
    const full = evaluate(false, false);
    expect(full.links).toEqual(['handler']);
    expect(full.reads).toContainEqual(['workspace-set', '', false]);
    expect(full.reads).toContainEqual(['ambient', 'declaration-files', false]);
    expect(full.reads.filter(([kind]) => kind === 'workspace-manifest-inventory')).toEqual([]);
    expect(evaluate(true, false)).toEqual(full);
    expect(evaluate(true, true)).toEqual(full);
    expect(evaluate(false, true)).toEqual(full);

    // A name's package-inventory answer, observed through the view as isInstalledPackage observes it,
    // also posts the whole-domain key, which a package.json edit or an added or deleted file touches.
    const key = inventoryKey('@fixture/handlers', false);
    const observing = (context: ResolutionContext): ResolutionContext => ({
      ...context,
      getWorkspacePackages: observe => {
        observe?.(PACKAGE_INVENTORY_KIND, key, true);
        return context.getWorkspacePackages!(observe);
      },
    });
    const inventory = evaluate(true, false, observing);
    expect(inventory.links).toEqual(['handler']);
    expect(inventory.reads).toContainEqual([PACKAGE_INVENTORY_KIND, key, true]);
    expect(inventory.reads).toContainEqual([PACKAGE_INVENTORY_KIND, '', false]);
    expect(evaluate(false, false, observing)).toEqual(inventory);
  } finally {
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('selects an alias partition by the package and workspace inventory keys a changed manifest posts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-const-alias-inventory-'));
  const stage = createDatabase(':memory:').db;
  let graph: CodeGraph | undefined;
  try {
    writeWorkspace(root);
    graph = await CodeGraph.init(root, { silent: true });
    expect(await graph.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true }))
      .toMatchObject({ success: true, filesErrored: 0 });
    attachImmutableBase(stage, getDatabasePath(root));
    new ResolutionDependencyCapture(stage).seal();
    const prior = priorDerivedReads(stage, 'main');
    // entry.ts's one read of `inventory` at the whole-domain key: of the keys a manifest's edit
    // posts, only that one may select it. The second kind is a predecessor's workspace read.
    const plan = (changedFiles: string[], inventory: string) => planScopedConstAliasSynthesis({
      queries: graph!['queries'], context: graph!['resolver'].getResolutionContext(), changedFiles,
      changedLookups: [], changedNodes: [], activePasses: new Set([CONST_ALIAS_PASS]), onYield: () => undefined,
      priorReads: {
        ...prior,
        byLookup(boundary, pass, kind, key) {
          if (kind === CONST_ALIAS_VALUE) return prior.byLookup(boundary, pass, kind, key);
          return kind === inventory && key === '' ? [{ boundary, pass, partition: 'entry.ts', lookupKind: kind, lookupKey: key, empty: false }] : [];
        },
      },
    });
    const selected = async (changedFiles: string[], inventory: string) => {
      const { derivedPartitions, globalPasses } = await plan(changedFiles, inventory);
      expect(globalPasses).toEqual([]);
      return derivedPartitions.some(({ partition }) => partition === 'entry.ts');
    };
    expect(await selected(['libs/handlers/package.json'], PACKAGE_INVENTORY_KIND)).toBe(true);
    expect(await selected(['libs/handlers/package.json'], 'workspace-manifest-inventory')).toBe(true);
    expect(await selected(['pnpm-workspace.yaml'], 'workspace-manifest-inventory')).toBe(true);
    expect(await selected(['libs/oh-package.json5'], 'workspace-manifest-inventory')).toBe(true);
    expect(await selected(['pnpm-workspace.yaml'], PACKAGE_INVENTORY_KIND)).toBe(false);
    expect(await selected(['libs/handlers/handlers.ts'], PACKAGE_INVENTORY_KIND)).toBe(false);
  } finally {
    graph?.close();
    stage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
