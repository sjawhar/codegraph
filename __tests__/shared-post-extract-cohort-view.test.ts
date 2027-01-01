import { describe, expect, test } from 'vitest';
import type { PostExtractScope } from '../src/resolution/frameworks/post-extract-partitions';
import type { FrameworkResolver, ResolutionContext } from '../src/resolution/types';
import { runScopedPostExtract } from '../src/shared/scoped-post-extract';

// PR c2 (INFRA-6812 R9 repair plan, D4 the read boundary): a framework outside the registry
// (registerFrameworkResolver) has no route-rename evaluator of its own, so runScopedPostExtract runs
// its postExtract through the cohort rename (scoped-post-extract.ts evaluateCohortRename). The pass
// must read through the whole post-extract view. The view answers four methods itself, and the
// resolver's context has no own property for them, so a copy of the view made by spreading it
// has none of them: a read posted through observeDependency would then not be recorded, and the
// keyed patch would not select the partition when that read's answer changes.

const PASS = 'cohort-view-probe';
const VIEW_ANSWERED = ['observeDependency', 'observePythonLookup', 'captureDependencyMemo', 'replayDependencyMemo'] as const;

/** A resolver context with no own property for the methods the post-extract view answers. */
function context(): ResolutionContext {
  return {
    getNodesInFile: () => [],
    getNodesByKind: () => [],
    getAllFiles: () => [],
    readFile: () => null,
    fileExists: () => false,
    getProjectRoot: () => '/repo',
  } as unknown as ResolutionContext;
}

describe('a framework outside the registry goes through the cohort rename', () => {
  test('its pass reads through the methods the post-extract view answers, and its posted read is recorded', () => {
    const seen: string[] = [];
    const probe = {
      name: PASS,
      languages: ['typescript'],
      detect: () => true,
      resolve: () => null,
      postExtract(view: ResolutionContext) {
        for (const method of VIEW_ANSWERED) if (typeof view[method] === 'function') seen.push(method);
        view.observeDependency?.('path', 'probe.cfg');
        return [];
      },
    } as unknown as FrameworkResolver;
    const scope: PostExtractScope = {
      previous: { byLookup: () => [], byPartition: () => [] },
      changedPaths: [],
      previousFrameworks: [],
      sourceOrderChanged: false,
    };
    const base = context();
    for (const method of VIEW_ANSWERED) expect(Object.hasOwn(base, method)).toBe(false);

    const result = runScopedPostExtract([probe], base, scope);

    expect(seen, 'methods the pass could call on the view it was handed').toEqual([...VIEW_ANSWERED]);
    const reads = result.updates.filter(update => update.pass === PASS)
      .flatMap(update => update.reads.map(read => [read.lookupKind, read.lookupKey]));
    expect(reads, `reads recorded for ${PASS}`).toContainEqual(['path', 'probe.cfg']);
  });
});
