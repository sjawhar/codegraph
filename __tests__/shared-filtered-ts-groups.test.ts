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

it('retains the unrelated filtered TypeScript cohort when an ordinary target becomes inaccessible', async () => {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-filtered-ts-'));
  const checkoutRoot = path.join(workArea, 'checkout');
  try {
    fs.mkdirSync(checkoutRoot);
    execFileSync('git', ['init', '-q', checkoutRoot]);
    const write = (file: string, contents: string) => fs.writeFileSync(path.join(checkoutRoot, file), contents);
    write('stable.ts', 'export function stableTarget() { return 1; }\n');
    write('affected.ts', 'export function changedTarget() { return 2; }\n');
    write('keep-caller.ts', 'export function keepCaller() { return stableTarget(); }\n');
    write('affected-caller.ts', 'export function affectedCaller() { return changedTarget(); }\n');
    write('hidden.ts', 'export const Wrapper = class OriginalHidden { run() { return stableTarget(); } };\n' +
      'export function sameFileCaller() { return stableTarget(); }\n');
    const graph = await CodeGraph.init(checkoutRoot);
    try { expect((await graph.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true })).success).toBe(true); }
    finally { graph.close(); }
    const baseDbPath = path.join(workArea, 'base.db');
    fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
    const calls = `SELECT s.id AS caller, s.name AS source, t.id AS callee, t.file_path AS target FROM edges e
      JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE e.kind IN ('calls', 'instantiates') AND s.name IN ('affectedCaller', 'keepCaller') ORDER BY s.name`;
    const rows = (db: SqliteDatabase) => ({ calls: db.prepare(calls).all(), refs: db.prepare(
      'SELECT reference_name, status, file_path FROM unresolved_refs ORDER BY file_path, reference_name',
    ).all() });
    const base = createDatabase(baseDbPath).db;
    let kept: Record<string, unknown>;
    try {
      const initial = rows(base);
      expect(initial.calls).toMatchObject([{ source: 'affectedCaller', target: 'affected.ts' }, { source: 'keepCaller', target: 'stable.ts' }]);
      expect(base.prepare(`SELECT 1 FROM nodes WHERE kind = 'class' AND file_path = 'hidden.ts' AND name = 'OriginalHidden'`).get()).toBeDefined();
      expect(base.prepare(`SELECT COUNT(*) AS n FROM raw_unresolved_refs
        WHERE file_path = 'hidden.ts' AND reference_name = 'stableTarget' AND reference_kind = 'calls'`).get()?.n).toBe(2);
      expect(base.prepare('SELECT path, population FROM reference_group ORDER BY path').all()).toEqual([
        { path: 'affected-caller.ts', population: 1 },
        { path: 'keep-caller.ts', population: 1 },
      ]);
      kept = initial.calls[1]!;
      base.pragma('journal_mode = DELETE');
    } finally { base.close(); }

    write('new.ts', 'export const unrelated = 2;\n');
    const run = (changed: string[], forceExactReplay = false) => replayOverlay({ workArea, checkoutRoot, baseDbPath,
      added: ['new.ts'], changed, deleted: [], verificationInputs: snapshot(checkoutRoot).inputs,
      measureReplayWork: true, forceExactReplay });
    const unchanged = await run([]);
    const stable = createDatabase(unchanged.stageDbPath, { readOnly: true }).db;
    try {
      attachBase(stable, baseDbPath);
      expect(rows(stable).calls).toMatchObject([{ source: 'affectedCaller', target: 'affected.ts' }, kept]);
    } finally { stable.close(); }

    write('affected.ts', 'export const NewWrapper = class changedTarget { run() {} };\n');
    const changed = await run(['affected.ts']);
    const exactReplay = await run(['affected.ts'], true);
    const fresh = await CodeGraph.init(checkoutRoot);
    try { expect((await fresh.indexAll()).success).toBe(true); }
    finally { fresh.close(); }
    const oracle = createDatabase(getDatabasePath(checkoutRoot), { readOnly: true }).db;
    const overlay = createDatabase(changed.stageDbPath, { readOnly: true }).db;
    const exact = createDatabase(exactReplay.stageDbPath, { readOnly: true }).db;
    try {
      attachBase(overlay, baseDbPath);
      attachBase(exact, baseDbPath);
      const final = rows(overlay);
      expect(final).toEqual(rows(oracle));
      expect(final).toEqual(rows(exact));
      expect(final.calls).toEqual([kept]);
      expect(final.refs).toContainEqual({ reference_name: 'changedTarget', status: 'failed', file_path: 'affected-caller.ts' });
    } finally {
      oracle.close();
      overlay.close();
      exact.close();
    }
    expect(unchanged.replayWork.groupReferencesAdmitted).toBe(2);
    expect(changed.replayWork.groupReferencesAdmitted).toBe(1);
    expect(changed.replayWork.groupRejections.contactChanged).toBe(1);
    expect(changed.replayWork.rawReferencesVisited).toBeLessThan(exactReplay.replayWork.rawReferencesVisited);
  } finally { fs.rmSync(workArea, { recursive: true, force: true }); }
});
