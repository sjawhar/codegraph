/**
 * ParseWorkerPool — the worker pool that parses files across cores during a full
 * `codegraph index` (issue #1015). These tests drive the pool's queue / growth /
 * recycle / crash-recovery / timeout / teardown logic with INJECTED fake
 * workers, so they exercise the real scheduling code without spawning threads or
 * needing a built dist.
 *
 * End-to-end behavior with real worker threads (each worker owns a tree-sitter
 * WASM heap and runs extractFromSource) is covered by the extraction suite
 * against a real temp project; here we pin the orchestration that makes the
 * parallelism safe.
 */
import { describe, it, expect } from 'vitest';
import * as net from 'net';
import * as path from 'path';
import { Worker } from 'worker_threads';
import { ParseWorkerPool, parseWindowSize, resolveParseBudgetMs, resolveParsePoolSize, resolveParseTimeoutMs, workersWorthStarting, type ParsePoolWorker, type ParseTask } from '../src/extraction/parse-pool';
import type { Language, ExtractionResult } from '../src/types';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface ParseMsg { type: 'parse'; id: number; filePath: string; content: string; language: Language }
type Action = { result: ExtractionResult; parseMs?: number } | { crash: true } | { hang: true } | { wait: Promise<ExtractionResult> };

/**
 * Fake worker speaking the same {load-grammars → grammars-loaded} /
 * {parse → parse-result} protocol as the real parse-worker. `behavior` decides
 * per parse whether to return a result, crash (exit≠0), hang (never reply —
 * exercises the timeout), or wait on a promise (hold a parse in-flight to
 * observe concurrency). Emits 'grammars-loaded' on a macrotask so the pool has
 * wired its listeners first.
 */
class FakeWorker implements ParsePoolWorker {
  private msgCb?: (m: unknown) => void;
  private exitCb?: (code: number) => void;
  alive = true;
  constructor(private behavior: (m: ParseMsg) => Action, private onTerminate?: () => void) {}
  on(event: string, cb: (...args: any[]) => void): void {
    if (event === 'message') this.msgCb = cb;
    else if (event === 'exit') this.exitCb = cb;
    // 'error' unused by the fakes
  }
  private reply(id: number, result: ExtractionResult, parseMs?: number): void {
    if (this.alive) this.msgCb?.({ type: 'parse-result', id, result, parseMs });
  }
  postMessage(msg: unknown): void {
    const m = msg as { type: string } & Partial<ParseMsg>;
    if (m.type === 'load-grammars') {
      setTimeout(() => { if (this.alive) this.msgCb?.({ type: 'grammars-loaded' }); }, 0);
      return;
    }
    if (m.type !== 'parse') return;
    const action = this.behavior(m as ParseMsg);
    if ('crash' in action) {
      this.alive = false;
      setTimeout(() => this.exitCb?.(1), 0); // simulate a WASM-OOM exit(1)
      return;
    }
    if ('hang' in action) return; // never reply → timeout path
    if ('wait' in action) { void action.wait.then((r) => this.reply(m.id!, r)); return; }
    setTimeout(() => this.reply(m.id!, action.result, action.parseMs), 0);
  }
  terminate(): Promise<number> { this.alive = false; this.onTerminate?.(); return Promise.resolve(0); }
}

/**
 * Source of a real worker that speaks the parse worker's protocol. It posts
 * 'grammars-loaded' only once the main thread has set `workerData[0]` (it
 * throws instead after 30s, longer than the pool's default startup cap), then
 * sets `workerData[1]`; it answers every parse with an empty result tagged 7.
 * Like parse-worker.ts, it sets the pool's `started` flag just before it posts.
 */
const READY_DURING_STALL = `
const { parentPort, workerData: flags } = require('worker_threads');
parentPort.on('message', (m) => {
  if (m.type === 'load-grammars') {
    if (Atomics.wait(flags, 0, 0, 30000) === 'timed-out') throw new Error('never released');
    if (m.started) Atomics.store(m.started, 0, 1);
    parentPort.postMessage({ type: 'grammars-loaded' });
    Atomics.store(flags, 1, 1);
    Atomics.notify(flags, 1);
  } else if (m.type === 'parse') {
    parentPort.postMessage({ type: 'parse-result', id: m.id, result: { nodes: [], edges: [], unresolvedReferences: [], errors: [], durationMs: 7 } });
  }
});
`;

const task = (filePath: string, content = 'code'): ParseTask => ({ filePath, content, language: 'typescript' as Language });
const result = (tag = 0): ExtractionResult => ({ nodes: [], edges: [], unresolvedReferences: [], errors: [], durationMs: tag });

/** Build a pool with a counting fake-worker factory. */
function makePool(
  size: number,
  behavior: (m: ParseMsg) => Action,
  opts: Partial<{ recycleInterval: number; parseTimeoutMs: number; expectedParses: number }> = {}
) {
  let spawned = 0, terminated = 0;
  const pool = new ParseWorkerPool({
    languages: ['typescript'] as Language[],
    size,
    recycleInterval: opts.recycleInterval,
    parseTimeoutMs: opts.parseTimeoutMs,
    expectedParses: opts.expectedParses,
    createWorker: () => { spawned++; return new FakeWorker(behavior, () => { terminated++; }); },
  });
  return { pool, counts: () => ({ spawned, terminated }) };
}

describe('resolveParseTimeoutMs', () => {
  it('honors a positive numeric override (CODEGRAPH_PARSE_TIMEOUT_MS)', () => {
    expect(resolveParseTimeoutMs('30000')).toBe(30000);
    expect(resolveParseTimeoutMs('1500.9')).toBe(1500);
  });
  it('falls back to the 10s default when unset/blank/non-numeric/non-positive', () => {
    expect(resolveParseTimeoutMs(undefined)).toBe(10_000);
    expect(resolveParseTimeoutMs('')).toBe(10_000);
    expect(resolveParseTimeoutMs('abc')).toBe(10_000);
    expect(resolveParseTimeoutMs('0')).toBe(10_000);
    expect(resolveParseTimeoutMs('-5')).toBe(10_000);
  });
});

describe('resolveParseBudgetMs', () => {
  it('caps near-limit blob headers at a 20s soft / 60s hard window (#1555)', () => {
    expect(resolveParseBudgetMs(10_000, 940_800)).toBe(20_000);
    expect(resolveParseBudgetMs(10_000, 857_376)).toBe(20_000);
  });

  it('does not clamp an explicit larger base timeout', () => {
    expect(resolveParseBudgetMs(45_000, 940_800)).toBe(45_000);
  });
});

describe('resolveParsePoolSize', () => {
  it('treats explicit 0 and 1 as a single worker (the rollback path)', () => {
    expect(resolveParsePoolSize('0', 8)).toBe(1);
    expect(resolveParsePoolSize('1', 8)).toBe(1);
  });
  it('honors a numeric override, capped at the hard ceiling', () => {
    expect(resolveParsePoolSize('4', 8)).toBe(4);
    expect(resolveParsePoolSize('999', 8)).toBe(16);
  });
  it('defaults to clamp(cores-1, 1, 8) when unset/blank/non-numeric', () => {
    expect(resolveParsePoolSize(undefined, 8)).toBe(7);
    expect(resolveParsePoolSize('', 8)).toBe(7);
    expect(resolveParsePoolSize('abc', 8)).toBe(7);
    expect(resolveParsePoolSize(undefined, 1)).toBe(1);   // never zero
    expect(resolveParsePoolSize(undefined, 2)).toBe(1);   // leave a core
    expect(resolveParsePoolSize(undefined, 64)).toBe(8);  // never above the default cap
  });
});

describe('parseWindowSize', () => {
  it('lets every worker run well ahead of a slow file at the commit cursor', () => {
    expect(parseWindowSize(1)).toBe(8);
    expect(parseWindowSize(8)).toBe(64);
  });
});

