import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { attachImmutableBase } from '../src/shared/attachment';
import { captureBaseFacts, captureExtractionContext, createReplayWork, sealBaseFacts } from '../src/shared/replay-facts';
import { sealReplayNodes } from '../src/shared/replay-nodes';
import { seedReplay } from '../src/shared/replay-sparse';

it('masks node and member rows without scanning untouched base rows', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-node-seed-'));
  const basePath = path.join(root, 'base.db');
  const extractedPath = path.join(root, 'extracted.db');
  const base = DatabaseConnection.initialize(basePath);
  const extracted = DatabaseConnection.initialize(extractedPath);
  const stage = DatabaseConnection.initialize(path.join(root, 'stage.db'));
  try {
    base.getDb().prepare('INSERT INTO name_segment_vocab VALUES (?, ?)').run('restored', 'restored');
    const original = base.getDb();
    const file = original.prepare(`INSERT INTO files (path,content_hash,language,size,modified_at,indexed_at)
      VALUES (?, 'hash', 'typescript', 1, 0, 0)`);
    const node = original.prepare(`INSERT INTO nodes
      (id,kind,name,qualified_name,file_path,language,start_line,end_line,start_column,end_column,updated_at)
      VALUES (?, 'function', ?, ?, ?, 'typescript', 1, 1, 0, 1, 0)`);
    for (const id of ['untouched', 'changed', 'restored', 'standalone', 'removed']) {
      file.run(`${id}.ts`);
      node.run(id, id, id, `${id}.ts`);
    }
    const members = original.prepare('INSERT INTO object_members (owner, lines, names) VALUES (?, ?, ?)');
    for (const owner of ['untouched', 'changed', 'restored', 'removed']) members.run(owner, '[1]', '["raw"]');
    captureBaseFacts(original);
    original.prepare('UPDATE nodes SET name = ? WHERE id = ?').run('final-name', 'restored');
    original.prepare("UPDATE object_members SET names = '[\"final\"]' WHERE owner = 'restored'").run();
    original.prepare('DELETE FROM nodes WHERE id = ?').run('standalone');
    node.run('derived', 'derived', 'derived', 'untouched.ts');
    members.run('derived', '[1]', '["final"]');
    sealBaseFacts(original);
    original.pragma('journal_mode = DELETE');
    base.close();
    captureExtractionContext(extracted.getDb(), () => 'unused');
    extracted.close();

    const sql = stage.getDb();
    attachImmutableBase(sql, basePath);
    sql.prepare('ATTACH DATABASE ? AS extracted').run(extractedPath);
    const plans: string[] = [];
    const memberPlans: string[] = [];
    const sealMemberPlans: string[] = [];
    const vocabPlans: string[] = [];
    const observed = new Proxy(sql, {
      get(target, key) {
        if (key === 'exec') return (batch: string) => {
          for (const mask of batch.matchAll(/INSERT (?:OR IGNORE )?INTO main\.mask_node\b[^;]+/g)) {
            plans.push(...target.prepare(`EXPLAIN QUERY PLAN ${mask[0]}`).all().map(({ detail }) => detail));
          }
          for (const [, query] of batch.matchAll(/INSERT (?:OR IGNORE )?INTO temp\.replay_member_mask (SELECT[^;]+)/g)) {
            memberPlans.push(...target.prepare(`EXPLAIN QUERY PLAN ${query}`).all().map(({ detail }) => detail));
          }
          for (const [, query] of batch.matchAll(/INSERT INTO main\.replay_members \(owner, lines, names\)\s+(SELECT b\.owner[^;]+)/g)) {
            sealMemberPlans.push(...target.prepare(`EXPLAIN QUERY PLAN ${query}`).all().map(({ detail }) => detail));
          }
          return target.exec(batch);
        };
        if (key === 'prepare') return (statement: string) => {
          if (statement.includes('FROM base.name_segment_vocab')) {
            vocabPlans.push(...target.prepare(`EXPLAIN QUERY PLAN ${statement}`)
              .all('restored', 'restored', 'restored', 'restored').map(({ detail }) => detail));
          }
          return target.prepare(statement);
        };
        const member = Reflect.get(target, key);
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
    const replay = seedReplay(observed, ['changed.ts', 'restored.ts', 'standalone.ts', 'untouched.ts'],
      new Set(['changed.ts']), new Set(['removed.ts']), createReplayWork(true));
    const visible = replay.prepare('SELECT id, name FROM nodes ORDER BY id').all();
    expect(visible).toEqual(['restored', 'standalone', 'untouched'].map(id => ({ id, name: id })));
    expect(plans).not.toHaveLength(0);
    expect(plans.some(plan => /SEARCH n USING INDEX idx_nodes_file_path \(file_path=\?\)/.test(plan))).toBe(true);
    expect(plans).not.toContainEqual(expect.stringMatching(/^SCAN n(?: |$)/));
    expect(replay.prepare('SELECT owner, names FROM object_members ORDER BY owner').all())
      .toEqual([{ owner: 'restored', names: '["raw"]' }, { owner: 'untouched', names: '["raw"]' }]);
    expect(replay.prepare('SELECT name,segment FROM main.name_segment_vocab ORDER BY name,segment').all())
      .toEqual([{ name: 'standalone', segment: 'standalone' }]);
    expect(vocabPlans).toContainEqual(expect.stringMatching(/^SEARCH (?:base\.)?name_segment_vocab USING PRIMARY KEY \(segment=\? AND name=\?\)/));
    expect(memberPlans.some(plan => /^SEARCH b .* \(owner=\?\)/.test(plan))).toBe(true);
    expect(memberPlans).not.toContainEqual(expect.stringMatching(/^SCAN b(?: |$)/));
    sealReplayNodes(replay);
    expect(replay.prepare('SELECT owner,names FROM main.replay_members ORDER BY owner').all())
      .toEqual([{ owner: 'restored', names: '["raw"]' }]);
    expect(sealMemberPlans.some(plan => /^SEARCH b .* \(owner=\?\)/.test(plan))).toBe(true);
    expect(sealMemberPlans).not.toContainEqual(expect.stringMatching(/^SCAN b(?: |$)/));
  } finally {
    base.close();
    extracted.close();
    stage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
