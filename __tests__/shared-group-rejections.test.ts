import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { replayOverlay } from '../src/shared/replay';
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
