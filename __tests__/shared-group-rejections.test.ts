import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { attachBase } from '../src/shared/attachment';
import { sealReferenceSourceReceipts } from '../src/shared/reference-source-receipts';
import { admitSourceReads, replayOverlay } from '../src/shared/replay';
import { snapshot } from '../src/shared/snapshot';

it.each(['none', 'noProof', 'contactChanged', 'batchChanged', 'probeChanged'] as const)(
  'accounts for every raw occurrence once (group rejection: %s)', async (reason) => {
    const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-group-rejections-'));
    const checkoutRoot = path.join(workArea, 'checkout');
    try {
      fs.mkdirSync(checkoutRoot);
      execFileSync('git', ['init', '-q', checkoutRoot]);
      fs.writeFileSync(path.join(checkoutRoot, 'go.mod'), 'module example.com/test\n\ngo 1.22\n');
      fs.writeFileSync(path.join(checkoutRoot, 'a.go'), 'package test\nfunc target() {}\nfunc caller() { target() }\n');
      const graph = await CodeGraph.init(checkoutRoot);
      try { expect((await graph.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true })).success).toBe(true); }
      finally { graph.close(); }
      const baseDbPath = path.join(workArea, 'base.db');
      fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
      const { db } = createDatabase(baseDbPath);
      try {
        expect(db.prepare('SELECT path, population FROM reference_group').all()).toEqual([{ path: 'a.go', population: 1 }]);
        if (reason === 'noProof') {
          expect(db.prepare('DELETE FROM reference_witness').run().changes).toBe(1);
        } else if (reason === 'batchChanged') {
          expect(db.prepare('UPDATE reference_group SET batch = batch + 1').run().changes).toBe(1);
        } else if (reason === 'probeChanged') {
          // Model an unchanged source path whose actual resolver answer changed.
          expect(db.prepare(`UPDATE reference_group_check SET digest = ? WHERE probe LIKE '["readFile",%'`)
            .run('0'.repeat(64)).changes).toBe(1);
        }
        db.pragma('journal_mode = DELETE');
      } finally { db.close(); }
      const symbol = reason === 'contactChanged' ? 'target' : 'unrelated';
      fs.writeFileSync(path.join(checkoutRoot, 'b.go'), `package test\nfunc ${symbol}() {}\n`);
      const result = await replayOverlay({ workArea, checkoutRoot, baseDbPath, added: ['b.go'], changed: [], deleted: [],
        verificationInputs: snapshot(checkoutRoot).inputs, measureReplayWork: true });
      expect(result.replayWork.rawReferencePopulation).toBe(1);
      expect(result.replayWork.groupReferencesAdmitted).toBe(reason === 'none' ? 1 : 0);
      expect(result.replayWork.groupRejections).toEqual({ noProof: 0, contactChanged: 0, batchChanged: 0, probeChanged: 0,
        ...(reason === 'none' ? {} : { [reason]: 1 }) });
    } finally { fs.rmSync(workArea, { recursive: true, force: true }); }
  },
);

it.each(['matching', 'wrong digest', 'wrong path'] as const)('checks a direct text receipt with %s', async (receipt) => {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-receipt-rejections-'));
  const checkoutRoot = path.join(workArea, 'checkout');
  const baseDbPath = path.join(workArea, 'base.db');
  const probe = JSON.stringify(['readFile', ['a.go']]);
  try {
    fs.mkdirSync(checkoutRoot);
    execFileSync('git', ['init', '-q', checkoutRoot]);
    fs.writeFileSync(path.join(checkoutRoot, 'go.mod'), 'module example.com/test\n\ngo 1.22\n');
    fs.writeFileSync(path.join(checkoutRoot, 'a.go'), 'package test\nfunc target() {}\nfunc caller() { target() }\n');
    fs.writeFileSync(path.join(checkoutRoot, 'anchor.go'), 'package test\nfunc anchor() {}\n');
    const base = await CodeGraph.init(checkoutRoot);
    try { expect((await base.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true })).success).toBe(true); }
    finally { base.close(); }
    fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);

    const { db } = createDatabase(baseDbPath);
    try {
      const { inputs } = snapshot(checkoutRoot);
      const digests = new Map(inputs);
      await sealReferenceSourceReceipts(db, checkoutRoot, digests, admitSourceReads(checkoutRoot, inputs));
      expect(db.prepare('SELECT path, input_digest FROM reference_group_source_receipts WHERE probe = ?').all(probe))
        .toEqual([{ path: 'a.go', input_digest: digests.get('a.go') }]);
      if (receipt === 'wrong digest') {
        expect(db.prepare('UPDATE reference_group_source_receipts SET input_digest = ? WHERE probe = ?')
          .run('0'.repeat(64), probe).changes).toBe(1);
      } else if (receipt === 'wrong path') {
        expect(db.prepare('UPDATE reference_group_source_receipts SET path = ?, input_digest = ? WHERE probe = ?')
          .run('anchor.go', digests.get('anchor.go'), probe).changes).toBe(1);
      }
      db.pragma('journal_mode = DELETE');
    } finally { db.close(); }

    fs.writeFileSync(path.join(checkoutRoot, 'b.go'), 'package test\nfunc unrelated() {}\n');
    const verify = vi.spyOn(ReferenceResolver.prototype, 'verifyReferenceGroupProbe');
    let result: Awaited<ReturnType<typeof replayOverlay>>;
    try {
      result = await replayOverlay({ workArea, checkoutRoot, baseDbPath, added: ['b.go'], changed: [], deleted: [],
        verificationInputs: snapshot(checkoutRoot).inputs, measureReplayWork: true });
      expect(verify.mock.calls.filter(([actual]) => actual === probe)).toHaveLength(receipt === 'matching' ? 0 : 1);
    } finally { verify.mockRestore(); }
    expect(result.replayWork.groupReferencesAdmitted).toBe(1);
    expect(result.replayWork.groupRejections.probeChanged).toBe(0);

    const fresh = await CodeGraph.init(checkoutRoot);
    try { expect((await fresh.indexAll()).success).toBe(true); }
    finally { fresh.close(); }
    const { db: oracle } = createDatabase(getDatabasePath(checkoutRoot), { readOnly: true });
    const { db: overlay } = createDatabase(result.stageDbPath, { readOnly: true });
    try {
      attachBase(overlay, baseDbPath);
      const calls = `SELECT s.name AS source, t.name AS target, e.line, e.col, e.provenance FROM edges e
        JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target WHERE e.kind = 'calls' ORDER BY e.id`;
      const expected = oracle.prepare(calls).all();
      expect(expected).toMatchObject([{ source: 'caller', target: 'target' }]);
      expect(overlay.prepare(calls).all()).toEqual(expected);
    } finally {
      overlay.close();
      oracle.close();
    }
  } finally { fs.rmSync(workArea, { recursive: true, force: true }); }
});

