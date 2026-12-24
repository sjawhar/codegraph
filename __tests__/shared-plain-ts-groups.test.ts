import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { attachBase } from '../src/shared/attachment';
import { replayOverlay } from '../src/shared/replay';
import { snapshot } from '../src/shared/snapshot';

it('admits a plain TypeScript call group but rejects a previously absent candidate in a third file', async () => {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-plain-ts-groups-'));
  const checkoutRoot = path.join(workArea, 'checkout');
  try {
    fs.mkdirSync(checkoutRoot);
    execFileSync('git', ['init', '-q', checkoutRoot]);
    const write = (file: string, contents: string) => fs.writeFileSync(path.join(checkoutRoot, file), contents);
    write('target.ts', 'export function stableTarget() { return 1; }\n');
    write('kept.ts', 'export function kept() { return stableTarget(); }\n');
    write('affected.ts', 'export function affected() { return laterTarget(); }\n');
    const graph = await CodeGraph.init(checkoutRoot);
    try { expect((await graph.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true })).success).toBe(true); }
    finally { graph.close(); }
    const baseDbPath = path.join(workArea, 'base.db');
    fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
    const calls = `SELECT s.id AS caller, s.name AS source, t.id AS callee, t.name AS target FROM edges e
      JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target WHERE e.kind = 'calls' ORDER BY s.name`;
    const logical = (db: SqliteDatabase) => ({
      calls: db.prepare(calls).all(),
      refs: db.prepare('SELECT reference_name, status, file_path FROM unresolved_refs ORDER BY file_path, reference_name').all(),
    });
    const base = createDatabase(baseDbPath).db;
    let original: Record<string, unknown>;
    try {
      const initial = logical(base);
      expect(initial.calls).toMatchObject([{ source: 'kept', target: 'stableTarget' }]);
      expect(initial.refs).toContainEqual({ reference_name: 'laterTarget', status: 'failed', file_path: 'affected.ts' });
      original = initial.calls[0]!;
      expect(base.prepare('SELECT path, population, failed FROM reference_group ORDER BY path').all()).toEqual([
        { path: 'affected.ts', population: 1, failed: 1 },
        { path: 'kept.ts', population: 1, failed: 0 },
      ]);
      base.pragma('journal_mode = DELETE');
    } finally { base.close(); }

    write('later.ts', 'export function laterTarget() { return 2; }\n');
    const options = { workArea, checkoutRoot, baseDbPath, added: ['later.ts'], changed: [], deleted: [],
      verificationInputs: snapshot(checkoutRoot).inputs, measureReplayWork: true };
    const result = await replayOverlay(options);
    const control = await replayOverlay({ ...options, forceExactReplay: true });
    const fresh = await CodeGraph.init(checkoutRoot);
    try { expect((await fresh.indexAll()).success).toBe(true); }
    finally { fresh.close(); }
    const oracle = createDatabase(getDatabasePath(checkoutRoot), { readOnly: true }).db;
    const overlay = createDatabase(result.stageDbPath, { readOnly: true }).db;
    const exact = createDatabase(control.stageDbPath, { readOnly: true }).db;
    try {
      attachBase(overlay, baseDbPath);
      attachBase(exact, baseDbPath);
      const final = logical(overlay);
      expect(final).toEqual(logical(oracle));
      expect(final).toEqual(logical(exact));
      expect(final.calls).toMatchObject([{ source: 'affected', target: 'laterTarget' }, original]);
      expect(final.refs).toEqual([]);
    } finally {
      oracle.close();
      overlay.close();
      exact.close();
    }
    expect(result.replayWork.groupReferencesAdmitted).toBe(1);
    expect(result.replayWork.groupRejections.contactChanged).toBe(1);
    expect(result.replayWork.rawReferencesVisited).toBeLessThan(control.replayWork.rawReferencesVisited);
    expect(result.replayWork.tempReferencesWritten).toBeLessThan(control.replayWork.tempReferencesWritten);

    write('class.ts', 'export const Wrapper = class Hidden { run() {} };\\n');
    const filtered = await replayOverlay({ ...options, added: ['class.ts', 'later.ts'],
      verificationInputs: snapshot(checkoutRoot).inputs });
    expect(filtered.replayWork.groupReferencesAdmitted).toBe(0);
    expect(filtered.replayWork.groupRejections.probeChanged).toBe(1);
    const filteredDb = createDatabase(filtered.stageDbPath, { readOnly: true }).db;
    try {
      attachBase(filteredDb, baseDbPath);
      expect(logical(filteredDb).calls).toMatchObject([{ source: 'affected', target: 'laterTarget' }, original]);
      expect(filteredDb.prepare("SELECT name FROM nodes WHERE kind = 'class' AND file_path = 'class.ts'").all())
        .toEqual([{ name: 'Hidden' }]);
    } finally { filteredDb.close(); }
  } finally { fs.rmSync(workArea, { recursive: true, force: true }); }
});
