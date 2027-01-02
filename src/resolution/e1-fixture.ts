import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../index';
import { createDatabase } from '../db/sqlite-adapter';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';
import type { E1Row } from './e1-dependencies';

interface FixtureIndex {
  root: string;
  rows: E1Row[];
  reads: Record<string, number>;
}

async function index(root: string): Promise<void> {
  const graph = await CodeGraph.init(root);
  try {
    const result = await graph.indexAll();
    assert(result.success, 'stock indexing failed for the synthetic fixture');
  } finally {
    graph.close();
  }
}

function fixtureTree(edited: boolean): Record<string, string> {
  const padding = '// Padding keeps this file above the indexed source size.\n';
  const chosen = edited ? 'E1Right' : 'E1Left';
  return {
    'go.mod': 'module example.com/e1\n\ngo 1.22\n',
    'model/candidates.go': `package model

type E1Left struct{}
type E1Right struct{}
func (v *E1Left) Label() {}
func (v *E1Right) Label() {}
${edited ? 'func E1Needle() {}\n' : ''}`,
    'model/box.go': `package model\n\ntype E1Box struct { items []*${chosen} }\n`,
    'model/selected.go': `package model\n\nvar E1Selected = &${chosen}{}\n`,
    'model/use.go': `package model

func First(v *E1Box) { v.items[0].Label() }
func Second(v *E1Box) { v.items[0].Label() }
func Initializer() { E1Selected.Label() }
func Missing() { E1Needle() }
`,
    'api/types.go': `package api

type E1Inner struct{}
func (v *E1Inner) Probe() {}
type E1Outer struct { E1Inner }
`,
    'api/generated.pb.go': `package api\n\n${edited ? 'func (v *E1Outer) Probe() {}\n' : ''}${padding.repeat(Math.ceil((MAX_SOURCE_FILE_SIZE_BYTES + 1) / padding.length))}`,
    'caller/caller.go': `package caller

import "example.com/e1/api"

func First(v *api.E1Outer) { v.Probe() }
func Second(v *api.E1Outer) { v.Probe() }
`,
  };
}

function runFixture(scratch: string, edited: boolean): FixtureIndex {
  const tree = edited ? 'edited' : 'base';
  const root = path.join(scratch, tree);
  for (const [rel, content] of Object.entries(fixtureTree(edited))) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  const file = path.join(scratch, `${tree}.ndjson`);
  const run = spawnSync(process.execPath, [__filename, '--index', root], {
    env: { ...process.env, CODEGRAPH_E1_DEPENDENCIES: file, CODEGRAPH_RESOLVE_WORKERS: '0', GIT_NO_LAZY_FETCH: '1' },
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, `stock indexing child failed for ${tree}`);
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as E1Row);
  const stats = JSON.parse(fs.readFileSync(`${file}.stats.json`, 'utf8')) as {
    complete: boolean; rows: number; inventory: number; reads: Record<string, number>;
  };
  assert(stats.complete && stats.inventory > 0 && stats.inventory === stats.rows);
  assert.equal(rows.length, stats.inventory);
  assert.equal(new Set(rows.map((row) => row.id)).size, rows.length);
  return { root, rows, reads: stats.reads };
}

function reference(indexed: FixtureIndex, file: string, line: number, suffix: string): E1Row {
  const rows = indexed.rows.filter((row) => row.file === file && row.line === line && row.kind === 'calls' && row.name.endsWith(suffix));
  assert.equal(rows.length, 1, `fixture must produce exactly one ${file}:${line} call to ${suffix}`);
  return rows[0]!;
}

function binding(indexed: FixtureIndex, row: E1Row): string | null {
  if (row.targetId === null) {
    assert.equal(row.edges.length, 0);
    return null;
  }
  const { db } = createDatabase(path.join(indexed.root, '.codegraph', 'codegraph.db'), { readOnly: true });
  try {
    const edge = row.edges.find((emitted) => emitted.targetId === row.targetId);
    assert(edge, 'resolved reference must record its output edge');
    const saved = db.prepare('SELECT 1 FROM edges WHERE source = ? AND target = ? AND kind = ? AND line IS ? AND col IS ?')
      .get(row.sourceId, edge.targetId, edge.kind, edge.line, edge.column);
    assert(saved, 'resolved reference output must match a persisted edge');
    const target = db.prepare('SELECT qualified_name FROM nodes WHERE id = ?').get(row.targetId);
    assert.equal(typeof target?.qualified_name, 'string');
    return target.qualified_name as string;
  } finally {
    db.close();
  }
}

function keyIndex(row: E1Row, key: string[]): number {
  return row.keys.findIndex((observed) => JSON.stringify(observed) === JSON.stringify(key));
}

function requireSelection(row: E1Row, changed: string[] | string, label: string, drop: boolean): void {
  const keys = drop && Array.isArray(changed)
    ? row.keys.filter(([kind]) => kind !== changed[0]) : row.keys;
  const escapes = drop && typeof changed === 'string'
    ? row.escapes.filter((file) => file !== changed) : row.escapes;
  const selected = typeof changed === 'string'
    ? escapes.includes(changed)
    : keys.some((key) => JSON.stringify(key) === JSON.stringify(changed));
  assert(selected, `${label} control: changed stock binding is outside the affected set`);
}

