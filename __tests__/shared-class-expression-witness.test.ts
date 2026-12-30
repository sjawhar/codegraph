import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { attachBase } from '../src/shared/attachment';
import { replayOverlay } from '../src/shared/replay';
import { snapshot } from '../src/shared/snapshot';

it.each([true, false])('reuses the actual class-expression view and invalidates a visibility change (base visible: %s)', async (visible) => {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-class-view-witness-'));
  const checkoutRoot = path.join(workArea, 'checkout');
  try {
    fs.mkdirSync(checkoutRoot);
    execFileSync('git', ['init', '-q', checkoutRoot]);
    const write = (file: string, contents: string) => fs.writeFileSync(path.join(checkoutRoot, file), contents);
    write('caller.ts', 'export function caller() { return target(); }\n');
    const target = (shown: boolean) => shown
      ? 'export function target() { return 1; }\n'
      : 'export const Wrapper = class target { run() {} };\n';
    const expected = (shown: boolean) => shown ? [{ file: 'target.ts' }] : [];
    write('target.ts', target(visible));
    write('class.ts', 'export const Other = class Hidden { run() {} };\n');
    const graph = await CodeGraph.init(checkoutRoot);
    try { expect((await graph.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true })).success).toBe(true); }
    finally { graph.close(); }
    const baseDbPath = path.join(workArea, 'base.db');
    fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
    const callTargets = `SELECT t.file_path AS file FROM edges e JOIN nodes s ON s.id = e.source
      JOIN nodes t ON t.id = e.target WHERE s.name = 'caller' AND e.kind IN ('calls', 'instantiates')`;
    const base = createDatabase(baseDbPath).db;
    try {
      expect(base.prepare(`SELECT 1 FROM nodes WHERE kind = 'class' AND name = 'Hidden'`).get()).toBeDefined();
      expect(base.prepare(callTargets).all()).toEqual(expected(visible));
      base.pragma('journal_mode = DELETE');
    } finally { base.close(); }
    const read = (database: string) => {
      const db = createDatabase(database, { readOnly: true }).db;
      try { attachBase(db, baseDbPath); return db.prepare(callTargets).all(); }
      finally { db.close(); }
    };
    write('unrelated.ts', 'export const extra = 1;\n');
    const stable = await replayOverlay({ workArea, checkoutRoot, baseDbPath, added: ['unrelated.ts'], changed: [], deleted: [],
      verificationInputs: snapshot(checkoutRoot).inputs });
    expect(read(stable.stageDbPath)).toEqual(expected(visible));

    write('target.ts', target(!visible));
    const changed = await replayOverlay({ workArea, checkoutRoot, baseDbPath, added: ['unrelated.ts'], changed: ['target.ts'], deleted: [],
      verificationInputs: snapshot(checkoutRoot).inputs });
    expect(read(changed.stageDbPath)).toEqual(expected(!visible));
    const fresh = await CodeGraph.init(checkoutRoot);
    try { expect((await fresh.indexAll()).success).toBe(true); }
    finally { fresh.close(); }
    const oracle = createDatabase(getDatabasePath(checkoutRoot), { readOnly: true }).db;
    try { expect(oracle.prepare(callTargets).all()).toEqual(expected(!visible)); }
    finally { oracle.close(); }
    const grouped = stable.replayWork.groupReferencesAdmitted;
    expect(stable.referenceReuse.reused + grouped).toBeGreaterThan(0);
    // The visible result can use a cohort; the filtered parked miss cannot.
    if (visible) {
      expect(grouped).toBeGreaterThan(0);
      expect(changed.replayWork.groupRejections.contactChanged).toBeGreaterThan(0);
    } else {
      expect(grouped).toBe(0);
      expect(stable.referenceReuse.reused).toBeGreaterThan(0);
    }
    expect(changed.replayWork.groupReferencesAdmitted).toBe(0);
    expect(changed.referenceReuse.invalidated).toBeGreaterThan(0);
  } finally { fs.rmSync(workArea, { recursive: true, force: true }); }
});
