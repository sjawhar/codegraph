import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';

function fixtureRoot(): string {
  return fs.mkdtempSync(path.join(__dirname, '../node_modules/.shared-synthesis-proposals-'));
}

function writeSocketPair(root: string, serverMarker: boolean, suffix = ''): void {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'receive.ts'), [
    "import { EventEmitter } from 'events';",
    'export const socket = new EventEmitter();',
    'export function receive() {}',
    `socket.on('denomination${suffix}', receive);`,
    serverMarker ? 'const server = new Server();' : '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'send.ts'), [
    "import { socket } from './receive';",
    `export function send() { socket.emit('denomination${suffix}'); }`,
  ].join('\n'));
}

async function index(root: string, capture: boolean): Promise<void> {
  const graph = await CodeGraph.init(root);
  try {
    expect(await graph.indexAll({ captureRawFacts: capture, captureReferenceWitnesses: capture }))
      .toMatchObject({ success: true, filesErrored: 0 });
  } finally {
    graph.close();
  }
}

function winningSocketCall(db: SqliteDatabase) {
  const calls = db.prepare(`SELECT e.source, e.target, e.line, e.col, json_extract(e.metadata, '$.synthesizedBy') AS producer
    FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE s.file_path = 'send.ts' AND s.name = 'send' AND t.file_path = 'receive.ts' AND t.name = 'receive'
      AND e.kind = 'calls' AND e.provenance = 'heuristic'`).all();
  expect(calls).toHaveLength(1);
  return calls[0] as { source: string; target: string; line: number; col: number | null; producer: string };
}

it('seals the losing proposal that a fresh index selects after the first is removed', async () => {
  const root = fixtureRoot();
  const baseRoot = path.join(root, 'base');
  const editedRoot = path.join(root, 'edited');
  writeSocketPair(baseRoot, true);
  writeSocketPair(editedRoot, false);
  await index(baseRoot, true);
  await index(editedRoot, false);
  const base = createDatabase(getDatabasePath(baseRoot), { readOnly: true }).db;
  const fresh = createDatabase(getDatabasePath(editedRoot), { readOnly: true }).db;
  try {
    const winner = winningSocketCall(base);
    expect(winner).toMatchObject({ producer: 'event-bus', line: 2, col: 25 });
    expect(winningSocketCall(fresh)).toEqual({ source: winner.source, target: winner.target,
      producer: 'event-emitter', line: 2, col: null });
    const receipt = base.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'synthesis_proposals'").get();
    expect(receipt, 'shared base sealed the pre-deduplication proposals').toBeDefined();
  } finally {
    fresh.close();
    base.close();
  }
});
