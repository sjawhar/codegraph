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

it('rechecks a changed Go package directory', async () => {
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
    expect(read(unchanged.stageDbPath, valueTarget)).toEqual([original]);

    // Only package configuration changes; the caller and both graph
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
  } finally {
    fs.rmSync(workArea, { recursive: true, force: true });
  }
});