describe('workersWorthStarting', () => {
  it('takes one more worker while it saves enough of the wall clock', () => {
    expect(workersWorthStarting(40, 8)).toBe(1);
    expect(workersWorthStarting(350, 8)).toBe(3);
    expect(workersWorthStarting(600, 8)).toBe(4);
    expect(workersWorthStarting(1400, 8)).toBe(6);
  });

  it('stays within the pool, and keeps a worker when nothing is known to be left', () => {
    expect(workersWorthStarting(60_000, 8)).toBe(8);
    expect(workersWorthStarting(60_000, 3)).toBe(3);
    expect(workersWorthStarting(0, 8)).toBe(1);
  });
});

describe('ParseWorkerPool', () => {
  it('parses a file and returns the worker result', async () => {
    const { pool } = makePool(1, () => ({ result: result(42) }));
    const res = await pool.requestParse(task('a.ts'));
    expect(res.durationMs).toBe(42);
    await pool.destroy();
  });

  it('runs N parses in parallel across the pool (not serialized)', async () => {
    let active = 0, maxActive = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { pool } = makePool(4, () => ({
      wait: (async () => { active++; maxActive = Math.max(maxActive, active); await gate; active--; return result(); })(),
    }));
    const ps = [0, 1, 2, 3].map((i) => pool.requestParse(task(`f${i}.ts`)));
    await sleep(60); // let the pool grow to size and dispatch all four
    expect(maxActive).toBe(4);
    release();
    await Promise.all(ps);
    await pool.destroy();
  });

  it('grows lazily — a single parse does not spawn the whole pool', async () => {
    const { pool, counts } = makePool(8, () => ({ result: result() }));
    await pool.requestParse(task('only.ts'));
    expect(counts().spawned).toBe(1); // just the eager warm worker
    await pool.destroy();
  });

  it('prewarms what the run is worth, not the whole pool', async () => {
    const small = makePool(8, () => ({ result: result() }), { expectedParses: 100 }).pool;
    small.prewarm();
    expect(small.liveWorkers).toBe(3);
    await small.destroy();

    const tiny = makePool(8, () => ({ result: result() }), { expectedParses: 5 }).pool;
    tiny.prewarm();
    expect(tiny.liveWorkers).toBe(1);
    await tiny.destroy();

    const big = makePool(8, () => ({ result: result() }), { expectedParses: 5000 }).pool;
    big.prewarm();
    expect(big.liveWorkers).toBe(8);
    await big.destroy();
  });

  it('prewarms the whole pool when the run gave no count', async () => {
    const { pool } = makePool(8, () => ({ result: result() }));
    pool.prewarm();
    expect(pool.liveWorkers).toBe(8);
    await pool.destroy();
  });

  it('stays small while parses are as cheap as expected', async () => {
    const { pool } = makePool(8, () => ({ result: result(), parseMs: 2 }), { expectedParses: 100 });
    pool.prewarm();
    await Promise.all(Array.from({ length: 100 }, (_, i) => pool.requestParse(task(`f${i}.ts`))));
    expect(pool.liveWorkers).toBe(3);
    await pool.destroy();
  });

  it('grows when the run measures its parses as dearer than a typical file', async () => {
    const { pool } = makePool(8, () => ({ result: result(), parseMs: 200 }), { expectedParses: 100 });
    pool.prewarm();
    expect(pool.liveWorkers).toBe(3);
    await Promise.all(Array.from({ length: 100 }, (_, i) => pool.requestParse(task(`f${i}.ts`))));
    expect(pool.liveWorkers).toBe(8);
    await pool.destroy();
  });

  it('recycles a worker after recycleInterval parses', async () => {
    const { pool, counts } = makePool(1, () => ({ result: result() }), { recycleInterval: 3 });
    for (let i = 0; i < 4; i++) await pool.requestParse(task(`f${i}.ts`));
    // 3 parses on the first worker → recycle (terminate + respawn); the 4th runs
    // on the fresh worker.
    expect(counts().spawned).toBe(2);
    expect(counts().terminated).toBeGreaterThanOrEqual(1);
    await pool.destroy();
  });

  it('rejects a parse whose worker crashes (retry-pass-recognisable message) and keeps serving', async () => {
    const { pool, counts } = makePool(1, (m) => (m.filePath === 'poison.ts' ? { crash: true } : { result: result(7) }));
    // The message must contain "Worker exited" so the orchestrator's retry pass
    // re-attempts it (that's the filter it uses).
    await expect(pool.requestParse(task('poison.ts'))).rejects.toThrow(/Worker exited/);
    const ok = await pool.requestParse(task('good.ts'));
    expect(ok.durationMs).toBe(7);
    expect(counts().spawned).toBe(2); // respawned after the crash
    await pool.destroy();
  });

  it('times out a hung parse (at the hard-kill backstop) and stays usable', async () => {
    const { pool } = makePool(1, (m) => (m.filePath === 'hang.ts' ? { hang: true } : { result: result(9) }), { parseTimeoutMs: 30 });
    const t0 = Date.now();
    // The base timer (30ms) only marks the job late; the kill happens at the
    // 3× backstop (90ms), and the message carries the full window.
    await expect(pool.requestParse(task('hang.ts'))).rejects.toThrow(/timed out after 90ms/i);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(80);
    const ok = await pool.requestParse(task('ok.ts'));
    expect(ok.durationMs).toBe(9);
    await pool.destroy();
  });

  it('accepts a result that arrives after the base timeout instead of killing the worker (#1231 false-timeout fix)', async () => {
    // Simulates the HDD stall: the parse "finished" but its result is only
    // delivered after the base timer fired. Old behaviour killed the worker and
    // rejected; now the late result is accepted and the worker keeps serving.
    const { pool, counts } = makePool(
      1,
      (m) => (m.filePath === 'late.ts' ? { wait: sleep(80).then(() => result(11)) } : { result: result(9) }),
      { parseTimeoutMs: 50 }
    );
    const res = await pool.requestParse(task('late.ts')); // base timer 50ms < delivery 80ms < backstop 150ms
    expect(res.durationMs).toBe(11);
    expect(counts().terminated).toBe(0); // no kill…
    expect(counts().spawned).toBe(1);    // …and no respawn churn
    const ok = await pool.requestParse(task('next.ts'));
    expect(ok.durationMs).toBe(9); // same worker still serving
    await pool.destroy();
  });

  it('forwards pre-read grammar WASM bytes to every spawned worker (#1231 respawn I/O fix)', async () => {
    const grammarBuffers = { typescript: new Uint8Array([1, 2, 3]) };
    const loadMsgs: Array<{ grammarBuffers?: Record<string, Uint8Array> }> = [];
    let worker!: FakeWorker;
    const pool = new ParseWorkerPool({
      languages: ['typescript'] as Language[],
      size: 1,
      grammarBuffers,
      createWorker: () => {
        worker = new FakeWorker(() => ({ result: result() }));
        const orig = worker.postMessage.bind(worker);
        worker.postMessage = (msg: unknown) => {
          const m = msg as { type: string; grammarBuffers?: Record<string, Uint8Array> };
          if (m.type === 'load-grammars') loadMsgs.push(m);
          orig(msg);
        };
        return worker;
      },
    });
    await pool.requestParse(task('a.ts'));
    expect(loadMsgs).toHaveLength(1);
    expect(loadMsgs[0].grammarBuffers).toBe(grammarBuffers);
    await pool.destroy();
  });

  it('serves a queue larger than the pool size', async () => {
    const { pool } = makePool(2, (m) => ({ result: result(Number(m.filePath.replace(/\D/g, ''))) }));
    const ps = Array.from({ length: 10 }, (_, i) => pool.requestParse(task(`${i}.ts`)));
    const res = await Promise.all(ps);
    expect(res.map((r) => r.durationMs).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await pool.destroy();
  });

  it('destroy() rejects in-flight and subsequent parses', async () => {
    const { pool } = makePool(1, () => ({ hang: true }));
    const p = pool.requestParse(task('x.ts'));
    p.catch(() => {}); // avoid an unhandled rejection before we assert
    await sleep(10);
    await pool.destroy();
    await expect(p).rejects.toThrow(/destroyed/);
    await expect(pool.requestParse(task('y.ts'))).rejects.toThrow(/destroyed/);
  });
});

/**
 * A fake whose grammar load takes `loadMs` (or never finishes, with `null`), and
 * which records when it finished loading and when it was terminated.
 */
class SlowLoadWorker implements ParsePoolWorker {
  private msgCb?: (m: unknown) => void;
  private exitCb?: (code: number) => void;
  loadedAt: number | null = null;
  terminatedAt: number | null = null;
  constructor(private loadMs: number | null) {}
  on(event: string, cb: (...args: any[]) => void): void {
    if (event === 'message') this.msgCb = cb;
    else if (event === 'exit') this.exitCb = cb;
  }
  postMessage(msg: unknown): void {
    if ((msg as { type: string }).type !== 'load-grammars' || this.loadMs === null) return;
    setTimeout(() => {
      if (this.terminatedAt !== null) return;
      this.loadedAt = performance.now();
      this.msgCb?.({ type: 'grammars-loaded' });
    }, this.loadMs);
  }
  exit(code: number): void { this.exitCb?.(code); }
  terminate(): Promise<number> { this.terminatedAt = performance.now(); return Promise.resolve(0); }
}

describe('teardown never terminates a worker mid-load', () => {
  // Terminating a worker whose grammar WASM is still compiling can crash the
  // process with an access violation (0xC0000005) on Windows; a pool torn down
  // right after a short index often has a late-spawned worker in that state.
  const poolOf = (worker: SlowLoadWorker, loadSettleMs?: number) =>
    new ParseWorkerPool({ languages: ['typescript'] as Language[], size: 1, createWorker: () => worker, loadSettleMs });

  it('waits for a loading worker to finish before terminating it', async () => {
    const w = new SlowLoadWorker(120);
    const pool = poolOf(w);
    await pool.destroy();
    expect(w.loadedAt).not.toBeNull();
    expect(w.terminatedAt).not.toBeNull();
    expect(w.terminatedAt!).toBeGreaterThanOrEqual(w.loadedAt!);
  });

  it('terminates a worker that is already loaded right away', async () => {
    const w = new SlowLoadWorker(0);
    const pool = poolOf(w);
    await sleep(20);
    expect(w.loadedAt).not.toBeNull();
    const t0 = performance.now();
    await pool.destroy();
    expect(w.terminatedAt! - t0).toBeLessThan(50);
  });

  it('does not wait past the cap on a load that never finishes', async () => {
    const w = new SlowLoadWorker(null);
    const t0 = performance.now(); // before the pool starts the worker and arms its startup cap
    const pool = poolOf(w, 80);
    await pool.destroy();
    expect(w.terminatedAt).not.toBeNull();
    expect(w.terminatedAt! - t0).toBeGreaterThanOrEqual(70);
    expect(w.terminatedAt! - t0).toBeLessThan(1000);
  });

  it('does not wait on a worker that died while loading', async () => {
    const w = new SlowLoadWorker(null);
    // The pool respawns a crashed worker; the replacement loads normally. The
    // default 15s cap stays, so waiting on the dead one would time the test out.
    const workers = [w];
    const pool = new ParseWorkerPool({
      languages: ['typescript'] as Language[], size: 1,
      createWorker: () => workers.shift() ?? new SlowLoadWorker(0),
    });
    w.exit(1);
    await sleep(20);
    const t0 = performance.now();
    await pool.destroy();
    expect(performance.now() - t0).toBeLessThan(200);
  });
});

/**
 * Isolates a test can see: each fake worker is live from its creation until its
 * `exit` has fired, so a worker whose termination is still pending counts.
 */
class IsolateLedger {
  readonly live = new Set<SlowExitWorker>();
  readonly all: SlowExitWorker[] = [];
  peak = 0;
  created(w: SlowExitWorker): void {
    this.all.push(w);
    this.live.add(w);
    this.peak = Math.max(this.peak, this.live.size);
  }
  exited(w: SlowExitWorker): void { this.live.delete(w); }
}

/**
 * A fake whose termination completes late, as a real worker's can: after
 * terminate() it keeps its isolate for `exitMs` (or until `finishExit()`, with
 * `null`), then fires `exit` and resolves terminate()'s promise, in that order.
 * `finishExit(0)` without terminate() is a worker that ended by itself.
 * With `failTerminate` set, terminate() throws or returns a rejected promise
 * and the worker stays alive until `finishExit()`. With `silentStart` set, it
 * does not report its grammars loaded, as a worker whose start is wedged, until
 * `finishStart()`. `postStart()` is a start posted that the main thread has not
 * read yet: it sets the pool's `started` flag, as parse-worker.ts does before
 * it posts, and holds the message until `deliverStart()`.
 */
class SlowExitWorker implements ParsePoolWorker {
  private msgCb?: (m: unknown) => void;
  private exitCb?: (code: number) => void;
  private stopping?: Promise<number>;
  private resolveStop?: (code: number) => void;
  private startedFlag?: Int32Array;
  hung = false;
  exited = false;
  failTerminate: 'throws' | 'rejects' | null = null;
  silentStart = false;
  readonly createdAt = performance.now();
  terminatedAt: number | null = null;
  constructor(private ledger: IsolateLedger, private behavior: (m: ParseMsg) => Action, private exitMs: number | null) {
    ledger.created(this);
  }
  on(event: string, cb: (...args: any[]) => void): void {
    if (event === 'message') this.msgCb = cb;
    else if (event === 'exit') this.exitCb = cb;
  }
  postMessage(msg: unknown): void {
    const m = msg as { type: string } & Partial<ParseMsg>;
    if (m.type === 'load-grammars') {
      this.startedFlag = (m as { started?: Int32Array }).started;
      if (!this.silentStart) setTimeout(() => { if (this.terminatedAt === null) this.finishStart(); }, 0);
      return;
    }
    if (m.type !== 'parse') return;
    const action = this.behavior(m as ParseMsg);
    if ('hang' in action) { this.hung = true; return; }
    if ('result' in action) {
      setTimeout(() => { if (this.terminatedAt === null) this.msgCb?.({ type: 'parse-result', id: m.id, result: action.result }); }, 0);
    }
  }
  terminate(): Promise<number> {
    if (this.stopping) return this.stopping;
    this.terminatedAt = performance.now();
    if (this.failTerminate === 'throws') throw new Error('terminate failed');
    if (this.failTerminate === 'rejects') return Promise.reject(new Error('terminate failed'));
    this.stopping = new Promise<number>((resolve) => { this.resolveStop = resolve; });
    if (this.exitMs !== null) setTimeout(() => this.finishExit(), this.exitMs);
    return this.stopping;
  }
  postStart(): void { if (this.startedFlag) Atomics.store(this.startedFlag, 0, 1); }
  deliverStart(): void { this.msgCb?.({ type: 'grammars-loaded' }); }
  finishStart(): void { this.postStart(); this.deliverStart(); }
  finishExit(code = 1): void { // a terminated worker exits with code 1
    if (this.exited) return;
    this.exited = true;
    this.ledger.exited(this);
    this.exitCb?.(code);
    this.resolveStop?.(code);
  }
}

describe('the pool never holds more isolates than its size (ruling 207)', () => {
  const hangOrParse = (m: ParseMsg): Action => (m.filePath.startsWith('hang')
    ? { hang: true }
    : { result: result(Number(m.filePath.replace(/\D/g, ''))) });

  it.each([
    { size: 1, hangs: 2, parses: 3 },
    { size: 2, hangs: 3, parses: 4 },
  ])('after $hangs hard timeouts on a pool of $size, with termination slower than a respawn', async ({ size, hangs, parses }) => {
    const parseTimeoutMs = 10; // marked late at 10ms, killed at the 3x backstop
    const exitMs = 40; // each terminated worker keeps its isolate this long
    const ledger = new IsolateLedger();
    const pool = new ParseWorkerPool({
      languages: ['typescript'] as Language[],
      size,
      parseTimeoutMs,
      createWorker: () => new SlowExitWorker(ledger, hangOrParse, exitMs),
    });
    const hangFiles = Array.from({ length: hangs }, (_, i) => `hang${i}.ts`);
    const parseFiles = Array.from({ length: parses }, (_, i) => `${i}.ts`);
    const outcomes = await Promise.allSettled([...hangFiles, ...parseFiles].map((f) => pool.requestParse(task(f))));
    await pool.destroy();

    // Each file that hung reports its timeout as before; every other file parses.
    const reasons = outcomes.slice(0, hangs).map((o) => (o.status === 'rejected' ? String(o.reason) : 'resolved'));
    expect(reasons).toEqual(hangFiles.map(() => `Error: Parse timed out after ${parseTimeoutMs * 3}ms`));
    expect(outcomes.slice(hangs).map((o) => (o.status === 'fulfilled' ? o.value.durationMs : 'rejected')))
      .toEqual(parseFiles.map((_, i) => i));
    const timedOut = ledger.all.filter((w) => w.hung);
    expect(timedOut).toHaveLength(hangs);
    // At no time did the pool hold more live isolates than its size...
    expect(ledger.peak).toBeLessThanOrEqual(size);
    // ...and every worker that timed out has exited, so its memory is released.
    expect(timedOut.filter((w) => !w.exited)).toEqual([]);
    expect([...ledger.live]).toEqual([]);
  });

  it('when it recycles workers whose termination is slower than a respawn', async () => {
    const size = 1;
    const ledger = new IsolateLedger();
    const pool = new ParseWorkerPool({
      languages: ['typescript'] as Language[],
      size,
      recycleInterval: 2,
      createWorker: () => new SlowExitWorker(ledger, hangOrParse, 30),
    });
    const res = await Promise.all(Array.from({ length: 5 }, (_, i) => pool.requestParse(task(`${i}.ts`))));
    await pool.destroy();
    expect(res.map((r) => r.durationMs)).toEqual([0, 1, 2, 3, 4]);
    expect(ledger.all.length).toBeGreaterThanOrEqual(3); // two recycles
    expect(ledger.peak).toBeLessThanOrEqual(size);
    expect([...ledger.live]).toEqual([]);
  });

  it('fails queued and new parses at once when every place is held by a worker that never exits', async () => {
    const size = 1;
    const exitSettleMs = 120;
    const logs: string[] = [];
    let killingAt = 0;
    const ledger = new IsolateLedger();
    const pool = new ParseWorkerPool({
      languages: ['typescript'] as Language[],
      size,
      parseTimeoutMs: 10,
      exitSettleMs,
      log: (msg) => {
        logs.push(msg);
        if (msg.includes('killing worker')) killingAt = performance.now();
      },
      // The first worker does not exit once terminated (until the test lets it); later ones exit at once.
      createWorker: () => new SlowExitWorker(ledger, hangOrParse, ledger.all.length === 0 ? null : 0),
    });
    let queuedSettledAt = 0;
    const outcomes = await Promise.allSettled([
      pool.requestParse(task('hang0.ts')),
      pool.requestParse(task('7.ts')).finally(() => { queuedSettledAt = performance.now(); }),
    ]);
    const outcome = (o: PromiseSettledResult<ExtractionResult>) => (o.status === 'rejected' ? String(o.reason) : `parsed ${o.value.durationMs}`);

    // No replacement started while the stuck worker still holds its isolate.
    expect(ledger.peak).toBeLessThanOrEqual(size);
    expect(ledger.all).toHaveLength(1);
    const [stuck] = ledger.all;
    expect(stuck.hung).toBe(true);
    expect(stuck.exited).toBe(false);
    expect(outcome(outcomes[0])).toBe('Error: Parse timed out after 30ms');
    // The queued parse waited out the cap (the worker could still have exited), then failed with a clear error.
    expect(outcome(outcomes[1])).toMatch(`did not exit within ${exitSettleMs}ms`);
    // Measured from the pool's "killing worker" line, which it logs before it
    // arms the cap: a stall after that line can make the wait look longer,
    // never shorter. The worker records terminatedAt only after the arming.
    expect(killingAt).toBeGreaterThan(0);
    const waited = queuedSettledAt - killingAt;
    expect(waited).toBeGreaterThanOrEqual(exitSettleMs - 5);
    expect(waited).toBeLessThan(10_000); // not the 15s default
    expect(logs.some((l) => l.includes(`did not exit within ${exitSettleMs}ms`))).toBe(true);

    // While no place is left, a new parse fails at once: it is rejected by the
    // time one microtask has run, before any timer could.
    const late = pool.requestParse(task('8.ts'));
    let state = 'pending';
    late.then(() => { state = 'parsed'; }, () => { state = 'rejected'; });
    await Promise.resolve();
    expect(state).toBe('rejected');
    await expect(late).rejects.toThrow(`did not exit within ${exitSettleMs}ms`);
    expect(ledger.all).toHaveLength(1);

    // Its exit frees the place: parses run again, on a new worker.
    stuck.finishExit();
    expect((await pool.requestParse(task('9.ts'))).durationMs).toBe(9);
    expect(ledger.all).toHaveLength(2);
    expect(ledger.peak).toBeLessThanOrEqual(size);
    await pool.destroy();
    expect([...ledger.live]).toEqual([]);
  });

  it('runs parses on the places left while one is held by a worker that never exits', async () => {
    const size = 2;
    const exitSettleMs = 120;
    const logs: string[] = [];
    const ledger = new IsolateLedger();
    const pool = new ParseWorkerPool({
      languages: ['typescript'] as Language[],
      size,
      parseTimeoutMs: 10,
      exitSettleMs,
      log: (msg) => logs.push(msg),
      // The first worker (it gets the file that hangs) does not exit once terminated; the others exit after 20ms.
      createWorker: () => new SlowExitWorker(ledger, hangOrParse, ledger.all.length === 0 ? null : 20),
    });
    const before = await Promise.allSettled(['hang0.ts', '0.ts', '1.ts', '2.ts'].map((f) => pool.requestParse(task(f))));
    expect(before.map((o) => (o.status === 'rejected' ? String(o.reason) : o.value.durationMs)))
      .toEqual(['Error: Parse timed out after 30ms', 0, 1, 2]);
    const [stuck] = ledger.all;
    expect(stuck.hung).toBe(true);
    // Past the cap the stuck worker still holds its place.
    for (let waited = 0; !logs.some((l) => l.includes(`did not exit within ${exitSettleMs}ms`)) && waited < 5_000; waited += 10) await sleep(10);
    expect(logs.some((l) => l.includes(`did not exit within ${exitSettleMs}ms`))).toBe(true);

    const after = await Promise.all(['10.ts', '11.ts', '12.ts', '13.ts'].map((f) => pool.requestParse(task(f))));
    expect(after.map((r) => r.durationMs)).toEqual([10, 11, 12, 13]);
    // The parses ran on the one place left: no replacement for the stuck worker, never more isolates than the size.
    expect(ledger.peak).toBeLessThanOrEqual(size);
    expect(ledger.all).toHaveLength(2);
    expect(stuck.exited).toBe(false);

    // Teardown does not wait on the stuck worker (if it did, this await would never end).
    await pool.destroy();
    expect([...ledger.live]).toEqual([stuck]);
    stuck.finishExit();
    expect([...ledger.live]).toEqual([]);
  });
  it.each(['throws', 'rejects'] as const)('keeps the place of a worker whose terminate() %s until the worker exits', async (how) => {
    const size = 1;
    const exitSettleMs = 120;
    const ledger = new IsolateLedger();
    const pool = new ParseWorkerPool({
      languages: ['typescript'] as Language[],
      size,
      parseTimeoutMs: 10,
      exitSettleMs,
      // The first worker's termination fails and it stays alive; later ones exit at once.
      createWorker: () => {
        const w = new SlowExitWorker(ledger, hangOrParse, ledger.all.length === 0 ? null : 0);
        if (ledger.all.length === 1) w.failTerminate = how;
        return w;
      },
    });
    const outcomes = await Promise.allSettled([pool.requestParse(task('hang0.ts')), pool.requestParse(task('7.ts'))]);
    expect(ledger.peak).toBeLessThanOrEqual(size);
    expect(ledger.all).toHaveLength(1);
    const [stuck] = ledger.all;
    expect(stuck.terminatedAt).not.toBeNull();
    expect(outcomes.map((o) => (o.status === 'rejected' ? String(o.reason) : 'parsed'))).toEqual([
      'Error: Parse timed out after 30ms',
      expect.stringContaining(`did not exit within ${exitSettleMs}ms`),
    ]);

    // Only its exit frees the place.
    stuck.finishExit();
    expect((await pool.requestParse(task('9.ts'))).durationMs).toBe(9);
    expect(ledger.all).toHaveLength(2);
    expect(ledger.peak).toBeLessThanOrEqual(size);
    await pool.destroy();
    expect([...ledger.live]).toEqual([]);
  });

  it.each([null, 'throws', 'rejects'] as const)('destroy() waits for a busy worker it terminates (terminate() fails: %s) up to the cap', async (how) => {
    const exitSettleMs = 100;
    const ledger = new IsolateLedger();
    const pool = new ParseWorkerPool({
      languages: ['typescript'] as Language[],
      size: 1,
      exitSettleMs, // the default 10s parse timeout keeps the hung parse in flight
      createWorker: () => {
        const w = new SlowExitWorker(ledger, hangOrParse, null);
        w.failTerminate = how;
        return w;
      },
    });
    const hung = pool.requestParse(task('hang0.ts')).then(() => 'parsed', (e) => String(e));
    for (let waited = 0; !ledger.all[0]?.hung && waited < 5_000; waited += 1) await sleep(1);
    const [busy] = ledger.all;
    expect(busy.hung).toBe(true);

    const t0 = performance.now();
    await pool.destroy();
    const took = performance.now() - t0;
    expect(await hung).toBe('Error: parse pool destroyed');
    expect(busy.terminatedAt).not.toBeNull();
    expect(busy.exited).toBe(false);
    // It waited for the exit (a timer never fires early), then gave up at the
    // cap instead of waiting for ever (or for the 15s default).
    expect(took).toBeGreaterThanOrEqual(exitSettleMs - 5);
    expect(took).toBeLessThan(10_000);
    busy.finishExit();
    expect([...ledger.live]).toEqual([]);
  });
  it('destroy() waits for a worker still exiting after a hard timeout, and starts no replacement', async () => {
    const ledger = new IsolateLedger();
    const pool = new ParseWorkerPool({
      languages: ['typescript'] as Language[],
      size: 1,
      parseTimeoutMs: 10,
      exitSettleMs: 5_000,
      createWorker: () => new SlowExitWorker(ledger, hangOrParse, null),
    });
    await expect(pool.requestParse(task('hang0.ts'))).rejects.toThrow('Parse timed out after 30ms');
    const [w] = ledger.all; // terminated, not exited yet
    expect(w.terminatedAt).not.toBeNull();
    let done = false;
    const teardown = pool.destroy().then(() => { done = true; });
    await sleep(20);
    expect(done).toBe(false);
    w.finishExit();
    await teardown;
    expect(ledger.all).toHaveLength(1);
    expect([...ledger.live]).toEqual([]);
  });

  it('destroy() called from the logger while a worker is recycled ends when the worker exits', async () => {
    const ledger = new IsolateLedger();
    let teardown: Promise<void> | undefined;
    const pool: ParseWorkerPool = new ParseWorkerPool({
      languages: ['typescript'] as Language[],
      size: 1,
      recycleInterval: 1,
      exitSettleMs: 5_000,
      log: (msg) => { if (msg.startsWith('Recycling') && !teardown) teardown = pool.destroy(); },
      createWorker: () => new SlowExitWorker(ledger, hangOrParse, 10),
    });
    expect((await pool.requestParse(task('3.ts'))).durationMs).toBe(3);
    expect(teardown).toBeDefined();
    await teardown; // never ends if a second retirement of the worker replaced the one destroy() waits on
    expect(ledger.all).toHaveLength(1);
    expect([...ledger.live]).toEqual([]);
  });

  describe('a worker that does not finish starting', () => {
    const loadSettleMs = 80;
    /**
     * A pool whose worker number `stall` (0 is the first) does not report its
     * grammars loaded and does not exit until the test lets it. Worker number
     * `stuck`, when given, does not exit once terminated either. Every other
     * worker exits 20ms after its termination. `platform` picks the pool's
     * rule for a worker still starting at the cap: on Windows the pool does
     * not terminate it (see worker-teardown.ts).
     */
    const poolWithStalledStart = (size: number, stall: number, opts: { stuck?: number; exitSettleMs?: number; loadSettleMs?: number; logs?: string[]; platform?: NodeJS.Platform } = {}) => {
      const ledger = new IsolateLedger();
      const pool = new ParseWorkerPool({
        languages: ['typescript'] as Language[],
        size,
        parseTimeoutMs: 10,
        loadSettleMs: opts.loadSettleMs ?? loadSettleMs,
        exitSettleMs: opts.exitSettleMs,
        platform: opts.platform,
        log: (msg) => opts.logs?.push(msg),
        createWorker: () => {
          const n = ledger.all.length;
          const w = new SlowExitWorker(ledger, hangOrParse, n === stall || n === opts.stuck ? null : 20);
          w.silentStart = n === stall;
          return w;
        },
      });
      return { pool, ledger };
    };
    const outcome = (p: Promise<ExtractionResult>) => p.then((r) => `parsed ${r.durationMs}`, (e: unknown) => String(e));
    /** Whether `p` has rejected once one microtask has run, before any timer could fire. */
    const rejectsAtOnce = async (p: Promise<ExtractionResult>) => {
      let state = 'pending';
      p.then(() => { state = 'parsed'; }, () => { state = 'rejected'; });
      await Promise.resolve();
      return state;
    };
    const platforms = ['linux', 'win32'] as const;
    /**
     * What the pool does at the cap with a worker that has not started. On
     * Linux it terminates it, at the cap and not before it. On Windows it does
     * not terminate it while it may still be loading its modules, which can
     * take the process down there: the worker runs on, holding its place.
     */
    const expectTerminationRuleAtCap = (starter: SlowExitWorker, platform: NodeJS.Platform) => {
      if (platform === 'win32') expect(starter.terminatedAt).toBeNull();
      else expect(starter.terminatedAt! - starter.createdAt).toBeGreaterThanOrEqual(loadSettleMs - 5);
    };

    it.each(platforms.flatMap((platform) => [
      { stalls: 'the first worker', stall: 0, files: ['7.ts'], platform },
      { stalls: 'the replacement after a hard timeout', stall: 1, files: ['hang0.ts', '7.ts'], platform },
    ]))('on $platform, fails queued and new parses once $stalls of a pool of 1 has not started within the cap', async ({ stall, files, platform }) => {
      const size = 1;
      const { pool, ledger } = poolWithStalledStart(size, stall, { platform });
      let queuedSettledAt = 0;
      const outcomes = files.map((f) => outcome(pool.requestParse(task(f))));
      void outcomes[outcomes.length - 1].then(() => { queuedSettledAt = performance.now(); });
      // Bounded, so a parse left waiting for ever shows as null here.
      const settled = await Promise.race([Promise.all(outcomes), sleep(3_000).then(() => null)]);
      expect(settled).toEqual([
        ...files.slice(0, -1).map(() => 'Error: Parse timed out after 30ms'),
        expect.stringContaining(`did not start within ${loadSettleMs}ms`),
      ]);
      const starter = ledger.all[stall];
      expect(starter.silentStart).toBe(true);
      expectTerminationRuleAtCap(starter, platform);
      expect(queuedSettledAt - starter.createdAt).toBeGreaterThanOrEqual(loadSettleMs - 5);
      expect(queuedSettledAt - starter.createdAt).toBeLessThan(10_000); // not the 15s default
      // It keeps its place until it exits: no replacement started.
      expect(ledger.all).toHaveLength(stall + 1);
      expect(ledger.peak).toBeLessThanOrEqual(size);

      const late = pool.requestParse(task('8.ts'));
      expect(await rejectsAtOnce(late)).toBe('rejected');
      await expect(late).rejects.toThrow(`did not start within ${loadSettleMs}ms`);

      // Its exit frees the place: parses run again, on a new worker.
      starter.finishExit();
      expect((await pool.requestParse(task('9.ts'))).durationMs).toBe(9);
      expect(ledger.all).toHaveLength(stall + 2);
      expect(ledger.peak).toBeLessThanOrEqual(size);
      await pool.destroy();
      expect([...ledger.live]).toEqual([]);
    });

    it.each(platforms.flatMap((platform) => [
      { stalls: 'the first worker', stall: 0, files: ['0.ts', '1.ts', '2.ts'], workers: 2, platform },
      { stalls: 'the replacement after a hard timeout', stall: 2, files: ['hang0.ts', '0.ts', '1.ts', '2.ts'], workers: 3, platform },
    ]))('on $platform, runs parses on the other place while $stalls of a pool of 2 has not started', async ({ stall, files, workers, platform }) => {
      const size = 2;
      const logs: string[] = [];
      const { pool, ledger } = poolWithStalledStart(size, stall, { logs, platform });
      const before = await Promise.all(files.map((f) => outcome(pool.requestParse(task(f)))));
      expect(before).toEqual([...files.slice(0, -3).map(() => 'Error: Parse timed out after 30ms'), 'parsed 0', 'parsed 1', 'parsed 2']);
      for (let waited = 0; !logs.some((l) => l.includes(`did not start within ${loadSettleMs}ms`)) && waited < 3_000; waited += 10) await sleep(10);
      const starter = ledger.all[stall];
      expect(starter.silentStart).toBe(true);
      // Past the cap it keeps its place until it exits.
      expect(logs.some((l) => l.includes(`did not start within ${loadSettleMs}ms`))).toBe(true);
      expectTerminationRuleAtCap(starter, platform);

      const after = await Promise.all(['10.ts', '11.ts', '12.ts', '13.ts'].map((f) => outcome(pool.requestParse(task(f)))));
      expect(after).toEqual(['parsed 10', 'parsed 11', 'parsed 12', 'parsed 13']);
      expect(ledger.all).toHaveLength(workers);
      expect(starter.exited).toBe(false);
      expect(ledger.peak).toBeLessThanOrEqual(size);

      // A late exit frees its place.
      starter.finishExit();
      expect(await Promise.all(['20.ts', '21.ts'].map((f) => outcome(pool.requestParse(task(f)))))).toEqual(['parsed 20', 'parsed 21']);
      expect(ledger.all).toHaveLength(workers + 1);
      expect(ledger.peak).toBeLessThanOrEqual(size);
      await pool.destroy();
      expect([...ledger.live]).toEqual([]);
    });

    /**
     * A pool of 1 whose worker is a real worker_threads worker
     * (READY_DURING_STALL), with `capMs` as its startup cap (the pool's
     * default when left out) and `platform` as its rule at the cap. `open()`
     * builds it and queues a parse; `release()` lets the worker post
     * 'grammars-loaded' and returns 'posted' once it has, while the main
     * thread stays where it is, so the message is still unread.
     */
    const realStart = (capMs?: number, platform?: NodeJS.Platform) => {
      // [0]: the worker may post 'grammars-loaded'. [1]: it has posted it.
      const flags = new Int32Array(new SharedArrayBuffer(8));
      const exits: number[] = [];
      const logs: string[] = [];
      let created = 0;
      let terminations = 0;
      let pool: ParseWorkerPool | undefined;
      let parsed: Promise<string> | undefined;
      let armedBy = 0;
      return {
        exits,
        logs,
        created: () => created,
        terminations: () => terminations,
        pool: () => pool!,
        parsed: () => parsed!,
        armedBy: () => armedBy,
        open(): void {
          pool = new ParseWorkerPool({
            languages: ['typescript'] as Language[],
            size: 1,
            loadSettleMs: capMs,
            platform,
            log: (msg) => logs.push(msg),
            createWorker: () => {
              created++;
              const w = new Worker(READY_DURING_STALL, { eval: true, workerData: flags });
              w.on('exit', (code) => exits.push(code));
              const terminate = w.terminate.bind(w);
              w.terminate = () => { terminations++; return terminate(); };
              return w;
            },
          });
          armedBy = performance.now(); // the constructor has started the worker and armed its startup cap
          parsed = outcome(pool.requestParse(task('7.ts')));
        },
        release(): string {
          if (Atomics.load(flags, 1) !== 0) return 'posted before release';
          Atomics.store(flags, 0, 1);
          Atomics.notify(flags, 0);
          return Atomics.wait(flags, 1, 0, 10_000) === 'timed-out' ? 'timed out' : 'posted';
        },
      };
    };
    type RealStart = ReturnType<typeof realStart>;
    const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
    /** Blocks the main thread until `t` (a performance.now() time): no callback of any phase runs meanwhile. */
    const blockUntil = (t: number) => {
      const idle = new Int32Array(new SharedArrayBuffer(4));
      for (let left = t - performance.now(); left > 0; left = t - performance.now()) Atomics.wait(idle, 0, 0, left);
    };
    /** A connected loopback socket pair: a byte written on `client` is read by `peer` in a poll-phase callback. */
    const socketPair = async () => {
      const server = net.createServer();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const accepted = new Promise<net.Socket>((resolve) => server.once('connection', resolve));
      const client = net.createConnection((server.address() as net.AddressInfo).port, '127.0.0.1');
      const peer = await accepted;
      return { client, peer, close: () => { client.destroy(); peer.destroy(); server.close(); } };
    };
    const DEFAULT_START_CAP_MS = 15_000; // GRAMMAR_LOAD_SETTLE_MS, the cap when loadSettleMs is left out

    /**
     * Ways the main thread can be busy when the worker posts its start before
     * the cap, so the message is still unread when the cap expires. Each
     * returns what the worker's post returned.
     */
    const postedBeforeTheCap: { during: string; capMs?: number; stall: (s: RealStart, capMs: number) => Promise<string> }[] = [
      {
        during: 'a check-phase callback that outlasts the cap',
        capMs: 100,
        async stall(s, capMs) {
          s.open();
          await nextTurn();
          const posted = s.release();
          blockUntil(s.armedBy() + capMs + 50);
          return posted;
        },
      },
      {
        during: 'a check-phase callback three turns later that outlasts the cap',
        capMs: 100,
        async stall(s, capMs) {
          s.open();
          for (let turn = 0; turn < 3; turn++) await nextTurn();
          const posted = s.release();
          blockUntil(s.armedBy() + capMs + 50);
          return posted;
        },
      },
      {
        during: 'an earlier timer in the same timers phase as the cap',
        capMs: 100,
        async stall(s, capMs) {
          await nextTurn();
          let posted = '';
          // Set before the pool arms its cap, with the same delay: it runs first in the timers phase that runs the cap.
          const earlier = new Promise<void>((resolve) => setTimeout(() => { posted = s.release(); resolve(); }, capMs));
          s.open();
          blockUntil(s.armedBy() + capMs + 30); // both timers are due when the timers phase runs
          await earlier;
          return posted;
        },
      },
      ...[100, undefined].map((capMs) => ({
        during: `a poll-phase socket callback that outlasts the ${capMs === undefined ? 'default ' : ''}cap`,
        capMs,
        async stall(s: RealStart, cap: number) {
          const sockets = await socketPair();
          let posted = '';
          let readAt = 0;
          const read = new Promise<void>((resolve) => sockets.peer.once('data', () => {
            readAt = performance.now();
            posted = s.release();
            blockUntil(s.armedBy() + cap + 50);
            resolve();
          }));
          s.open();
          const lead = cap === DEFAULT_START_CAP_MS ? 500 : 70;
          setTimeout(() => sockets.client.write('x'), cap - lead);
          await read;
          sockets.close();
          // The callback ran, and the worker posted, before the cap expired.
          expect(readAt - s.armedBy()).toBeLessThan(cap - 10);
          return posted;
        },
      })),
    ];

    it.each(postedBeforeTheCap.map((o) => [o.during, o] as const))('counts a start the worker posted before the cap, during %s (real worker_threads)', async (_during, { capMs, stall }) => {
      const s = realStart(capMs);
      const posted = await stall(s, capMs ?? DEFAULT_START_CAP_MS);
      expect(posted).toBe('posted');
      expect(await Promise.race([s.parsed(), sleep(3_000).then(() => 'still waiting')])).toBe('parsed 7');
      expect(s.created()).toBe(1);
      expect(s.terminations()).toBe(0);
      expect(s.logs.filter((l) => l.includes('did not start'))).toEqual([]);
      await s.pool().destroy();
      expect(s.exits).toEqual([1]);
    }, 40_000);

    /**
     * Ways the worker can post its start only after the pool has decided, at
     * the cap, that it has not started (the pool logs 'did not start' then).
     * On Windows the pool leaves the worker running, so it can still post.
     */
    const postedAfterTheDecision: { during: string; capMs?: number; stall: (s: RealStart, capMs: number) => Promise<{ posted: string; decidedFirst: boolean }> }[] = [
      {
        during: 'an immediate that a timer due with the cap set',
        capMs: 100,
        async stall(s, capMs) {
          await nextTurn();
          let out = { posted: '', decidedFirst: false };
          const later = new Promise<void>((resolve) => setTimeout(() => setImmediate(() => {
            const decidedFirst = s.logs.some((l) => l.includes('did not start'));
            out = { posted: s.release(), decidedFirst };
            resolve();
          }), capMs));
          s.open();
          blockUntil(s.armedBy() + capMs + 30);
          await later;
          return out;
        },
      },
      ...[100, undefined].map((capMs) => ({
        during: `a poll-phase socket callback after the timers phase that runs the ${capMs === undefined ? 'default ' : ''}cap`,
        capMs,
        async stall(s: RealStart, capMs: number) {
          const sockets = await socketPair();
          await nextTurn();
          let out = { posted: '', decidedFirst: false };
          const read = new Promise<void>((resolve) => sockets.peer.once('data', () => {
            const decidedFirst = s.logs.some((l) => l.includes('did not start'));
            out = { posted: s.release(), decidedFirst };
            resolve();
          }));
          setTimeout(() => sockets.client.write('x'), capMs);
          s.open();
          blockUntil(s.armedBy() + capMs + 30);
          await read;
          sockets.close();
          return out;
        },
      })),
    ];

    it.each(postedAfterTheDecision.map((o) => [o.during, o] as const))('on Windows, treats a worker that posts its start after the cap as not started, during %s (real worker_threads)', async (_during, { capMs: cap, stall }) => {
      const s = realStart(cap, 'win32');
      const capMs = cap ?? DEFAULT_START_CAP_MS;
      const { posted, decidedFirst } = await stall(s, capMs);
      expect(decidedFirst).toBe(true);
      expect(posted).toBe('posted');
      expect(await Promise.race([s.parsed(), sleep(3_000).then(() => 'still waiting')])).toContain(`did not start within ${capMs}ms`);
      // Its late start is read: it has started, so the pool terminates it, and its exit frees the place.
      for (let waited = 0; s.exits.length === 0 && waited < 3_000; waited += 5) await sleep(5);
      expect(s.exits).toEqual([1]);
      expect(await outcome(s.pool().requestParse(task('8.ts')))).toBe('parsed 7');
      expect(s.created()).toBe(2);
      await s.pool().destroy();
      expect(s.exits).toEqual([1, 1]);
    }, 40_000);

    it('destroy() terminates at once a worker whose posted start the main thread has not read (real worker_threads)', async () => {
      const s = realStart(10_000);
      s.open();
      expect(s.release()).toBe('posted');
      const teardown = s.pool().destroy();
      // Still in this turn, before any message could be read.
      expect(s.terminations()).toBe(1);
      await teardown;
      expect(s.exits).toEqual([1]);
    });

    it('the parse worker sets the pool\'s started flag before it posts \'grammars-loaded\' (dist/extraction/parse-worker.js)', async () => {
      // [0]: the flag's value when the worker posted 'grammars-loaded', plus one (0: not posted, or no flag).
      const atPost = new Int32Array(new SharedArrayBuffer(4));
      // Runs dist's parse worker with its postMessage watched from inside the worker.
      const watched = `
const { parentPort, workerData } = require('worker_threads');
let flag;
parentPort.on('message', (m) => { if (m && m.type === 'load-grammars') flag = m.started; });
const post = parentPort.postMessage.bind(parentPort);
parentPort.postMessage = (m, transferList) => {
  if (m && m.type === 'grammars-loaded' && flag) Atomics.store(workerData.atPost, 0, Atomics.load(flag, 0) + 1);
  post(m, transferList);
};
require(workerData.script);
`;
      const script = path.resolve(__dirname, '../dist/extraction/parse-worker.js');
      const exits: number[] = [];
      const pool = new ParseWorkerPool({
        languages: ['typescript'] as Language[],
        size: 1,
        createWorker: () => {
          const w = new Worker(watched, { eval: true, workerData: { script, atPost } });
          w.on('exit', (code) => exits.push(code));
          return w;
        },
      });
      const parsed = await pool.requestParse(task('a.ts', 'export const answer = 42;'));
      expect(parsed.errors).toEqual([]);
      expect(Atomics.load(atPost, 0)).toBe(2);
      await pool.destroy();
      expect(exits).toEqual([1]);
    });

    it.each(platforms)('on %s, counts a start the worker posted before the cap that the main thread has not read by then', async (platform) => {
      const logs: string[] = [];
      const { pool, ledger } = poolWithStalledStart(1, 0, { platform, logs });
      const parsed = outcome(pool.requestParse(task('7.ts')));
      const [starter] = ledger.all;
      starter.postStart(); // its message stays unread past the cap
      expect(await Promise.race([parsed, sleep(3_000).then(() => 'still waiting')])).toBe('parsed 7');
      expect(starter.terminatedAt).toBeNull();
      expect(logs.filter((l) => l.includes('did not start'))).toEqual([]);
      // The message, read late, changes nothing: one worker, one parse at a time.
      starter.deliverStart();
      expect(await Promise.all(['8.ts', '9.ts'].map((f) => outcome(pool.requestParse(task(f)))))).toEqual(['parsed 8', 'parsed 9']);
      expect(ledger.all).toHaveLength(1);
      const teardown = pool.destroy();
      starter.finishExit();
      await teardown;
      expect([...ledger.live]).toEqual([]);
    });

    it.each(platforms)('on %s, treats a worker that posts its start after the cap as not started', async (platform) => {
      const { pool, ledger } = poolWithStalledStart(1, 0, { platform });
      const settled = await Promise.race([outcome(pool.requestParse(task('7.ts'))), sleep(3_000).then(() => null)]);
      expect(settled).toContain(`did not start within ${loadSettleMs}ms`);
      const [starter] = ledger.all;
      starter.postStart();
      expectTerminationRuleAtCap(starter, platform);
      // It keeps its place until it exits: parses fail at once.
      const held = pool.requestParse(task('8.ts'));
      expect(await rejectsAtOnce(held)).toBe('rejected');
      starter.deliverStart();
      expect(starter.terminatedAt).not.toBeNull();
      expect(ledger.all).toHaveLength(1);
      starter.finishExit();
      expect((await pool.requestParse(task('9.ts'))).durationMs).toBe(9);
      expect(ledger.all).toHaveLength(2);
      expect(ledger.peak).toBeLessThanOrEqual(1);
      await pool.destroy();
      expect([...ledger.live]).toEqual([]);
    });

    it.each(platforms)('on %s, destroy() terminates a worker still starting once the cap has passed since it was spawned, not before', async (platform) => {
      const capMs = 400;
      const destroyAfterMs = capMs / 2;
      const ledger = new IsolateLedger();
      const pool = new ParseWorkerPool({
        languages: ['typescript'] as Language[],
        size: 1,
        loadSettleMs: capMs,
        platform,
        createWorker: () => {
          const w = new SlowExitWorker(ledger, hangOrParse, 20);
          w.silentStart = true;
          return w;
        },
      });
      const [starter] = ledger.all;
      await sleep(destroyAfterMs);
      expect(starter.terminatedAt).toBeNull();
      const teardown = await Promise.race([pool.destroy().then(() => 'done'), sleep(3_000).then(() => 'still waiting')]);
      expect(teardown).toBe('done');
      const terminatedAfter = starter.terminatedAt! - starter.createdAt;
      expect(terminatedAfter).toBeGreaterThanOrEqual(capMs - 5);
      // Counted from the spawn, not from destroy(), which would be destroyAfterMs later.
      expect(terminatedAfter).toBeLessThan(capMs + destroyAfterMs / 2);
      expect([...ledger.live]).toEqual([]);
    });

    it('on Windows, terminates a worker left running past the cap once it reports ready, and its exit frees the place', async () => {
      const size = 1;
      const { pool, ledger } = poolWithStalledStart(size, 0, { platform: 'win32' });
      const settled = await Promise.race([outcome(pool.requestParse(task('7.ts'))), sleep(3_000).then(() => null)]);
      expect(settled).toContain(`did not start within ${loadSettleMs}ms`);
      const [starter] = ledger.all;
      expect(starter.terminatedAt).toBeNull();

      // Once it reports ready it has started, so it may be terminated; it keeps its place until it exits.
      starter.finishStart();
      expect(starter.terminatedAt).not.toBeNull();
      const held = pool.requestParse(task('8.ts'));
      expect(await rejectsAtOnce(held)).toBe('rejected');
      expect(ledger.all).toHaveLength(1);

      starter.finishExit();
      expect((await pool.requestParse(task('9.ts'))).durationMs).toBe(9);
      expect(ledger.all).toHaveLength(2);
      expect(ledger.peak).toBeLessThanOrEqual(size);
      await pool.destroy();
      expect([...ledger.live]).toEqual([]);
    });

    it('on Windows, destroy() terminates a worker left running past the cap and waits for it up to the exit cap', async () => {
      const logs: string[] = [];
      const exitSettleMs = 50;
      const { pool, ledger } = poolWithStalledStart(1, 0, { platform: 'win32', exitSettleMs, logs });
      for (let waited = 0; !logs.some((l) => l.includes('did not start within')) && waited < 3_000; waited += 10) await sleep(10);
      const [starter] = ledger.all;
      expect(starter.terminatedAt).toBeNull();

      // Teardown waits at most the startup cap for a start, and that has passed.
      const teardown = await Promise.race([pool.destroy().then(() => 'done'), sleep(3_000).then(() => 'still waiting')]);
      expect(teardown).toBe('done');
      expect(starter.terminatedAt).not.toBeNull();
      expect(starter.terminatedAt! - starter.createdAt).toBeGreaterThanOrEqual(loadSettleMs - 5);
      expect([...ledger.live]).toEqual([starter]);
      starter.finishExit();
      expect([...ledger.live]).toEqual([]);
    });

    it.each([
      { stalls: 'the first worker', stall: 0, files: ['7.ts'] },
      { stalls: 'the replacement after a hard timeout', stall: 1, files: ['hang0.ts', '7.ts'] },
    ])('replaces $stalls of a pool of 1 when it exits with code 0 before it has started', async ({ stall, files }) => {
      const size = 1;
      // A cap the test never reaches: the worker ends by itself before it.
      const { pool, ledger } = poolWithStalledStart(size, stall, { loadSettleMs: 10_000 });
      const outcomes = files.map((f) => outcome(pool.requestParse(task(f))));
      for (let waited = 0; !ledger.all[stall] && waited < 3_000; waited += 5) await sleep(5);
      // It ends by itself, as a worker whose event loop emptied.
      ledger.all[stall].finishExit(0);
      const settled = await Promise.race([Promise.all(outcomes), sleep(3_000).then(() => null)]);
      expect(settled).toEqual([...files.slice(0, -1).map(() => 'Error: Parse timed out after 30ms'), 'parsed 7']);
      expect(ledger.all).toHaveLength(stall + 2);
      expect(ledger.peak).toBeLessThanOrEqual(size);
      await pool.destroy();
      expect([...ledger.live]).toEqual([]);
    });

    it.each(platforms)('on %s, fails parses once a worker that did not start and one that did not exit hold every place', async (platform) => {
      const size = 2;
      const exitSettleMs = 120;
      // Worker 0 times out and never exits; worker 1 times out and exits, and its replacement (worker 2) never starts.
      const { pool, ledger } = poolWithStalledStart(size, 2, { stuck: 0, exitSettleMs, platform });
      const outcomes = ['hang0.ts', 'hang1.ts', '7.ts'].map((f) => outcome(pool.requestParse(task(f))));
      const settled = await Promise.race([Promise.all(outcomes), sleep(3_000).then(() => null)]);
      expect(settled).toEqual([
        'Error: Parse timed out after 30ms',
        'Error: Parse timed out after 30ms',
        expect.stringMatching(new RegExp(`did not start within ${loadSettleMs}ms or did not exit within ${exitSettleMs}ms`)),
      ]);
      expect(ledger.all).toHaveLength(3);
      expect(ledger.peak).toBeLessThanOrEqual(size);
      expectTerminationRuleAtCap(ledger.all[2], platform);
      const late = pool.requestParse(task('8.ts'));
      expect(await rejectsAtOnce(late)).toBe('rejected');
      await expect(late).rejects.toThrow('Parse pool has no worker to run on');

      // Either exit frees a place.
      ledger.all[2].finishExit();
      expect((await pool.requestParse(task('9.ts'))).durationMs).toBe(9);
      expect(ledger.all).toHaveLength(4);
      expect(ledger.peak).toBeLessThanOrEqual(size);
      ledger.all[0].finishExit();
      await pool.destroy();
      expect([...ledger.live]).toEqual([]);
    });

    it.each(platforms)('on %s, stops starting workers once workers that never start have used up the crash budget', async (platform) => {
      const ledger = new IsolateLedger();
      const pool = new ParseWorkerPool({
        languages: ['typescript'] as Language[],
        size: 1,
        loadSettleMs: 5,
        platform,
        createWorker: () => {
          const w = new SlowExitWorker(ledger, hangOrParse, 0);
          w.silentStart = true;
          // On Windows the pool leaves it running, so it ends by itself, after the cap.
          if (platform === 'win32') setTimeout(() => w.finishExit(), 15);
          return w;
        },
      });
      for (let waited = 0; pool.healthy && waited < 20_000; waited += 10) await sleep(10);
      expect(pool.healthy).toBe(false);
      const started = ledger.all.length;
      await sleep(50);
      expect(ledger.all).toHaveLength(started);
      await expect(pool.requestParse(task('1.ts'))).rejects.toThrow('parse pool exhausted its worker crash budget');
      expect(ledger.peak).toBeLessThanOrEqual(1);
      await pool.destroy();
      expect([...ledger.live]).toEqual([]);
    });
  });
});
