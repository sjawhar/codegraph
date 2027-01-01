/**
 * Resolver worker — one member of the parallel-resolution pool.
 *
 * Opens the project database READ-ONLY on its own connection and hosts a full
 * ReferenceResolver over it. The main thread partitions each resolution batch
 * into ordered chunks, fans them across the pool, and ADMITS the results
 * sequentially in chunk order — so edge insertion order (and every cleanup /
 * parking side effect) is identical to the single-threaded loop. Workers only
 * ever read; all writes stay on the main thread.
 *
 * Visibility note: the sequential baseline resolves every ref of a batch
 * against the DB state committed BEFORE that batch (edges persist after the
 * whole batch resolves). Workers read exactly that same committed state, so
 * per-ref inputs match the baseline ref-for-ref.
 */

// Compile cache FIRST — same worker-boot rationale as parse-worker.ts.
import '../compile-cache';

import { parentPort, threadId } from 'worker_threads';
import { createDatabase, SqliteDatabase } from '../db/sqlite-adapter';
import { QueryBuilder } from '../db/queries';
import { ReferenceResolver } from './index';
import { runSynthPassEvaluator, synthPassEvaluators } from './synthesis-pass-evaluators';
import { createYielder } from './cooperative-yield';
import { collectBeforeExit } from '../worker-teardown';
import type { ProjectScans } from './project-scans';
import { drainSyncWork, openWorkerSyncWork } from '../shared/sync-record';
import type { UnresolvedReference } from '../types';

if (!parentPort) {
  throw new Error('resolver-worker must be run as a worker thread');
}
const port = parentPort;
// Ruling 191a: this thread only resolves, so it counts all of its work and
// sends the counts with each result; the pool adds them to the main thread's
// sync record. The thread is never inside a shared sync (`inSharedSync()`).
openWorkerSyncWork();

let db: SqliteDatabase | null = null;
let queries: QueryBuilder | null = null;
let resolver: ReferenceResolver | null = null;

type InMessage =
  | { type: 'open'; dbPath: string; projectRoot: string; frameworks?: string[] }
  | { type: 'scans'; scans: ProjectScans }
  | { type: 'recycle'; id: number }
  | { type: 'resolve'; id: number; refs: UnresolvedReference[] }
  | { type: 'synth'; id: number; pass: string; capture?: boolean; goProof?: boolean }
  | { type: 'close' };

let dbPath: string | null = null;

port.on('message', (msg: InMessage) => {
  try {
    switch (msg.type) {
      case 'open': {
        const tOpen = Date.now();
        dbPath = msg.dbPath;
        const created = createDatabase(msg.dbPath, { readOnly: true });
        db = created.db;
        db.pragma('busy_timeout = 5000');
        db.pragma('cache_size = -32000');
        const tDb = Date.now();
        queries = new QueryBuilder(db);
        resolver = new ReferenceResolver(msg.projectRoot, queries);
        resolver.initialize(msg.frameworks);
        if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[pool-timing] worker open: db=${tDb - tOpen}ms init=${Date.now() - tDb}ms`);
        port.postMessage({ type: 'ready' });
        break;
      }
      case 'scans': {
        resolver?.adoptProjectScans(msg.scans);
        break;
      }
      case 'recycle': {
        // Close and reopen the read-only connection so the WAL checkpoints
        // the writer runs can advance past this reader's mark (see
        // QueryBuilder.rebind). Everything above the connection survives —
        // the resolver keeps its warm caches; prepared statements re-prepare
        // lazily. Runs only at the pool-idle boundary, so no query is in
        // flight on this connection.
        if (!queries || !dbPath) throw new Error('resolver-worker: recycle before open');
        try {
          db?.close();
        } catch { /* already closed */ }
        const reopened = createDatabase(dbPath, { readOnly: true });
        db = reopened.db;
        db.pragma('busy_timeout = 5000');
        db.pragma('cache_size = -32000');
        queries.rebind(db);
        port.postMessage({ type: 'recycled', id: msg.id });
        break;
      }
      case 'resolve': {
        if (!resolver) throw new Error('resolver-worker: resolve before open');
        const tRes = Date.now();
        const out = resolver.resolveListForAdmission(msg.refs);
        if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[pool-timing] worker resolve: ${msg.refs.length} refs in ${Date.now() - tRes}ms`);
        port.postMessage({
          type: 'result', id: msg.id, ...out, syncWork: drainSyncWork(), moduleConfigFiles: resolver.takeModuleConfigFiles(),
        });
        break;
      }
      case 'synth': {
        // Run one synthesis pass's evaluator against this worker's read-only
        // connection. Passes only READ (graph + source via the resolver's
        // context); their edges, and with capture their reads, proposals and
        // Go proof, are returned for the main thread's ordered merge and seal.
        // Async, with its own error propagation — a throwing pass reports
        // {type:'error'} and the main thread retries it sequentially.
        if (!resolver || !queries) throw new Error('resolver-worker: synth before open');
        const evaluator = synthPassEvaluators().find((e) => e.pass === msg.pass);
        if (!evaluator) throw new Error(`resolver-worker: unknown synth pass '${msg.pass}'`);
        const q = queries;
        const r = resolver;
        void (async () => {
          const t0 = Date.now();
          try {
            const run = await runSynthPassEvaluator(evaluator, {
              queries: q, ctx: r.getResolutionContext(), onYield: createYielder(),
              capture: msg.capture === true, goProof: msg.goProof === true,
            }, true);
            port.postMessage({
              type: 'synth-result', id: msg.id, ...run, ms: Date.now() - t0, syncWork: drainSyncWork(),
              moduleConfigFiles: r.takeModuleConfigFiles(),
            });
          } catch (err) {
            port.postMessage({
              type: 'error',
              id: msg.id,
              message: err instanceof Error ? err.message : String(err),
            });
          }
        })();
        break;
      }
      case 'close': {
        try {
          resolver?.dumpResolveProfile(`worker#${threadId}`);
        } catch { /* diagnostics never block shutdown */ }
        try {
          db?.close();
        } catch {
          /* already closed */
        }
        // No GC marking in flight when the thread ends (worker-teardown.ts).
        collectBeforeExit();
        process.exit(0);
        break;
      }
    }
  } catch (err) {
    port.postMessage({
      type: 'error',
      id: (msg as { id?: number }).id,
      message: err instanceof Error ? err.message : String(err),
    });
  }
});
