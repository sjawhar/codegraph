import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { attachBase } from '../src/shared/attachment';
import { replayOverlay } from '../src/shared/replay';
import { snapshot } from '../src/shared/snapshot';

const temp: string[] = [];
afterEach(() => {
  for (const root of temp.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it('reuses a proven call while a formerly absent name is resolved against new candidates', async () => {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-reference-witness-'));
  temp.push(workArea);
  const checkoutRoot = path.join(workArea, 'checkout');
  fs.mkdirSync(checkoutRoot);
  execFileSync('git', ['init', '-q', checkoutRoot]);
  fs.writeFileSync(path.join(checkoutRoot, 'calls.ts'), `function fixedTarget() { return 1; }
export function keepCaller() { return fixedTarget(); }
export function newCaller() { return lateTarget(); }
`);
  const base = await CodeGraph.init(checkoutRoot);
  try {
    expect((await base.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true })).success).toBe(true);
  } finally { base.close(); }
  const baseDbPath = path.join(workArea, 'base.db');
  fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
  const baseDb = createDatabase(baseDbPath).db;
  try {
    expect(baseDb.prepare("SELECT status FROM unresolved_refs WHERE reference_name = 'lateTarget'").get()).toMatchObject({ status: 'failed' });
    // Exercise the per-reference receipt independently of cohort admission.
    expect(baseDb.prepare('DELETE FROM reference_group_schedule WHERE version = 1').run().changes).toBe(1);
    baseDb.pragma('journal_mode = DELETE');
  } finally { baseDb.close(); }

  fs.writeFileSync(path.join(checkoutRoot, 'new.ts'), 'export function lateTarget() { return 2; }\n');
  const result = await replayOverlay({
    checkoutRoot, baseDbPath, workArea, added: ['new.ts'], changed: [], deleted: [],
    verificationInputs: snapshot(checkoutRoot).inputs,
  });
  expect(result.referenceReuse).toBeDefined();
  expect(result.referenceReuse).toMatchObject({ reused: 1, invalidated: 1, resolved: 1 });
  expect(result.replayWork.groupReferencesAdmitted).toBe(0);
  expect(result.referenceWrites.omitted).toBe(2);
  expect(result.referenceWrites.deleted).toBe(0);
  const overlay = createDatabase(result.stageDbPath, { readOnly: true }).db;
  try {
    attachBase(overlay, baseDbPath);
    const calls = `SELECT s.name AS caller, t.name AS callee FROM edges e
      JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE e.kind = 'calls' ORDER BY caller, callee`;
    const expected = [{ caller: 'keepCaller', callee: 'fixedTarget' }, { caller: 'newCaller', callee: 'lateTarget' }];
    expect(overlay.prepare(calls).all()).toEqual(expected);
    const fresh = await CodeGraph.init(checkoutRoot);
    try { expect((await fresh.indexAll()).success).toBe(true); } finally { fresh.close(); }
    const freshDb = createDatabase(getDatabasePath(checkoutRoot), { readOnly: true }).db;
    try { expect(freshDb.prepare(calls).all()).toEqual(expected); } finally { freshDb.close(); }
  } finally { overlay.close(); }
});

it('does not reuse the old import-derived call after an inherited compiler alias changes', async () => {
  const workArea = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-reference-alias-'));
  temp.push(workArea);
  const checkoutRoot = path.join(workArea, 'checkout');
  fs.mkdirSync(checkoutRoot);
  execFileSync('git', ['init', '-q', checkoutRoot]);
  fs.writeFileSync(path.join(checkoutRoot, 'tsconfig.json'), JSON.stringify({ extends: './alias.json' }));
  const config = path.join(checkoutRoot, 'alias.json');
  const writeAlias = (target: string) => fs.writeFileSync(config,
    JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@target': [`./${target}`] } } }));
  writeAlias('first');
  fs.writeFileSync(path.join(checkoutRoot, 'caller.ts'), "import { run } from '@target';\nexport function caller() { run(); }\n");
  fs.writeFileSync(path.join(checkoutRoot, 'first.ts'), 'export function run() { return 1; }\n');
  fs.writeFileSync(path.join(checkoutRoot, 'second.ts'), 'export function run() { return 2; }\n');
  const graph = await CodeGraph.init(checkoutRoot);
  try {
    expect((await graph.indexAll({ captureRawFacts: true, captureReferenceWitnesses: true })).success).toBe(true);
  } finally { graph.close(); }
  const baseDbPath = path.join(workArea, 'base.db');
  fs.renameSync(getDatabasePath(checkoutRoot), baseDbPath);
  const target = `SELECT t.file_path AS file FROM edges e JOIN nodes s ON s.id = e.source
    JOIN nodes t ON t.id = e.target WHERE e.kind = 'calls' AND s.name = 'caller' AND t.name = 'run'`;
  const base = createDatabase(baseDbPath).db;
  try {
    expect(base.prepare(target).all()).toEqual([{ file: 'first.ts' }]);
    base.pragma('journal_mode = DELETE');
  } finally { base.close(); }

  writeAlias('second');
  const parsed: string[] = [];
  const result = await replayOverlay({
    checkoutRoot, baseDbPath, workArea, added: [], changed: [], deleted: [],
    verificationInputs: snapshot(checkoutRoot).inputs, onParse: (file) => parsed.push(file),
  });
  expect(parsed).toEqual([]);
  const overlay = createDatabase(result.stageDbPath, { readOnly: true }).db;
  try {
    attachBase(overlay, baseDbPath);
    expect(overlay.prepare(target).all()).toEqual([{ file: 'second.ts' }]);
    expect(overlay.prepare("SELECT file_path FROM nodes WHERE name = 'run' ORDER BY file_path").all())
      .toEqual([{ file_path: 'first.ts' }, { file_path: 'second.ts' }]);
  } finally { overlay.close(); }
});
