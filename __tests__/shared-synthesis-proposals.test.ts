import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { admitSynthesisProposal, SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import { openSynthesisProposalReceipt } from '../src/shared/synthesis-proposals';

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

it.each([0, 12])('seals the later winner with %i unrelated socket pairs', async unrelated => {
  const root = fixtureRoot();
  const baseRoot = path.join(root, 'base');
  const editedRoot = path.join(root, 'edited');
  writeSocketPair(baseRoot, true);
  writeSocketPair(editedRoot, false);
  for (let i = 0; i < unrelated; i++) {
    writeSocketPair(path.join(baseRoot, `channel-${i}`), true, `-other-${i}`);
    writeSocketPair(path.join(editedRoot, `channel-${i}`), false, `-other-${i}`);
  }
  await index(baseRoot, true);
  await index(editedRoot, false);
  const base = createDatabase(getDatabasePath(baseRoot), { readOnly: true }).db;
  const fresh = createDatabase(getDatabasePath(editedRoot), { readOnly: true }).db;
  try {
    const winner = winningSocketCall(base);
    expect(winner).toMatchObject({ producer: 'event-bus', line: 2, col: 25 });
    const editedWinner = winningSocketCall(fresh);
    expect(editedWinner).toEqual({ source: winner.source, target: winner.target,
      producer: 'event-emitter', line: 2, col: null });
    const registry = SYNTH_PASSES.map(pass => pass.name);
    expect(openSynthesisProposalReceipt(fresh, registry, 'main')).toBeUndefined();
    expect(openSynthesisProposalReceipt(base, registry.toReversed(), 'main')).toBeUndefined();
    const prepare = vi.spyOn(base, 'prepare');
    const receipt = openSynthesisProposalReceipt(base, registry, 'main');
    const statements = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockRestore();
    expect(receipt).toBeDefined();
    const contenders = receipt!.seek(winner.source, winner.target);
    expect(contenders?.map(row => row.pass)).toEqual(['tierEdges', 'emitterEdges']);
    expect(contenders?.[0]?.edge).toMatchObject({ source: winner.source, target: winner.target,
      line: winner.line, column: winner.col, metadata: { synthesizedBy: winner.producer } });
    const replacement = admitSynthesisProposal(contenders![1]!.edge, () => false, {});
    expect(replacement).toBeDefined();
    expect({ source: replacement!.source, target: replacement!.target,
      producer: replacement!.metadata?.synthesizedBy, line: replacement!.line,
      col: replacement!.column ?? null }).toEqual(editedWinner);
    expect(receipt!.seek(winner.source, 'absent-target')).toEqual([]);

    const sql = statements.find(statement => statement.includes('FROM main.synthesis_proposals'));
    expect(sql).toBeDefined();
    const steps = base.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(`${winner.source}>${winner.target}`).map(row => row.detail);
    expect(steps).toEqual([expect.stringMatching(/SEARCH (?:main\.)?synthesis_proposals USING PRIMARY KEY \(pair_key=\?\)/)]);
    const population = base.prepare('SELECT count(DISTINCT pair_key) AS total FROM main.synthesis_proposals').get()?.total;
    expect(population).toBeGreaterThanOrEqual(unrelated + 1);
  } finally {
    fresh.close();
    base.close();
  }
});
