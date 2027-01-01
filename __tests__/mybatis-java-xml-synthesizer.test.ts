/**
 * mybatisEdges split into a domain and one `<ClassName>::<id>` key (INFRA-6812 R9,
 * D6, PR c4). The pass's run is the domain's keys in order, each through the
 * per-key function, so its edges come grouped by key, not in the order of the XML
 * statements. That order decides nothing only when no two keys emit the same
 * pair: each edge's target is an XML statement of its own key.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import type { QueryBuilder } from '../src/db/queries';
import {
  mybatisJavaXmlDomain,
  mybatisJavaXmlStatementEdges,
  SYNTH_PASSES,
} from '../src/resolution/callback-synthesizer';
import type { ResolutionContext } from '../src/resolution/types';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mybatis-java-xml-'));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

const mapper = (namespace: string, id: string): string =>
  '<?xml version="1.0" encoding="UTF-8"?>\n'
  + `<mapper namespace="${namespace}">\n`
  + `  <select id="${id}" resultType="Row">SELECT * FROM rows WHERE id = #{id}</select>\n`
  + '</mapper>\n';

describe('mybatisEdges by <ClassName>::<id>', () => {
  it('emits each pair from one key only, and its run is the union of its keys', async () => {
    // The statements in file order are UserMapper::findById, OrderMapper::findAll,
    // UserMapper::findById (a second namespace with the same simple name): the keys interleave.
    const cg = await CodeGraph.init(tree({
      'src/main/java/com/shop/UserMapper.java': 'package com.shop;\n\npublic interface UserMapper {\n    Object findById(long id);\n}\n',
      'src/main/java/com/shop/OrderMapper.java': 'package com.shop;\n\npublic interface OrderMapper {\n    Object findAll();\n}\n',
      'src/main/resources/a/UserMapper.xml': mapper('com.shop.UserMapper', 'findById'),
      'src/main/resources/b/OrderMapper.xml': mapper('com.shop.OrderMapper', 'findAll'),
      'src/main/resources/c/UserMapper.xml': mapper('com.legacy.UserMapper', 'findById'),
    }), { silent: true });
    try {
      await cg.indexAll();
      const queries = (cg as unknown as { queries: QueryBuilder }).queries;
      const keys = mybatisJavaXmlDomain(queries);
      const owner = new Map<string, string>();
      for (const key of keys) {
        for (const edge of mybatisJavaXmlStatementEdges(key, queries)) {
          const pair = `${edge.source}>${edge.target}`;
          expect(owner.get(pair), `${pair} from two keys`).toBeUndefined();
          owner.set(pair, key);
        }
      }
      const pass = SYNTH_PASSES.find((p) => p.name === 'mybatisEdges');
      if (!pass) throw new Error('no mybatisEdges in SYNTH_PASSES');
      const run = await pass.run(queries, undefined as unknown as ResolutionContext, () => undefined);
      expect(run.map((e) => `${e.source}>${e.target}`).sort()).toEqual([...owner.keys()].sort());

      // The fixture interleaves: in the statements' file order, a key comes back after another.
      const byFile = run
        .map((e) => ({ file: queries.getNodeById(e.target)!.filePath, key: owner.get(`${e.source}>${e.target}`)! }))
        .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
        .map((row) => row.key);
      const runs = byFile.filter((key, i) => i === 0 || byFile[i - 1] !== key);
      expect(new Set(byFile).size).toBe(2);
      expect(runs.length, JSON.stringify(byFile)).toBeGreaterThan(2);
    } finally {
      cg.close();
    }
  });
});