function checkTiming(scratch: string, edited: FixtureIndex, rows: E1Row[]): void {
  const database = path.join(scratch, 'oracle-copy.db');
  const manifest = path.join(scratch, 'timing-refs.ndjson');
  fs.copyFileSync(path.join(edited.root, '.codegraph', 'codegraph.db'), database);
  fs.writeFileSync(manifest, rows.sort((a, b) => a.id - b.id).map((row) => `${JSON.stringify(row)}\n`).join(''));
  const run = spawnSync(process.execPath, [path.join(__dirname, 'e1-timing.js'), edited.root, database, manifest], {
    env: { ...process.env, CODEGRAPH_E1_DEPENDENCIES: '', CODEGRAPH_RESOLVE_PROFILE: '', GIT_NO_LAZY_FETCH: '1' },
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, 'subset timing child failed');
  const time = JSON.parse(run.stdout) as {
    complete: boolean; wallMs: number; rows: number; resolved: number; unresolved: number;
    removedEdges: number; existingFailed: number; replayedBindingDifferences: number;
  };
  assert(time.complete && time.wallMs > 0 && time.removedEdges === 1 && time.existingFailed === 1);
  assert.equal(time.rows, 2);
  assert.equal(time.resolved, 1);
  assert.equal(time.unresolved, 1);
  assert.equal(time.replayedBindingDifferences, 0);
}

function checkAbsent(base: FixtureIndex, edited: FixtureIndex, drop: boolean): void {
  const missing = reference(base, 'model/use.go', 6, 'E1Needle');
  const needle = ['go-name-any', 'E1Needle'];
  assert.equal(binding(base, missing), null);
  assert.match(binding(edited, reference(edited, 'model/use.go', 6, 'E1Needle')) ?? '', /E1Needle$/);
  assert(missing.negative.includes(keyIndex(missing, needle)), 'missing candidate must be marked negative');
  requireSelection(missing, needle, 'absent', drop);
}

function checkWarm(base: FixtureIndex, edited: FixtureIndex, drop: boolean): void {

  const type = ['go-type', 'model', 'E1Box'];
  const warmFirst = reference(base, 'model/use.go', 3, 'Label');
  const warmSecond = reference(base, 'model/use.go', 4, 'Label');
  assert.match(binding(base, warmSecond) ?? '', /E1Left::Label$/);
  assert.match(binding(edited, reference(edited, 'model/use.go', 4, 'Label')) ?? '', /E1Right::Label$/);
  // Indexed selectors go through goStructMembers. Plain `v.item.Label()`
  // takes the separate matcher that scans the struct declaration directly.
  assert(warmFirst.id < warmSecond.id);
  assert.equal(base.reads['goStructMembers:miss'], 1);
  assert.equal(base.reads['goStructMembers:hit'], 1);
  assert(keyIndex(warmFirst, type) >= 0);
  assert(!warmSecond.escapes.includes('model/box.go'));
  requireSelection(warmSecond, type, 'warm', drop);
}

function checkDirect(base: FixtureIndex, edited: FixtureIndex, drop: boolean): void {

  const direct = reference(base, 'caller/caller.go', 5, 'Probe');
  assert.match(binding(base, direct) ?? '', /E1Inner::Probe$/);
  assert.equal(binding(edited, reference(edited, 'caller/caller.go', 5, 'Probe')), null);
  assert((base.reads['direct:go-unread-methods-probe'] ?? 0) > 0);
  assert((base.reads['direct:go-unread-methods-memo'] ?? 0) > 0);
  requireSelection(direct, 'api/generated.pb.go', 'direct', drop);
  assert(reference(base, 'caller/caller.go', 6, 'Probe').escapes.includes('api/generated.pb.go'));
}

function checkInitializer(base: FixtureIndex, edited: FixtureIndex, drop: boolean): void {

  const value = ['go-package-value-type', 'model', 'E1Selected'];
  const valueBefore = reference(base, 'model/use.go', 5, 'Label');
  const valueAfter = reference(edited, 'model/use.go', 5, 'Label');
  assert.match(binding(base, valueBefore) ?? '', /E1Left::Label$/);
  assert.match(binding(edited, valueAfter) ?? '', /E1Right::Label$/);
  const before = valueBefore.answers?.find(([key, view]) => key === keyIndex(valueBefore, value) && view === 'goPackageValueType');
  const after = valueAfter.answers?.find(([key, view]) => key === keyIndex(valueAfter, value) && view === 'goPackageValueType');
  assert(before && after && before[3] !== after[3], 'the observed initializer type answer must change');
  requireSelection(valueBefore, value, 'initializer', drop);
}

const controls: Record<string, (base: FixtureIndex, edited: FixtureIndex, drop: boolean) => void> = {
  absent: checkAbsent,
  warm: checkWarm,
  direct: checkDirect,
  initializer: checkInitializer,
};

function detector(drop: string | undefined): void {
  if (drop !== undefined) assert(Object.hasOwn(controls, drop), 'unknown E1 control');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-e1-controls-'));
  const base = runFixture(scratch, false);
  const edited = runFixture(scratch, true);
  if (drop !== undefined) {
    controls[drop]!(base, edited, true);
    return;
  }
  for (const check of Object.values(controls)) check(base, edited, false);
  checkTiming(scratch, edited, [
    reference(edited, 'model/use.go', 6, 'E1Needle'),
    reference(edited, 'caller/caller.go', 5, 'Probe'),
  ]);
  console.log(JSON.stringify({ controls: 4, baseRows: base.rows.length, editedRows: edited.rows.length }));
}

if (require.main === module) {
  const mode = process.argv[2];
  if (mode === '--index') {
    void index(process.argv[3]!).catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
  } else {
    detector(mode === '--drop' ? process.argv[3] : undefined);
  }
}
