/**
 * INFRA-6812 R9 PR c3, t2b lead decision (a): the base build stores each Go ownership proposal
 * (goMethodContains) with the order keyed replay keys it by. Keyed replay derives that order from the
 * proposal's `proposal-pair` derived read, the target method's file and the edge's line
 * (replay-synthesis-proposals.ts `withStructuralOrder`); b2's exact-replay seed can replace a changed
 * ownership partition only when the stored proposal carries the same order.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, expect } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import { GO_OWNERSHIP_BOUNDARY, GO_OWNERSHIP_PASS } from '../src/resolution/go-method-contains-synthesizer';
import { seekDerivedReadsByLookup } from '../src/shared/resolution-dependencies';
import { openSynthesisProposalReceipt } from '../src/shared/synthesis-proposals';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

const EXPECTED_RED: ExpectedRedTable = {
  'stores each Go ownership proposal with the order keyed replay derives from its pair read': { pr: 'c3', reason: /stored order: expected undefined to deeply equal/ },
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

test('stores each Go ownership proposal with the order keyed replay derives from its pair read', async () => {
  const root = fs.mkdtempSync(path.join(__dirname, '../node_modules/.shared-go-ownership-receipt-'));
  roots.push(root);
  const files: Record<string, string> = {
    'go.mod': 'module example.com/p\n\ngo 1.22\n',
    'store.go': 'package p\n\ntype Store struct{}\n',
    'get.go': 'package p\n\nfunc (s Store) Get() int { return 1 }\n',
    'put.go': 'package p\n\n\nfunc (s *Store) Put(v int) {}\n',
    'inner/queue.go': 'package inner\n\ntype Queue struct{}\n',
    'inner/push.go': 'package inner\n\nfunc (q *Queue) Push() {}\n',
  };
  for (const [file, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
  }
  const graph = await CodeGraph.init(root);
  try {
    expect(await graph.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true }))
      .toMatchObject({ success: true, filesErrored: 0 });
  } finally { graph.close(); }
  const db = createDatabase(getDatabasePath(root), { readOnly: true }).db;
  try {
    // The population: every synthesized ownership edge the build wrote.
    const owned = db.prepare(`SELECT source, target FROM edges WHERE kind = 'contains'
      AND json_extract(metadata, '$.synthesizedBy') = 'go-method-contains' ORDER BY source, target`).all() as { source: string; target: string }[];
    expect(owned.length, 'cross-file Go methods in the fixture').toBeGreaterThan(1);
    const receipt = openSynthesisProposalReceipt(db, SYNTH_PASSES.map(pass => pass.name), 'main');
    expect(receipt, 'sealed synthesis proposal receipt').toBeDefined();
    const methodFile = db.prepare('SELECT file_path FROM nodes WHERE id = ?');
    for (const { source, target } of owned) {
      const proposals = receipt!.seekGoStructural(source, target)?.filter(proposal => proposal.pass === GO_OWNERSHIP_PASS);
      expect(proposals, `${source} -> ${target}`).toHaveLength(1);
      const [proposal] = proposals!;
      const pair = JSON.stringify([source, target]);
      const members = [...seekDerivedReadsByLookup(db, 'main', GO_OWNERSHIP_BOUNDARY, GO_OWNERSHIP_PASS, 'proposal-pair', pair)];
      expect(members.map(member => member.empty), `${pair}: one non-empty pair read`).toEqual([false]);
      expect(proposal!.order, `${pair}: stored order`).toEqual({
        partition: members[0]!.partition, file: methodFile.get(target)?.file_path, offset: proposal!.edge.line, ordinal: 0,
      });
    }
  } finally { db.close(); }
}, 60_000);
