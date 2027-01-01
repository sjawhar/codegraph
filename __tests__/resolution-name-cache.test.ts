import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { NAME_CACHE_BUDGET, ReferenceResolver } from '../src/resolution';
import { observeResolutionContext } from '../src/resolution/dependency-reads';
import type { ResolutionContext, UnresolvedRef } from '../src/resolution/types';
import type { Node } from '../src/types';

type Lookup = 'getNodesByName' | 'getNodesByLowerName';

/**
 * A name with more rows than the name caches hold: the scala/imports case of
 * scripts/benchmarks/large-files/kernel-languages.mjs, one `import pkg.modN.NameN`
 * a line, makes one import node named `pkg` a line, and a reference to `pkg` on each.
 */
describe('a project-wide name with more rows than the name caches hold', () => {
  const width = NAME_CACHE_BUDGET.max + 1;
  const filePath = 'src/big.scala';
  let root: string;
  let cg: CodeGraph;
  let resolver: ReferenceResolver;
  let context: ResolutionContext;
  let asked: Record<Lookup, string[]>;

  const imports = (name: string, file: string): Node[] => Array.from({ length: width }, (_, i): Node => ({
    id: `${file}:${name}:${i}`, kind: 'import', name, qualifiedName: name, filePath: file,
    language: 'scala', startLine: i + 1, endLine: i + 1, startColumn: 0, endColumn: 24,
    signature: `import ${name}.mod${i}.Name${i}`, updatedAt: 0,
  }));

  const reference = (line: number): UnresolvedRef => ({
    fromNodeId: `file:${filePath}`, referenceName: 'pkg', referenceKind: 'imports',
    line, column: 0, filePath, language: 'scala',
  });

  const queries = (lookup: Lookup, name: string): number => asked[lookup].filter(each => each === name).length;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-name-cache-'));
    cg = CodeGraph.initSync(root);
    cg.queries.insertNodes(imports('pkg', filePath));
    // Other casings of the name, which the case-insensitive lookup answers and the exact one does not.
    cg.queries.insertNodes(['Pkg', 'PKG'].map((name, i): Node => ({
      id: `src/Other.scala:${name}`, kind: 'class', name, qualifiedName: name, filePath: 'src/Other.scala',
      language: 'scala', startLine: i + 1, endLine: i + 1, startColumn: 0, endColumn: 10, updatedAt: 0,
    })));
    asked = { getNodesByName: [], getNodesByLowerName: [] };
    for (const lookup of ['getNodesByName', 'getNodesByLowerName'] as const) {
      const query = cg.queries[lookup].bind(cg.queries);
      cg.queries[lookup] = (name: string) => {
        asked[lookup].push(name);
        return query(name);
      };
    }
    resolver = new ReferenceResolver(root, cg.queries);
    context = resolver.getResolutionContext();
  });

  afterEach(() => {
    cg.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it('asks SQLite for the name no more often as more references to it are resolved', () => {
    for (let line = 1; line <= 4; line++) expect(resolver.resolveOne(reference(line))).toBeNull();
    const exact = queries('getNodesByName', 'pkg');
    const lower = queries('getNodesByLowerName', 'pkg');
    expect(exact, 'exact queries of pkg over the first 4 references').toBeGreaterThan(0);
    expect(lower, 'case-insensitive queries of pkg over the first 4 references').toBeGreaterThan(0);
    for (let line = 5; line <= 8; line++) expect(resolver.resolveOne(reference(line))).toBeNull();
    expect(queries('getNodesByName', 'pkg') - exact, 'exact queries of pkg over 4 more references').toBe(0);
    expect(queries('getNodesByLowerName', 'pkg') - lower, 'case-insensitive queries of pkg over 4 more references').toBe(0);
  }, 120_000);

  it.each(['getNodesByName', 'getNodesByLowerName'] as const)(
    '%s answers the name over the budget as its query does, with one query', lookup => {
      const direct = cg.queries[lookup]('pkg').map(node => node.id);
      asked[lookup].length = 0;
      expect(direct.length).toBe(lookup === 'getNodesByName' ? width : width + 2);
      for (let round = 0; round < 3; round++) {
        expect(context[lookup]('pkg').map(node => node.id)).toEqual(direct);
      }
      for (let round = 0; round < 20; round++) expect(context[lookup]('pkg')).toHaveLength(direct.length);
      expect(queries(lookup, 'pkg'), 'queries of pkg over 23 lookups').toBe(1);
    },
    120_000,
  );

  it.each(['getNodesByName', 'getNodesByLowerName'] as const)(
    '%s keeps the answers of two names over the budget asked in turn', lookup => {
      cg.queries.insertNodes(imports('crate', 'src/other.scala'));
      for (let round = 0; round < 10; round++) {
        expect(context[lookup]('pkg').length).toBeGreaterThan(NAME_CACHE_BUDGET.max);
        expect(context[lookup]('crate')).toHaveLength(width);
      }
      expect([queries(lookup, 'pkg'), queries(lookup, 'crate')], 'queries of pkg and crate over 10 rounds').toEqual([1, 1]);
    },
    120_000,
  );

  it.each(['getNodesByName', 'getNodesByLowerName'] as const)(
    '%s asks again after the caches are cleared, and answers what the index holds then', lookup => {
      expect(context[lookup]('pkg').length).toBeGreaterThan(NAME_CACHE_BUDGET.max);
      cg.queries.insertNodes([{
        id: 'src/late.scala:pkg', kind: 'class', name: 'pkg', qualifiedName: 'pkg', filePath: 'src/late.scala',
        language: 'scala', startLine: 1, endLine: 1, startColumn: 0, endColumn: 10, updatedAt: 0,
      }]);
      resolver.clearCaches();
      const after = context[lookup]('pkg').map(node => node.id);
      expect(queries(lookup, 'pkg'), 'queries of pkg, before and after clearCaches').toBe(2);
      expect(after).toEqual(cg.queries[lookup]('pkg').map(node => node.id));
      expect(after).toContain('src/late.scala:pkg');
    },
    120_000,
  );

  it.each(['getNodesByName', 'getNodesByLowerName'] as const)(
    '%s hands a TS reference outside the class expressions one answer for the name, built once', lookup => {
      // A named class expression's class is hidden from the code outside it (#2499): that code reads
      // the names through a view that drops the class from each answer. The name matchers index an
      // answer by its array (withoutImportNodes, callableNodes), so the view hands out the same array
      // for each lookup of a kept answer, as the context does, and does not filter its rows again.
      cg.queries.insertNodes([{
        id: 'src/widgets.ts:pkg', kind: 'class', name: 'pkg', qualifiedName: 'pkg', filePath: 'src/widgets.ts',
        language: 'typescript', startLine: 1, endLine: 1, startColumn: 20, endColumn: 40, signature: 'class pkg', updatedAt: 0,
      }]);
      const ref: UnresolvedRef = {
        fromNodeId: 'file:src/app.ts', referenceName: 'pkg', referenceKind: 'calls',
        line: 1, column: 0, filePath: 'src/app.ts', language: 'typescript',
      };
      const view = (resolver as unknown as {
        classExpressionFreeContextFor(ref: UnresolvedRef, base: ResolutionContext): ResolutionContext | null;
      }).classExpressionFreeContextFor(ref, context);
      expect(view, 'the view outside the class expressions').not.toBeNull();
      const whole = context[lookup]('pkg').map(node => node.id);
      expect(whole).toContain('src/widgets.ts:pkg');
      const first = view![lookup]('pkg');
      expect(first.map(node => node.id)).toEqual(whole.filter(id => id !== 'src/widgets.ts:pkg'));
      // Compared as a boolean: a failed toBe on two arrays of 131,072 nodes would diff them.
      const same = Array.from({ length: 20 }, () => view![lookup]('pkg') === first);
      expect(same, 'lookups 2 to 21 of pkg handed the first answer array').toEqual(Array(20).fill(true));
      expect(queries(lookup, 'pkg'), 'queries of pkg over 22 lookups').toBe(1);
      // Ruling 190: each reader of the view posts the read, however the view answers it.
      const posts: string[] = [];
      const observed = observeResolutionContext(view!, {
        read: (read: string, readKey: string) => { posts.push(`${read} ${readKey}`); },
        captureMemo: (_memo: object, _key: string, read: () => unknown) => read(),
        replayMemo: () => undefined,
        readHierarchy: () => undefined,
      } as never);
      expect(Array.from({ length: 3 }, () => observed[lookup]('pkg') === first)).toEqual([true, true, true]);
      expect(posts).toEqual(Array(3).fill(`${lookup === 'getNodesByName' ? 'name' : 'lower-name'} pkg`));
    },
    120_000,
  );

  it.each([['getNodesByName', 'name', 'pkg'], ['getNodesByLowerName', 'lower-name', 'pkg']] as const)(
    '%s posts the name over the budget for every reader, whether queried or kept', (lookup, kind, key) => {
      // Ruling 190: a read answered from a cache posts its dependency for each reader that asks.
      const posts: string[][] = [];
      const reader = (who: string): ResolutionContext => observeResolutionContext(context, {
        read: (read: string, readKey: string, empty = false) => { posts.push([who, read, readKey, String(empty)]); },
        captureMemo: (_memo: object, _key: string, read: () => unknown) => read(),
        replayMemo: () => undefined,
        readHierarchy: () => undefined,
      } as never);
      const one = reader('one');
      const two = reader('two');
      expect(one[lookup]('pkg').length).toBeGreaterThan(NAME_CACHE_BUDGET.max);
      expect(two[lookup]('pkg').length).toBeGreaterThan(NAME_CACHE_BUDGET.max);
      const first = posts.splice(0);
      expect(first).toEqual([['one', kind, key, 'false'], ['two', kind, key, 'false']]);
      for (let round = 0; round < 5; round++) {
        expect(one[lookup]('pkg').length).toBeGreaterThan(NAME_CACHE_BUDGET.max);
        expect(two[lookup]('pkg').length).toBeGreaterThan(NAME_CACHE_BUDGET.max);
      }
      expect(posts).toEqual(Array.from({ length: 5 }, () => first).flat());
      expect(queries(lookup, 'pkg'), 'queries of pkg over 12 lookups by two readers').toBe(1);
    },
    120_000,
  );
});
