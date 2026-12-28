import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { attachBase } from '../src/shared/attachment';
import { sealReferenceSourceReceipts } from '../src/shared/reference-source-receipts';
import { admitSourceReads, replayOverlay } from '../src/shared/replay';
import { snapshot } from '../src/shared/snapshot';

const receiptCases = ['no receipt table', 'forged package receipt', 'unrecognized receipt schema'] as const;

it.each(receiptCases)('rechecks a changed Go package directory with %s', async (receipt) => {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-go-value-groups-'));
  const checkoutRoot = path.join(workArea, 'checkout');
  try {
    fs.mkdirSync(checkoutRoot);
    execFileSync('git', ['init', '-q', checkoutRoot]);
    const write = (file: string, contents: string) => {
      const full = path.join(checkoutRoot, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, contents);
    };
    write('go.mod', 'module example.com/runs\n\ngo 1.22\n');
    write('a/go.mod', 'module example.com/lib\n\ngo 1.22\n');
    write('b/go.mod', 'module example.com/other\n\ngo 1.22\n');
    write('a/lib.go', 'package api\nfunc Handler() int { return 1 }\n');
    write('b/lib.go', 'package api\nfunc Handler() int { return 2 }\n');
    const steadyCalls = 32;
    write('consumer.go', `package runs
import api "example.com/lib"
func register() { callback := api.Handler; _ = callback }
func steadyTarget() {}
func steadyCaller() {
${'    steadyTarget()\n'.repeat(steadyCalls)}}
`);
    const graph = await CodeGraph.init(checkoutRoot);
    try {
      expect((await graph.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true })).success).toBe(true);
    } finally { graph.close(); }
    const baseDbPath = path.join(workArea, 'base.db');
    fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
    const valueTarget = `SELECT s.id AS source, t.file_path AS file FROM edges e JOIN nodes s ON s.id = e.source
      JOIN nodes t ON t.id = e.target WHERE s.name = 'register' AND t.name = 'Handler' AND e.kind = 'references'
      AND json_extract(e.metadata, '$.fnRef') = 1`;
    const base = createDatabase(baseDbPath).db;
    let original: { source: string; file: string };
    try {
      original = base.prepare(valueTarget).get();
      expect(original).toMatchObject({ file: 'a/lib.go' });
      expect(base.prepare(`SELECT r.reference_name FROM reference_group g JOIN raw_unresolved_refs r
        ON r.file_path = g.path AND r.id BETWEEN g.first_raw AND g.last_raw
        WHERE g.path = 'consumer.go' AND r.reference_kind = 'function_ref'`).all()).toEqual([{ reference_name: 'api.Handler' }]);
      if (receipt !== 'no receipt table') {
        const { inputs } = snapshot(checkoutRoot);
        const digests = new Map(inputs);
        await sealReferenceSourceReceipts(base, checkoutRoot, digests, admitSourceReads(checkoutRoot, inputs));
        if (receipt === 'forged package receipt') {
          const inserted = base.prepare(`INSERT INTO reference_group_source_receipts
            SELECT probe, digest, 'consumer.go', ? FROM reference_group_check
            WHERE path = 'consumer.go' AND json_extract(probe, '$[0]') = 'getGoPackageDir'`)
            .run(digests.get('consumer.go'));
          expect(inserted.changes).toBeGreaterThan(0);
        } else {
          base.exec('ALTER TABLE reference_group_source_receipts RENAME COLUMN input_digest TO unavailable');
        }
      }
      base.pragma('journal_mode = DELETE');
    } finally { base.close(); }
    const steadyEdges = `SELECT e.line, e.col FROM edges e JOIN nodes s ON s.id = e.source
      JOIN nodes t ON t.id = e.target WHERE s.name = 'steadyCaller' AND t.name = 'steadyTarget' AND e.kind = 'calls'
      ORDER BY e.line, e.col`;
    const read = (file: string, sql: string) => {
      const db = createDatabase(file, { readOnly: true }).db;
      try { attachBase(db, baseDbPath); return db.prepare(sql).all(); }
      finally { db.close(); }
    };
    const run = () => replayOverlay({ workArea, checkoutRoot, baseDbPath, added: ['other.go'], changed: [], deleted: [],
      verificationInputs: snapshot(checkoutRoot).inputs });
    write('other.go', 'package runs\nfunc unrelated() {}\n');
    const unchanged = await run();
    expect(unchanged.replayWork.groupReferencesAdmitted).toBe(steadyCalls + 1);
    expect(read(unchanged.stageDbPath, valueTarget)).toEqual([original]);

    // Only package configuration changes; the grouped caller and both graph
    // endpoints retain their source files and IDs.
    write('a/go.mod', 'module example.com/other\n\ngo 1.22\n');
    write('b/go.mod', 'module example.com/lib\n\ngo 1.22\n');
    const retargeted = await run();
    expect(read(retargeted.stageDbPath, valueTarget)).toEqual([{ source: original.source, file: 'b/lib.go' }]);
    const fresh = await CodeGraph.init(checkoutRoot);
    try { expect((await fresh.indexAll()).success).toBe(true); }
    finally { fresh.close(); }
    const oracle = createDatabase(getDatabasePath(checkoutRoot), { readOnly: true }).db;
    try {
      expect(oracle.prepare(valueTarget).all()).toEqual(read(retargeted.stageDbPath, valueTarget));
      expect(oracle.prepare(steadyEdges).all()).toHaveLength(steadyCalls);
      expect(oracle.prepare(steadyEdges).all()).toEqual(read(retargeted.stageDbPath, steadyEdges));
    } finally { oracle.close(); }
    expect(retargeted.replayWork.groupReferencesAdmitted).toBe(steadyCalls);
  } finally {
    fs.rmSync(workArea, { recursive: true, force: true });
  }
});
