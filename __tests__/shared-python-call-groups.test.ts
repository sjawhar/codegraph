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

it('preserves local and qualified Python calls while retargeting an edited alias', async () => {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-python-groups-'));
  const checkoutRoot = path.join(workArea, 'checkout');
  try {
    fs.mkdirSync(checkoutRoot);
    execFileSync('git', ['init', '-q', checkoutRoot]);
    const write = (file: string, text: string) => fs.writeFileSync(path.join(checkoutRoot, file), text);
    write('first.py', 'def action():\n    return 1\n');
    write('second.py', 'def action():\n    return 2\n');
    write('aliased.py', 'import first\n\ndef imported_call():\n    return first.action()\n');
    write('builtin_name.py', 'def builtin_name():\n    return get()\n');
    write('kept.py', 'def local_target():\n    return 1\n\ndef kept():\n    return local_target()\n');
    const edited = (target: string) => `from ${target} import action as run\n\ndef edited():\n    return run()\n`;
    write('edited.py', edited('first'));
    const build = async (capture: boolean) => {
      const graph = await CodeGraph.init(checkoutRoot);
      try { expect((await graph.indexAll({ captureRawFacts: capture, captureReferenceWitnesses: capture })).success).toBe(true); }
      finally { graph.close(); }
    };
    await build(true);
    const baseDbPath = path.join(workArea, 'base.db');
    fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
    const base = createDatabase(baseDbPath).db;
    const calls = (db: SqliteDatabase) => db.prepare(`SELECT s.id AS callerId, s.name AS caller, t.id AS targetId, t.file_path AS target
      FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE e.kind = 'calls' AND s.name IN ('kept','edited','imported_call') ORDER BY s.name`).all();
    let untouchedCalls: unknown[];
    try {
      expect(base.prepare(`SELECT DISTINCT path FROM reference_group
        WHERE path IN ('aliased.py', 'builtin_name.py', 'kept.py') ORDER BY path`).all())
        .toEqual([{ path: 'aliased.py' }, { path: 'kept.py' }]);
      const before = calls(base);
      expect(before).toMatchObject([
        { caller: 'edited', target: 'first.py' },
        { caller: 'imported_call', target: 'first.py' },
        { caller: 'kept', target: 'kept.py' },
      ]);
      untouchedCalls = before.slice(1);
      base.pragma('journal_mode = DELETE');
    } finally { base.close(); }

    write('edited.py', edited('second'));
    const options = { workArea, checkoutRoot, baseDbPath, added: [], changed: ['edited.py'], deleted: [],
      verificationInputs: snapshot(checkoutRoot).inputs, measureReplayWork: true };
    const shared = await replayOverlay(options);
    const fallback = await replayOverlay({ ...options, forceExactReplay: true });
    await build(false);
    const oracle = createDatabase(getDatabasePath(checkoutRoot), { readOnly: true }).db;
    const candidate = createDatabase(shared.stageDbPath, { readOnly: true }).db;
    const exact = createDatabase(fallback.stageDbPath, { readOnly: true }).db;
    try {
      attachBase(candidate, baseDbPath);
      attachBase(exact, baseDbPath);
      const after = calls(candidate);
      expect(after).toMatchObject([
        { caller: 'edited', target: 'second.py' },
        { caller: 'imported_call', target: 'first.py' },
        { caller: 'kept', target: 'kept.py' },
      ]);
      expect(after.slice(1)).toEqual(untouchedCalls);
      expect(after).toEqual(calls(oracle));
      expect(after).toEqual(calls(exact));
    } finally { exact.close(); candidate.close(); oracle.close(); }
    expect(shared.replayWork.groupReferencesAdmitted).toBe(1);
    expect(shared.referenceReuse.resolved).toBeGreaterThan(0);
    expect(shared.replayWork.rawReferencesVisited).toBeLessThan(fallback.replayWork.rawReferencesVisited);
  } finally { fs.rmSync(workArea, { recursive: true, force: true }); }
});
