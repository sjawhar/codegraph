/**
 * kotlinExpectActual split into a domain and one qualified name (INFRA-6812 R9,
 * D6, PR c4). The pass's run is the domain's names in order, each through the
 * per-name function, so its edges come grouped by name, not in the order of the
 * `actual` declarations. That order decides nothing only when no two names emit
 * the same pair: each edge's target is an `actual` of its own name.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import type { QueryBuilder } from '../src/db/queries';
import {
  kotlinExpectActualDomain,
  kotlinExpectActualNameEdges,
  SYNTH_PASSES,
} from '../src/resolution/callback-synthesizer';
import type { ResolutionContext } from '../src/resolution/types';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kotlin-expect-actual-'));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

describe('kotlinExpectActual by qualified name', () => {
  it('emits each pair from one name only, and its run is the union of its names', async () => {
    // The `actual`s in file order are alpha, beta, alpha: the two names interleave.
    const cg = await CodeGraph.init(tree({
      'shared/src/commonMain/kotlin/Api.kt': 'package p\n\nexpect fun alpha(): String\n\nexpect fun beta(): String\n',
      'shared/src/a/kotlin/Alpha.kt': 'package p\n\nactual fun alpha(): String = "a"\n',
      'shared/src/b/kotlin/Beta.kt': 'package p\n\nactual fun beta(): String = "b"\n',
      'shared/src/c/kotlin/Alpha.kt': 'package p\n\nactual fun alpha(): String = "c"\n',
    }), { silent: true });
    try {
      await cg.indexAll();
      const queries = (cg as unknown as { queries: QueryBuilder }).queries;
      const names = kotlinExpectActualDomain(queries);
      const owner = new Map<string, string>();
      for (const name of names) {
        for (const edge of kotlinExpectActualNameEdges(name, queries)) {
          const pair = `${edge.source}>${edge.target}`;
          expect(owner.get(pair), `${pair} from two names`).toBeUndefined();
          owner.set(pair, name);
        }
      }
      const pass = SYNTH_PASSES.find((p) => p.name === 'kotlinExpectActual');
      if (!pass) throw new Error('no kotlinExpectActual in SYNTH_PASSES');
      const run = await pass.run(queries, undefined as unknown as ResolutionContext, () => undefined);
      expect(run.map((e) => `${e.source}>${e.target}`).sort()).toEqual([...owner.keys()].sort());

      // The fixture interleaves: in the actuals' file order, a name comes back after another.
      const byFile = run
        .map((e) => ({ file: queries.getNodeById(e.target)!.filePath, name: owner.get(`${e.source}>${e.target}`)! }))
        .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
        .map((row) => row.name);
      const runs = byFile.filter((name, i) => i === 0 || byFile[i - 1] !== name);
      expect(new Set(byFile).size).toBe(2);
      expect(runs.length, JSON.stringify(byFile)).toBeGreaterThan(2);
    } finally {
      cg.close();
    }
  });
});
