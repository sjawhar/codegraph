import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import CodeGraph from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { C_FN_PTR_PASS, cFnPointerDispatchEdges } from '../src/resolution/c-fnptr-synthesizer';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import { attachImmutableBase } from '../src/shared/attachment';
import { priorDerivedReads } from '../src/shared/replay-derived-dependencies';
import { openPriorSynthesisProposals } from '../src/shared/replay-synthesis-proposals';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { planScopedCFnPtrSynthesis, type ScopedCFnPtrSynthesisInput } from '../src/shared/scoped-c-fnptr-synthesis';

it('updates the owning C function-pointer partition when a name, layout, or external include changes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c-fnptr-retention-'));
  const stage = createDatabase(':memory:').db;
  const overlayPath = path.join(root, 'overlay.db');
  const overlay = createDatabase(overlayPath).db;
  let graph: CodeGraph | undefined;
  try {
    fs.mkdirSync(path.join(root, 'src'));
    const write = (file: string, text: string) => fs.writeFileSync(path.join(root, file), text);
    const dispatchText = `#include "tables.def"
struct slot { int (*handler)(void); };
int first(void) { return 1; }
int second(void) { return 2; }
int dispatch(struct slot *p) { return p->handler(); }
`;
    write('src/dispatch.c', dispatchText);
    write('tables.def', `#include "macros.def"
;
static struct slot table[] = { ENTRY(first) };
`);
    const originalMacro = '#define ENTRY(fn) { .handler = fn }\n';
    write('macros.def', originalMacro);
    write('app.go', 'package x\nfunc other() {}\n');
    graph = await CodeGraph.init(root, { silent: true });
    expect(await graph.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true }))
      .toMatchObject({ success: true, filesErrored: 0 });
    const queries = graph['queries'];
    const liveDb = graph['db'].getDb();
    const find = (name: string) => queries.getNodesByName(name).find(node => node.filePath === 'src/dispatch.c')!;
    const dispatch = find('dispatch');
    const source = dispatch.id;
    const first = find('first');
    const second = find('second');
    expect(queries.getFileByPath('macros.def')).toBeNull();

    const basePath = path.join(root, 'base.db');
    liveDb.prepare('VACUUM INTO ?').run(basePath);
    attachImmutableBase(stage, basePath);
    overlay.exec('CREATE TABLE project_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)');
    new ResolutionDependencyCapture(overlay).seal();
    const attachOverlay = () => stage.prepare('ATTACH DATABASE ? AS prior_overlay').run(overlayPath);
    attachOverlay();
    const registry = SYNTH_PASSES.map(pass => pass.name);
    const prior = openPriorSynthesisProposals(stage, registry)!;
    expect(prior.seek(source, first.id)).toContainEqual(expect.objectContaining({
      pass: C_FN_PTR_PASS,
      edge: expect.objectContaining({ source, target: first.id, line: 5, metadata: expect.objectContaining({
        synthesizedBy: 'fn-pointer-dispatch', via: 'slot.handler',
      }) }),
    }));
    const onYield = () => undefined;
    const context = () => new ReferenceResolver(root, queries).getResolutionContext();
    const settle = (edits: Partial<ScopedCFnPtrSynthesisInput> = {}) => {
      const scopedContext = {
        ...context(),
        getAllFiles() { throw new Error('C replay enumerated the source inventory'); },
        getNodesByKind() { throw new Error('C replay enumerated an entire graph kind'); },
        iterateNodesByKind() { throw new Error('C replay enumerated an entire graph kind'); },
      };
      return planScopedCFnPtrSynthesis({
        queries,
        context: scopedContext,
        prior: openPriorSynthesisProposals(stage, registry)!,
        priorReads: priorDerivedReads(stage),
        activePasses: new Set([C_FN_PTR_PASS]),
        cFnPtrActive: true,
        changedFiles: ['app.go'],
        changedFilesFromBase: ['app.go'],
        changedNodes: [],
        changedLookups: [{ kind: 'name', key: 'first' }, { kind: 'source-order', key: '' }],
        onYield,
        ...edits,
      });
    };
    const exactTargets = async () => (await cFnPointerDispatchEdges(queries, context(), onYield))
      .filter(edge => edge.source === source).map(edge => edge.target);
    write('app.go', 'package x\nfunc first() { println(1) }\n');
    const goFunction = queries.getNodesByName('other').find(node => node.filePath === 'app.go')!;
    const renameNode = liveDb.prepare('UPDATE nodes SET name = ? WHERE id = ?');
    renameNode.run('first', goFunction.id);
    const retained = await settle({ changedNodes: [goFunction, { ...goFunction, name: 'first' }] });
    expect(retained).toMatchObject({ settledPasses: [C_FN_PTR_PASS], proposalReplacements: [], registryUpdates: [] });
    expect(await exactTargets()).toEqual([first.id]);

    const replayTargets = async (edits: Partial<ScopedCFnPtrSynthesisInput> = {}) => {
      const result = await settle(edits);
      expect(result).toMatchObject({ settledPasses: [C_FN_PTR_PASS], work: { evaluatedFiles: 1 } });
      expect(result.proposalReplacements).toHaveLength(1);
      return result.proposalReplacements[0]!.proposals.map(proposal => proposal.edge.target);
    };

    // Source discovery can omit an unindexed include. Its content still feeds the macro environment.
    write('macros.def', '#define ENTRY(fn) { .handler = second }\n');
    expect(await exactTargets()).toEqual([second.id]);
    expect(await replayTargets()).toEqual([second.id]);
    write('macros.def', originalMacro);

    // A previously absent path next to the includer shadows the project-root fallback.
    write('src/tables.def', 'static struct slot table[] = { { .handler = second } };\n');
    expect(await exactTargets()).toEqual([second.id]);
    expect(await replayTargets()).toEqual([second.id]);
    fs.unlinkSync(path.join(root, 'src/tables.def'));

    renameNode.run('renamed', first.id);
    expect(await replayTargets({ changedNodes: [first, { ...first, name: 'renamed' }] })).toEqual([]);
    renameNode.run('first', first.id);

    const struct = queries.getNodesByName('slot').find(node => node.kind === 'struct')!;
    renameNode.run('different_slot', struct.id);
    expect(await replayTargets({ changedNodes: [struct, { ...struct, name: 'different_slot' }] })).toEqual([]);
    renameNode.run('slot', struct.id);

    const moveBody = liveDb.prepare('UPDATE nodes SET start_line = ?, end_line = ? WHERE id = ?');
    moveBody.run(4, 4, source);
    expect(await replayTargets({ changedNodes: [dispatch, { ...dispatch, startLine: 4, endLine: 4 }] })).toEqual([]);
    moveBody.run(dispatch.startLine, dispatch.endLine, source);

    const file = queries.getFileByPath('src/dispatch.c')!;
    queries.upsertFile({ ...file, path: 'src/moved.c' });
    expect(await settle({ changedFiles: ['src/moved.c'] })).toMatchObject({
      settledPasses: [C_FN_PTR_PASS], proposalReplacements: [], work: { evaluatedFiles: 1 },
    });
    liveDb.prepare('DELETE FROM files WHERE path = ?').run('src/moved.c');

  } finally {
    graph?.close();
    stage.close();
    overlay.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