const rangeDamage = ['missing contact posting', 'miscounted failure prefix', 'renamed contact column'] as const;

it.each(rangeDamage)('falls back after %s in a private base', async (damage) => {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-contact-range-rejections-'));
  const checkoutRoot = path.join(workArea, 'checkout');
  const baseDbPath = path.join(workArea, 'base.db');
  try {
    fs.mkdirSync(checkoutRoot);
    execFileSync('git', ['init', '-q', checkoutRoot]);
    fs.writeFileSync(path.join(checkoutRoot, 'go.mod'), 'module example.com/test\n\ngo 1.22\n');
    fs.writeFileSync(path.join(checkoutRoot, 'a.go'), `package test
func steadyTarget() {}
func caller() {
    steadyTarget()
    editedTarget()
    unrelatedMissing()
}
`);
    const base = await CodeGraph.init(checkoutRoot);
    try { expect((await base.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true })).success).toBe(true); }
    finally { base.close(); }
    fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
    const { db } = createDatabase(baseDbPath);
    try {
      expect(db.prepare('SELECT population, failed FROM reference_group').all()).toEqual([{ population: 3, failed: 2 }]);
      if (damage === 'missing contact posting') {
        expect(db.prepare(`DELETE FROM reference_group_contact_range WHERE path = 'a.go'`).run().changes).toBeGreaterThan(0);
      } else if (damage === 'miscounted failure prefix') {
        const expected = Buffer.from('00000000000000000100000002000000', 'hex');
        expect(Buffer.from(db.prepare('SELECT prefix FROM reference_group_failure_rank').get().prefix)).toEqual(expected);
        const wrong = Buffer.from('00000000010000000100000002000000', 'hex');
        expect(db.prepare('UPDATE reference_group_failure_rank SET prefix = ?').run(wrong).changes).toBe(1);
      } else {
        db.exec('ALTER TABLE reference_group_contact_range RENAME COLUMN first_raw TO unavailable');
      }
      db.pragma('journal_mode = DELETE');
    } finally { db.close(); }

    fs.writeFileSync(path.join(checkoutRoot, 'b.go'), 'package test\nfunc editedTarget() {}\n');
    const replay = await replayOverlay({ workArea, checkoutRoot, baseDbPath, added: ['b.go'], changed: [], deleted: [],
      verificationInputs: snapshot(checkoutRoot).inputs, measureReplayWork: true });
    const { db: overlay } = createDatabase(replay.stageDbPath, { readOnly: true });
    try {
      attachBase(overlay, baseDbPath);
      expect(overlay.prepare(`SELECT t.name AS target FROM edges e JOIN nodes s ON s.id = e.source
        JOIN nodes t ON t.id = e.target WHERE s.name = 'caller' AND e.kind = 'calls' ORDER BY e.line`).all())
        .toEqual([{ target: 'steadyTarget' }, { target: 'editedTarget' }]);
      expect(overlay.prepare('SELECT reference_name AS name FROM unresolved_refs ORDER BY id').all())
        .toEqual([{ name: 'unrelatedMissing' }]);
    } finally { overlay.close(); }
    expect(replay.replayWork.groupReferencesAdmitted).toBe(0);
  } finally { fs.rmSync(workArea, { recursive: true, force: true }); }
});
