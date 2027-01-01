/**
 * c4's fixtures for the synthesis pass table (INFRA-6812 R9, D6, PR c4):
 * `TAIL_PASS_FIXTURES` holds one fixture for each pass on the c4 side of
 * `synthPassSplit` (computed from `SYNTH_PASSES` at run time, no list kept
 * here). Each fixture emits its named edge in a fresh index, and its meeting
 * edit changes that pass's edges in a fresh index, so the table's selector
 * control (drop the pass's re-run and parity must fail) can fail on it.
 */
import { afterEach, describe, expect, test } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import { synthPassSplit, type PassFixture } from './shared-synthesis-pass-fixtures';
import { TAIL_PASS_FIXTURES } from './shared-synthesis-pass-fixtures-tail';

/** The file the pass table adds to every fixture for its unrelated edit. */
const UNRELATED = { 'zz_unrelated/other.py': 'def other():\n    return 1\n' };

interface EdgeRow {
  sourceName: string;
  sourceQualified: string;
  sourceFile: string;
  targetName: string;
  targetQualified: string;
  targetFile: string;
  kind: string;
  synthesizedBy: string | null;
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function tree(files: Record<string, string | null>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-tail-fixture-'));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    if (text === null) continue;
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

/** Every synthesized edge of a fresh index of `files`. */
async function synthesizedEdges(files: Record<string, string | null>): Promise<EdgeRow[]> {
  const cg = await CodeGraph.init(tree(files), { silent: true });
  try {
    await cg.indexAll();
    const db = (cg as unknown as { db: { db: { prepare(sql: string): { all(): unknown[] } } } }).db.db;
    return db.prepare(
      `SELECT s.name sourceName, s.qualified_name sourceQualified, s.file_path sourceFile,
              t.name targetName, t.qualified_name targetQualified, t.file_path targetFile,
              e.kind kind, json_extract(e.metadata, '$.synthesizedBy') synthesizedBy
         FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
        WHERE json_extract(e.metadata, '$.synthesizedBy') IS NOT NULL
        ORDER BY e.id`
    ).all() as EdgeRow[];
  } finally {
    cg.close();
  }
}

const named = (name: string, plain: string, qualified: string): boolean => name === plain || name === qualified;

function matches(fixture: PassFixture, row: EdgeRow): boolean {
  const { edge } = fixture;
  return named(edge.source, row.sourceName, row.sourceQualified)
    && named(edge.target, row.targetName, row.targetQualified)
    && (edge.kind === undefined || edge.kind === row.kind)
    && (edge.synthesizedBy === undefined || edge.synthesizedBy === row.synthesizedBy);
}

/** The pass's edges as text: those with the fixture's `synthesizedBy`. */
function passEdges(fixture: PassFixture, rows: EdgeRow[]): string[] {
  return rows
    .filter(row => row.synthesizedBy === fixture.edge.synthesizedBy)
    .map(row => `${row.sourceFile}:${row.sourceQualified} -${row.kind}-> ${row.targetFile}:${row.targetQualified}`)
    .sort();
}

const c4Passes = synthPassSplit().c4;

test('the tail fixtures are exactly the c4 side of the split', () => {
  if (c4Passes.length === 0) throw new Error('UNKNOWN: the c4 side of the split is empty');
  expect(Object.keys(TAIL_PASS_FIXTURES).sort()).toEqual([...c4Passes].sort());
});

describe.each(c4Passes)('%s', pass => {
  test('its fixture emits the named edge in a fresh index', async () => {
    const fixture = TAIL_PASS_FIXTURES[pass];
    if (!fixture) throw new Error(`no tail fixture for ${pass}`);
    expect(fixture.edge.synthesizedBy, 'each tail fixture names the synthesizedBy of its edge').toBeTruthy();
    const rows = await synthesizedEdges({ ...fixture.files, ...UNRELATED });
    const hit = rows.filter(row => matches(fixture, row));
    expect(hit.length, `${pass}: ${JSON.stringify(fixture.edge)} among ${JSON.stringify(rows)}`).toBeGreaterThan(0);
  });

  test('its meeting edit changes the pass\'s edges in a fresh index', async () => {
    const fixture = TAIL_PASS_FIXTURES[pass];
    if (!fixture) throw new Error(`no tail fixture for ${pass}`);
    const before = passEdges(fixture, await synthesizedEdges({ ...fixture.files, ...UNRELATED }));
    const after = passEdges(fixture, await synthesizedEdges({ ...fixture.files, ...UNRELATED, ...fixture.meetingEdit }));
    expect(before.length, `${pass}: the base emits the pass's edges`).toBeGreaterThan(0);
    expect(after, `${pass}: the meeting edit must change the pass's edges`).not.toEqual(before);
  });
});
