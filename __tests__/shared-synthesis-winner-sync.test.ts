import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { expectCheckFailure } from '../scripts/shared-graph/check-failure.mjs';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import CodeGraph from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import { EMITTER_PASS } from '../src/resolution/event-emitter-synthesizer';
import { attachImmutableBase } from '../src/shared/attachment';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as bundleSynthesis from '../src/shared/replay-bundle-synthesis';
import { attachPriorOverlay } from '../src/shared/replay-extraction';
import { openPriorSynthesisProposals } from '../src/shared/replay-synthesis-proposals';
import * as replay from '../src/shared/replay';
import { type SynthesisPair } from '../src/shared/scoped-synthesis';
import { generationDirectory, openSharedIndex, overlayPath } from '../src/shared/store';
import { openSynthesisProposalReceipt, type SynthesisProposalReceipt } from '../src/shared/synthesis-proposals';
import type { Edge } from '../src/types';

const registry = SYNTH_PASSES.map(({ name }) => name);
const listenerFile = 'listen.ts';
const listenerImport = "import { bus, receive } from './receive';\n";
const alphaListener = "bus.on('alpha', receive);\n";
const zuluListener = "bus.on('zulu', receive);\n";
const send = "import { bus } from './receive';\nexport function send() { bus.emit('zulu'); bus.emit('alpha'); }\n";
const receive = "import { EventEmitter } from 'events';\nexport const bus = new EventEmitter();\nexport function receive() {}\n";

interface CallPayload extends SynthesisPair {
  kind: Edge['kind'];
  line: number | null;
  column: number | null;
  provenance: Edge['provenance'];
  metadata: Edge['metadata'];
}

function identity({ source, target, kind, line, column }: Edge) {
  return { source, target, kind, line: line ?? null, column: column ?? null };
}

function payload(edge: Edge): CallPayload {
  return { ...identity(edge), provenance: edge.provenance, metadata: edge.metadata };
}

function visibleCalls(db: SqliteDatabase, { source, target }: SynthesisPair) {
  return db.prepare(`SELECT source, target, kind, line, col AS column, provenance, metadata
    FROM edges WHERE source = ? AND target = ? AND kind = 'calls'`).all(source, target)
    .map(({ metadata, ...edge }) => ({ ...edge, metadata: metadata === null ? null : JSON.parse(metadata) }));
}

function candidates(receipt: SynthesisProposalReceipt | undefined, { source, target }: SynthesisPair) {
  const proposals = receipt?.seek(source, target);
  if (!proposals?.length) throw new Error('The sealed receipt did not return the emitter candidates');
  const ordered = proposals.map(({ pass, edge, order }) => {
    expect(pass).toBe(EMITTER_PASS);
    expect(order?.file).toBe('send.ts');
    if (!order) throw new Error('The emitter candidate has no source order');
    expect(order.offset).toBe(send.indexOf(`.emit('${order.partition}')`));
    return { order, edge };
  }).sort((left, right) => left.order.offset - right.order.offset);
  return ordered.map(({ edge }) => payload(edge));
}

