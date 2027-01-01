/**
 * cppTemplateEdges split by template (INFRA-6812 R9, D6, PR c4): each template a
 * failed reference goes through is a partition whose edges come from its own
 * parameters, and the pass is the templates' edges put back in the pass's order.
 * The fixture's references come Pair's first parameter, then Mixin's, then
 * Pair's second (a member defined in another file), so an order by template is
 * not the pass's order.
 */
import { afterEach, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph, getDatabasePath } from '../src';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { ReferenceResolver } from '../src/resolution';
import { cppTemplateArgumentEdges, cppTemplateDomain, cppTemplateKeyEdges } from '../src/resolution/cpp-template-instantiations';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const lines = (...l: string[]): string => [...l, ''].join('\n');

const FILES: Record<string, string> = {
  'txn.h': lines(
    'class PlainTxn {',
    ' public:',
    '  void Put(int k) {}',
    '  void Get(int k) {}',
    '};',
    'class FancyTxn {',
    ' public:',
    '  void Put(int k) {}',
    '  void Get(int k) {}',
    '};',
  ),
  'a_pair.h': lines(
    '#include "txn.h"',
    'template <typename A, typename B>',
    'class Pair {',
    ' public:',
    '  void First(int k) { A::Put(k); }',
    '  void Last(int k);',
    '};',
  ),
  'm_mixin.h': lines(
    '#include "txn.h"',
    'template <typename Txn>',
    'class Mixin : public Txn {',
    ' public:',
    '  void Add(int k) { Txn::Put(k); }',
    '};',
  ),
  'z_pair.h': lines(
    '#include "a_pair.h"',
    'template <typename A, typename B>',
    'void Pair<A, B>::Last(int k) { B::Get(k); A::Put(k); }',
  ),
  'use.cc': lines(
    '#include "m_mixin.h"',
    '#include "z_pair.h"',
    'void Run() {',
    '  Pair<PlainTxn, FancyTxn> p;',
    '  auto* m = new Mixin<FancyTxn>();',
    '  m->Add(1);',
    '}',
  ),
};

it('draws each template from its own parameters, and the pass is the templates in the pass\'s order', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cpp-template-keys-'));
  roots.push(dir);
  for (const [file, text] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  const graph = await CodeGraph.init(dir, { silent: true });
  try { expect((await graph.indexAll()).success).toBe(true); } finally { graph.close(); }

  const db = DatabaseConnection.open(getDatabasePath(dir), { readOnly: true });
  try {
    const queries = new QueryBuilder(db.getDb());
    const ctx = new ReferenceResolver(dir, queries).getResolutionContext();
    const name = (id: string): string => queries.getNodeById(id)?.qualifiedName ?? id;
    const pass = await cppTemplateArgumentEdges(queries, ctx, () => undefined);
    expect(pass.map((e) => `${name(e.source)} > ${name(e.target)}`)).toEqual([
      'Pair::First > PlainTxn::Put', 'Pair::Last > PlainTxn::Put',
      'Mixin::Add > FancyTxn::Put',
      'Pair::Last > FancyTxn::Get',
    ]);

    const domain = await cppTemplateDomain(queries, ctx, () => undefined);
    expect(domain.keys).toHaveLength(2);
    let drawn = 0;
    for (const key of domain.keys) {
      const own = (await cppTemplateKeyEdges(key, domain, () => undefined)).map((e) => e.edge);
      expect(own.length, key).toBeGreaterThan(0);
      // The template is the class its edges' sources are members of.
      const template = name(own[0]!.source).split('::')[0]!;
      expect(own, key).toEqual(pass.filter((e) => name(e.source).startsWith(`${template}::`)));
      drawn += own.length;
    }
    expect(drawn).toBe(pass.length);
  } finally {
    db.close();
  }
});
