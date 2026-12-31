import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import CodeGraph, { DatabaseConnection, getDatabasePath } from '../src';
import { createDatabase, registerReplayFunction, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../src/file-limits';
import { contextReads, createInputReader, readResolverSource } from '../src/resolution/input-reader';
import { snapshot } from '../src/shared/snapshot';
import { replayOverlay } from '../src/shared/replay';
import { attachBase, attachImmutableBase } from '../src/shared/attachment';
import { installReplayEdges } from '../src/shared/replay-edges';
import { ReplayInputChecks } from '../src/shared/witnesses';

const fixtures: string[] = [];

afterEach(() => {
  for (const directory of fixtures.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-replay-'));
  fixtures.push(workArea);
  const checkoutRoot = path.join(workArea, 'checkout');
  fs.mkdirSync(checkoutRoot);
  execFileSync('git', ['init', '-q', checkoutRoot]);
  const put = (name: string, content: string) => fs.writeFileSync(path.join(checkoutRoot, name), content);
  put('caller.ts', `import { run } from './barrel';\nexport function caller() { return run(); }\n`);
  put('first.ts', 'export function run() { return 1; }\n');
  put('second.ts', 'export function run() { return 2; }\n');
  put('barrel.ts', `export { run } from './first';\n`);
  put('obsolete.ts', 'export function removed() {}\n');
  return { workArea, checkoutRoot, put };
}

async function index(root: string, captureRawFacts = false) {
  const graph = await CodeGraph.init(root);
  try {
    const result = await graph.indexAll({ captureRawFacts });
    expect(result.success).toBe(true);
    expect(result.filesErrored).toBe(0);
  } finally {
    graph.close();
  }
}

function calls(db: SqliteDatabase) {
  return db.prepare(`SELECT source.id AS caller, target.id AS callee, target.file_path AS path
    FROM edges e JOIN nodes source ON source.id = e.source JOIN nodes target ON target.id = e.target
    WHERE e.kind = 'calls' AND source.name = 'caller' ORDER BY target.file_path`).all();
}

function logicalGraph(db: SqliteDatabase) {
  return Object.fromEntries(Object.entries({
    files: ['modified_at', 'indexed_at'],
    nodes: ['rowid', 'updated_at'],
    edges: ['id'],
    unresolved_refs: ['id'],
    object_members: ['id'],
    synthesis_inputs: [],
  }).map(([table, omit]) => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all()
      .map(({ name }) => name as string).filter((name) => !omit.includes(name)).join(', ');
    return [table, db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`).all()];
  }));
}

it('rebinds an unchanged caller from raw facts without parsing its file or either callee', async () => {
  const { workArea, checkoutRoot, put } = fixture();
  await index(checkoutRoot, true);
  const baseDbPath = path.join(workArea, 'base.db');
  fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
  const base = createDatabase(baseDbPath);
  const before = calls(base.db);
  expect(before).toHaveLength(1);
  expect(before[0].path).toBe('first.ts');
  const callerId = before[0].caller;
  const oldCalleeId = before[0].callee;
  expect(base.db.prepare(`SELECT status FROM raw_unresolved_refs
    WHERE from_node_id = ? AND reference_name = 'run' AND reference_kind = 'calls'`).get(callerId))
    .toEqual({ status: 'pending' });
  base.db.pragma('journal_mode = DELETE');
  base.db.close();

  put('barrel.ts', `export { run } from './second';\n`);
  put('added.ts', `import { run } from './barrel';\nexport function extra() { return run(); }\n`);
  fs.unlinkSync(path.join(checkoutRoot, 'obsolete.ts'));
  const parsed: string[] = [];
  const { stageDbPath } = await replayOverlay({
    checkoutRoot, baseDbPath, workArea,
    added: ['added.ts'], changed: ['barrel.ts'], deleted: ['obsolete.ts'],
    verificationInputs: snapshot(checkoutRoot).inputs,
    onParse: (filePath: string) => parsed.push(filePath),
  });
  expect(parsed.sort()).toEqual(['added.ts', 'barrel.ts']);
  await index(checkoutRoot);
  const { db: stage } = createDatabase(stageDbPath, { readOnly: true });
  const { db: fresh } = createDatabase(getDatabasePath(checkoutRoot), { readOnly: true });
  try {
    attachBase(stage, baseDbPath);
    expect(stage.prepare('SELECT path FROM main.files ORDER BY path').all())
      .toEqual([{ path: 'added.ts' }, { path: 'barrel.ts' }]);
    expect(stage.prepare('SELECT id FROM main.nodes WHERE id IN (?, ?)').all(callerId, oldCalleeId)).toEqual([]);
    expect(stage.prepare('SELECT id FROM nodes WHERE id = ?').get(oldCalleeId)).toBeDefined();
    const after = calls(stage);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ caller: callerId, path: 'second.ts' });
    expect(after[0].callee).not.toBe(oldCalleeId);
    expect(stage.prepare('SELECT DISTINCT file_path FROM raw_unresolved_refs ORDER BY file_path').all())
      .toEqual([{ file_path: 'added.ts' }, { file_path: 'barrel.ts' }]);
    expect(logicalGraph(stage)).toEqual(logicalGraph(fresh));
  } finally {
    stage.close();
    fresh.close();
  }
});

it('refuses when the bytes read by the changed-file parser do not match the admitted input', async () => {
  const { workArea, checkoutRoot, put } = fixture();
  await index(checkoutRoot, true);
  const baseDbPath = path.join(workArea, 'base.db');
  fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
  const base = createDatabase(baseDbPath);
  base.db.pragma('journal_mode = DELETE');
  base.db.close();
  put('barrel.ts', `export { run } from './second';\n`);
  const verificationInputs = snapshot(checkoutRoot).inputs;
  put('barrel.ts', `export { run } from './first';\n`);
  // Ruling 136 §5: the checkout changed during the sync, which refuses and publishes nothing (B1Lead, tax8).
  await expect(replayOverlay({
    checkoutRoot, baseDbPath, workArea, added: [], changed: ['barrel.ts'], deleted: [], verificationInputs,
  })).rejects.toMatchObject({ name: 'RetryOrRefuse', reason: 'checkout-changed-during-sync', condition: 'concurrent-change',
    cause: expect.objectContaining({ message: expect.stringMatching(/input changed.*barrel\.ts/i) }) });
});

it.each(['resolver', 'detection', 'resolver source'] as const)('refuses a verified source lost during a %s replay read', mode => {
  const { checkoutRoot, put } = fixture();
  const admitted = snapshot(checkoutRoot);
  const source = "export { run } from './first';\n";
  const checks = new ReplayInputChecks(checkoutRoot, (file, bytes) =>
    file === 'barrel.ts' && bytes.equals(Buffer.from(source)));
  const input = createInputReader(checkoutRoot, checks.record, { probe: checks.probe, verifyText: checks.verifyText });
  const read = () => {
    switch (mode) {
      case 'resolver': return contextReads(input).readFile('barrel.ts');
      case 'detection': return input.readText('barrel.ts', { profile: 'detection' });
      case 'resolver source': return readResolverSource(input, 'barrel.ts', MAX_SOURCE_FILE_SIZE_BYTES).bytes?.toString('latin1') ?? null;
    }
  };
  expect(read()).toBe(source);
  expect(checks.hasVerifiedBytes('barrel.ts')).toBe(true);

  fs.unlinkSync(path.join(checkoutRoot, 'barrel.ts'));
  expect(read()).toBeNull();
  put('barrel.ts', source);
  expect(snapshot(checkoutRoot).inputs).toEqual(admitted.inputs);
  expect(() => checks.observed()).toThrow(/input changed.*barrel\.ts/i);
});

it('rolls back base-edge activation with the SQL transaction and never reveals an inactive old payload', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-replay-rollback-'));
  fixtures.push(dir);
  const basePath = path.join(dir, 'base.db');
  const base = DatabaseConnection.initialize(basePath);
  try {
    const db = base.getDb();
    db.pragma('foreign_keys = OFF');
    db.exec(`INSERT INTO edges (source, target, kind, metadata) VALUES ('caller', 'callee', 'calls', '{"base":true}')`);
    db.pragma('journal_mode = DELETE');
  } finally {
    base.close();
  }
  const stage = DatabaseConnection.initialize(path.join(dir, 'stage.db'));
  try {
    const sql = stage.getDb();
    sql.pragma('foreign_keys = OFF');
    attachImmutableBase(sql, basePath);
    const db = installReplayEdges(sql, (name, fn) => registerReplayFunction(sql, name, fn));
    const add = db.prepare(`INSERT OR IGNORE INTO edges (source, target, kind, metadata) VALUES ('caller', 'callee', 'calls', ?)`);
    const visible = db.prepare('SELECT metadata FROM edges');
    expect(() => db.transaction(() => {
      add.run('{"base":true}');
      expect(visible.all()).toEqual([{ metadata: '{"base":true}' }]);
      throw new Error('abort replay batch');
    })()).toThrow('abort replay batch');
    expect(visible.all()).toEqual([]);
    add.run('{"replacement":true}');
    add.run('{"base":true}');
    expect(visible.all()).toEqual([{ metadata: '{"replacement":true}' }]);
    db.exec('DELETE FROM edges');
    expect(visible.all()).toEqual([]);
  } finally {
    stage.close();
  }
});