it.runIf(process.platform === 'linux')('replaces and restores a same-identity emitter winner through two keyed publications', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-synthesis-winner-'));
  const root = path.join(scratch, 'checkout');
  const config = path.join(scratch, 'config');
  const store = path.join(scratch, 'store');
  const repo = 'github.com/example/synthesis-winner';
  // This source-only test does not use ranked search or the bundled native scorer.
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
    vi.stubEnv('XDG_CONFIG_HOME', config);
    vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
    vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
    fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
      store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
    }));
    fs.writeFileSync(path.join(root, 'send.ts'), send);
    fs.writeFileSync(path.join(root, 'receive.ts'), receive);
    fs.writeFileSync(path.join(root, listenerFile), listenerImport + zuluListener + alphaListener);
    git(root, ['init', '-q', '--initial-branch=main']);
    git(root, ['config', 'core.autocrlf', 'false']);
    git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
    git(root, ['add', '.']);
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);

    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('The shared fixture was not configured');
    const { generation } = await buildBase(repo);
    expect(await initShared(checkout)).toBe(generation);
    const basePath = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
    const base = createDatabase(basePath, { readOnly: true }).db;
    const nodeId = (file: string, name: string): string => {
      const rows = base.prepare("SELECT id FROM nodes WHERE file_path = ? AND name = ? AND kind = 'function'").all(file, name);
      expect(rows).toHaveLength(1);
      return rows[0]!.id;
    };
    const pair = { source: nodeId('send.ts', 'send'), target: nodeId('receive.ts', 'receive') };
    const call = { ...pair, kind: 'calls', line: 2, column: null, provenance: 'heuristic' };
    const winner = (event: string, registrationLine: number) => ({ ...call,
      metadata: { synthesizedBy: 'event-emitter', event, registeredAt: `${listenerFile}:${registrationLine}` },
    });
    const zulu = winner('zulu', 2);
    const alpha = winner('alpha', 3);
    const restored = winner('zulu', 4);
    try {
      expect(candidates(openSynthesisProposalReceipt(base, registry, 'main'), pair)).toEqual([zulu, alpha]);

      // Wrong precedence changes only the metadata of this one edge. The same graph comparator must reject it.
      const controlPath = path.join(scratch, 'runner-up.db');
      fs.copyFileSync(basePath, controlPath);
      fs.chmodSync(controlPath, 0o600);
      const control = createDatabase(controlPath).db;
      try {
        control.exec('BEGIN');
        try {
          expect(control.prepare(`UPDATE edges SET metadata = ?
            WHERE source = ? AND target = ? AND kind = ? AND line = ? AND col IS NULL`)
            .run(JSON.stringify(alpha.metadata), pair.source, pair.target, call.kind, call.line).changes).toBe(1);
          expect(visibleCalls(control, pair)).toEqual([alpha]);
          const failure = expectCheckFailure(() => compareRows(base, control, 'main', 'runner-up precedence', { only: ['edges'] }),
            'ROW_MISMATCH', { check: 'rows.payload' });
          expect(failure.detail.table).toBe('edges');
        } finally { control.exec('ROLLBACK'); }
        compareRows(base, control, 'main', 'restored precedence control', { only: ['edges'] });
      } finally { control.close(); }
      expect(visibleCalls(base, pair)).toEqual([zulu]);
    } finally { base.close(); }

    const replayOverlay = replay.replayOverlay;
    const replayRuns: Array<{ previousOverlayPath?: string; result: replay.OverlayReplay }> = [];
    vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
      const result = await replayOverlay({ ...options, measureReplayWork: true });
      replayRuns.push({ previousOverlayPath: options.previousOverlayPath, result });
      return result;
    });
    const settle = bundleSynthesis.settleBundleSynthesis;
    const settlements: bundleSynthesis.BundleSynthesisResult[] = [];
    const boundaries: Array<{ before?: CallPayload; after?: CallPayload; visible: unknown[] }> = [];
    vi.spyOn(bundleSynthesis, 'settleBundleSynthesis').mockImplementation(async (db, queries, context, input) => {
      const result = await settle(db, queries, context, {
        ...input,
        async apply(phase, pairs) {
          const result = await input.apply(phase, pairs);
          if (phase === 'registry') {
            const delta = pairs.find(({ source, target }) => source === pair.source && target === pair.target);
            boundaries.push({ before: delta?.before && payload(delta.before), after: delta?.after && payload(delta.after),
              visible: visibleCalls(db, pair) });
          }
          return result;
        },
      });
      settlements.push(result);
      return result;
    });

    const withoutZulu = listenerImport + '// zulu is suspended\n' + alphaListener;
    for (const { name, text, before, after, receipt, predecessor } of [
      { name: 'withdraw', text: withoutZulu, before: zulu, after: alpha, receipt: [alpha], predecessor: undefined },
      { name: 'restore', text: withoutZulu + zuluListener, before: alpha, after: restored,
        receipt: [restored, alpha], predecessor: overlayPath(checkout) },
    ]) {
      fs.writeFileSync(path.join(root, listenerFile), text);
      expect(git(root, ['diff', '--name-only']).trim()).toBe(listenerFile);
      const freshRoot = path.join(scratch, name);
      fs.mkdirSync(freshRoot);
      for (const file of ['send.ts', 'receive.ts', listenerFile]) {
        fs.copyFileSync(path.join(root, file), path.join(freshRoot, file));
      }
      const fresh = await CodeGraph.init(freshRoot, { silent: true });
      try {
        expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
        const oracle = fresh['db'].getDb();
        const expected = visibleCalls(oracle, pair);
        expect(expected, `${name}: fresh winner`).toEqual([after]);

        expect(await syncShared(checkout)).toBe(generation);
        expect(replayRuns, name).toHaveLength(1);
        const run = replayRuns.pop()!;
        const execution = run.result.replayWork.dependencyExecution;
        expect(execution, `${name}: ${execution?.reason ?? 'missing keyed work'}`).toMatchObject({ route: 'keyed', donorBytes: 0 });
        expect(run.previousOverlayPath).toBe(predecessor);
        expect(run.result.publication?.kind).toBe('patched');
        expect(execution!.exactAttempts).toBeGreaterThan(0);
        expect(settlements, name).toHaveLength(1);
        const settlement = settlements.pop()!;
        expect(settlement.work.emitter.partitions).toBeGreaterThan(0);
        expect(settlement.work.priorProposals.baseRows).toBeGreaterThan(0);
        if (predecessor) expect(settlement.work.priorProposals.overlayRows).toBeGreaterThan(0);
        expect(boundaries.splice(0), `${name}: registry visibility`).toEqual([{ before, after, visible: expected }]);

        const { connection, status } = openSharedIndex(checkout);
        try {
          expect(status).toMatchObject({ state: 'ready', generation, differences: 1 });
          if (!connection) throw new Error('The published graph could not be reopened');
          const published = connection.getDb();
          expect(visibleCalls(published, pair), `${name}: reopened winner`).toEqual(expected);
          compareRows(oracle, published, 'temp', `${name}: reopened graph`, { only: ['edges'], ordered: true });
        } finally { connection?.close(); }

        const reader = createDatabase(':memory:').db;
        try {
          attachImmutableBase(reader, basePath);
          attachPriorOverlay(reader, overlayPath(checkout));
          expect(candidates(openPriorSynthesisProposals(reader, registry), pair), `${name}: reopened receipt`).toEqual(receipt);
        } finally { reader.close(); }
      } finally { fresh.close(); }
    }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}, 90_000);
