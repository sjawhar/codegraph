/**
 * Parse worker pool — runs tree-sitter parsing across N worker threads so a full
 * `codegraph index` uses every core instead of pinning one.
 *
 * Why this exists: `ExtractionOrchestrator.indexAll()` already reads files in
 * parallel, but it parsed them through a SINGLE worker thread, so on an
 * N-core machine indexing a large repo used one core and left the rest idle
 * (issue #1015, the parse-time half of #320). Spreading the parse calls across a
 * pool of workers — each its own tree-sitter WASM heap — restores multi-core
 * throughput. SQLite storage stays on the main thread (it isn't thread-safe), so
 * only the CPU-bound parse step is parallelised; results are stored as they
 * arrive, in whatever order they finish.
 *
 * Design mirrors {@link ../mcp/query-pool} (idle-list dispatch, lazy growth,
 * throttled cold-starts, crash recovery), with parse-specific behaviour:
 *   - per-worker recycle: WASM linear memory grows but never shrinks, so each
 *     worker is torn down and replaced after `recycleInterval` parses to reclaim
 *     its heap — the same reason the old single worker recycled.
 *   - reject, don't retry: a parse that crashes or times out its worker REJECTS
 *     (with a message the orchestrator's retry pass recognises) rather than being
 *     silently requeued — the orchestrator owns the smarter two-stage retry
 *     (fresh worker, then comment-stripped) on a clean WASM heap.
 *   - a size-1 pool reproduces the old single-worker path exactly, which is the
 *     conservative rollback: set `CODEGRAPH_PARSE_WORKERS=1`.
 *
 * Memory: peak scales with pool size (≈ size × a worker's pre-recycle heap), so
 * the default is capped and the env var lets constrained machines dial it down.
 * A worker the pool terminates keeps its place in that size until it has
 * exited, so the pool never holds more isolates than its size.
 */

import { Worker } from 'worker_threads';
import type { Language, ExtractionResult } from '../types';
import { DEFAULT_PARSE_TIMEOUT_MS, resolveParseBudgetMs } from './parse-budget';

export { resolveParseBudgetMs, resolveParseTimeoutMs } from './parse-budget';

/**
 * Minimal worker surface the pool drives — satisfied by a real `worker_threads`
 * Worker. Abstracted so tests can inject a fake worker and exercise the pool's
 * queue / growth / recycle / crash-recovery logic without spawning threads or a
 * built `dist/`.
 */
export interface ParsePoolWorker {
  postMessage(msg: unknown): void;
  /** Its promise fulfils once the worker has exited, as `worker_threads.Worker`'s does. */
  terminate(): Promise<number> | void;
  on(event: 'message', cb: (m: unknown) => void): void;
  on(event: 'error', cb: (e: Error) => void): void;
  on(event: 'exit', cb: (code: number) => void): void;
}

/** A single file to parse. `language` is resolved on the main thread (it holds
 *  the project's codegraph.json extension overrides) and handed to the worker. */
export interface ParseTask {
  filePath: string;
  content: string;
  language: Language;
  frameworkNames?: string[];
}

/** Default upper bound on the pool size derived from the core count. */
const DEFAULT_PARSE_POOL_CAP = 8;
/** Hard ceiling on pool size regardless of an explicit env override. */
const MAX_PARSE_POOL_SIZE = 16;
/** Parses a worker performs before it's recycled to reclaim WASM heap. */
const DEFAULT_RECYCLE_INTERVAL = 250;
/** Time an average file takes to parse, in ms, until a run has measured its own. */
const TYPICAL_PARSE_MS = 3.5;
/** Parses to measure before trusting them. A worker's first isn't measured: it runs cold. */
const PARSES_TO_MEASURE = 8;
/**
 * What a further worker has to save, in ms of the run's wall clock, to be worth
 * starting. A start costs about 150 ms of CPU, so a run gives up at most about
 * 40 ms for the CPU and memory of a worker it does without.
 */
const WORKER_WORTH_MS = 40;
/**
 * A worker is only killed once a parse has gone this many × its budget with no
 * result. The base timer firing is NOT proof the parse is still running: after
 * a long synchronous main-thread stretch (the SQLite store on slow disks,
 * issue #1231) Node runs the timers phase before the poll phase, so the
 * expired timer fires BEFORE an already-delivered `parse-result` is processed.
 * Killing at the base timeout therefore produced false timeouts on parses that
 * finished instantly (even 0-byte files). Instead the base timer only marks
 * the job late; a result that arrives before this backstop is accepted, and
 * only a worker that stays silent the whole window is treated as hung.
 */
const HARD_KILL_MULTIPLIER = 3;
/**
 * How long a worker may take to start up — loading its modules, then its
 * grammars — before the pool terminates it anyway. Terminating a worker while
 * it is still loading its modules can take the whole process down with an
 * access violation (0xC0000005, seen on Windows; see worker-teardown.ts), so a
 * starting worker is terminated only once it has reported ready or gone away,
 * or at this cap. destroy() waits on a worker still starting until this long
 * after its spawn: a pool torn down right after a short index often has a
 * late-spawned worker in exactly that state. Whether a worker has started is
 * read from a flag it sets just before it reports ready, not from its message,
 * which a busy main thread reads only later. During use, a worker that has not
 * started by the cap keeps its place in the pool until it exits, like a
 * terminated worker past WORKER_EXIT_SETTLE_MS, and it counts against the
 * crash budget, so a platform where no worker starts stops respawning. Off
 * Windows the pool terminates it at the cap. On Windows it is terminated only
 * once it reports ready (it has started by then) or at destroy(): until then
 * it runs on. A start finishes in well under a second normally and a few
 * seconds under heavy load; the cap only bounds a start that is wedged.
 */
const GRAMMAR_LOAD_SETTLE_MS = 15_000;
/**
 * How long the pool waits for a worker it has terminated (timed out, recycled
 * or crashed) to exit before it stops counting on that exit. Until it exits the
 * worker still holds its isolate and WASM heap, so it keeps its place in the
 * pool's size and its replacement starts only then: starting it at once let k
 * hard timeouts leave size + k isolates alive. Termination normally completes
 * within milliseconds (a worker spinning in a WebAssembly loop took 3-13 ms on
 * Node 24). Past this cap the pool logs the worker and runs on its other
 * places; the worker keeps its place until it does exit. When every place is
 * held so, or by a worker that did not start (GRAMMAR_LOAD_SETTLE_MS), nothing
 * can parse, so queued and new parses fail at once instead of waiting for
 * ever; they run again once one of those workers exits. destroy() waits on a
 * terminated worker for at most this long.
 */
const WORKER_EXIT_SETTLE_MS = 15_000;
/**
 * Max workers cold-starting at once. A worker's cold start is heavy (module load
 * + grammar WASM compile); starting the whole pool simultaneously thrashes CPU.
 * Warming a couple at a time keeps each start fast while the pool still reaches
 * full size within a few parses of a large run.
 */
const MAX_CONCURRENT_SPAWN = 2;
/**
 * Total worker deaths before the pool stops respawning and fails outstanding
 * work, so a systematically-broken worker platform degrades instead of
 * respawning forever. Set high: normal per-file WASM crashes are cleared by the
 * orchestrator's retry pass and shouldn't trip this on a merely-crashy repo.
 */
const CRASH_BUDGET = 100;

/**
 * Resolve the pool size from the `CODEGRAPH_PARSE_WORKERS` override and the
 * machine's core count.
 *   - explicit `0` or `1` → 1 worker (the old single-worker path; the rollback).
 *   - explicit `N` → N, clamped to [1, 16].
 *   - unset / blank / non-numeric → `clamp(cores - 1, 1, 8)` (leave a core for
 *     the main thread + UI; never zero — parsing always needs a worker).
 */
export function resolveParsePoolSize(envVal: string | undefined, cpuCount: number): number {
  if (envVal !== undefined && envVal !== '') {
    const n = Number(envVal);
    if (Number.isFinite(n) && n >= 0) {
      return Math.max(1, Math.min(Math.floor(n), MAX_PARSE_POOL_SIZE));
    }
    // non-numeric / negative → fall through to the default
  }
  return Math.max(1, Math.min(cpuCount - 1, DEFAULT_PARSE_POOL_CAP));
}

/**
 * How many workers `parseMs` of parsing is worth. W workers take parseMs / W,
 * so one more saves about parseMs / W², and past that it only costs. A small
 * project's few hundred ms of parsing is done sooner than most of the pool could
 * start: 4 workers index a 150-file repo as fast as 8, with a third less CPU
 * and memory.
 */
export function workersWorthStarting(parseMs: number, maxSize: number): number {
  return Math.max(1, Math.min(maxSize, Math.ceil(Math.sqrt(parseMs / WORKER_WORTH_MS))));
}

/**
 * How many files a worker may run ahead of the ordered commit. Once the window
 * is out, every worker waits for the file at the commit cursor, so one slow file
 * stops them all: at 2 a worker, rocksdb's sat idle for half their time. A file
 * waiting its turn holds its text and its results, which a window of this size
 * keeps to a few MB on any ordinary project.
 */
const PARSE_WINDOW_PER_WORKER = 8;

/** How many files may be out at once: being parsed, or parsed and waiting their turn to commit. */
export function parseWindowSize(poolSize: number): number {
  return poolSize * PARSE_WINDOW_PER_WORKER;
}

interface ParseJob {
  id: number;
  task: ParseTask;
  resolve: (r: ExtractionResult) => void;
  reject: (e: Error) => void;
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** Full budget for this parse (base timeout + size scaling), for late-result logging. */
  budgetMs?: number;
  /** The base timer fired with no result yet — accept a late result, kill at the backstop. */
  timerExpired?: boolean;
  hardKillTimer?: ReturnType<typeof setTimeout>;
}

/** Shape of a message a worker posts back (grammar-load ack or a parse result). */
interface ParseWorkerMessage {
  type?: string;
  id?: number;
  result?: ExtractionResult;
  /** Worker-side parse duration — the worker's own clock, immune to main-thread stalls. */
  parseMs?: number;
}

export interface ParseWorkerPoolOptions {
  /** Languages to load grammars for in every worker at spawn. */
  languages: Language[];
  /** Number of worker threads (≥1). Clamp the resolved value before passing. */
  size: number;
  /** Compiled `parse-worker.js` path. Required unless `createWorker` is given. */
  workerScriptPath?: string;
  /** Parses per worker before recycle. Default 250. */
  recycleInterval?: number;
  /** Base per-parse timeout (ms); scaled by file size per parse. Default 10s. */
  parseTimeoutMs?: number;
  /** Worker factory (tests inject a fake). Defaults to a real `worker_threads` Worker. */
  createWorker?: () => ParsePoolWorker;
  /** How long a worker may take to start before the pool terminates it, during use and in destroy() (see GRAMMAR_LOAD_SETTLE_MS; tests shorten it). Default 15s. */
  loadSettleMs?: number;
  /** How long the pool waits for a terminated worker to exit before it treats it as overdue (see WORKER_EXIT_SETTLE_MS; tests shorten it). Default 15s. */
  exitSettleMs?: number;
  /** Platform whose rule for a worker still starting at the cap applies (see GRAMMAR_LOAD_SETTLE_MS; tests set it). Default `process.platform`. */
  platform?: NodeJS.Platform;
  /** Optional verbose logger (the orchestrator's `[worker] …` logger). */
  log?: (msg: string) => void;
  /**
   * How many files this run will parse, when the caller knows. The pool then
   * starts and grows to what that much parsing is worth (workersWorthStarting),
   * by a typical file's cost at first and by the run's own once it has measured
   * some; left out, it grows to `size` as work queues.
   */
  expectedParses?: number;
  /**
   * Pre-read grammar WASM bytes keyed by language, forwarded to every worker's
   * `load-grammars` message so a spawn/respawn loads grammars from memory
   * instead of re-reading them from disk — on slow storage each respawn's
   * grammar re-read otherwise amplifies the very I/O contention that caused
   * the respawn (issue #1231). Best-effort: a missing language falls back to
   * the worker's own disk read.
   */
  grammarBuffers?: Record<string, Uint8Array>;
}

export class ParseWorkerPool {
  private idle: ParsePoolWorker[] = [];
  private queue: ParseJob[] = [];
  private inflight = new Map<ParsePoolWorker, ParseJob>();
  private workers = new Set<ParsePoolWorker>();
  // Spawned but not yet 'grammars-loaded'. Growth counts these so a single first
  // parse doesn't spawn the whole pool before the eager worker reports ready.
  private pending = new Set<ParsePoolWorker>();
  // Each worker's grammar load, settled when it reports 'grammars-loaded' or
  // goes away — what destroy() waits on before terminating it — and `cap`,
  // which takes a worker still loading after loadSettleMs out of service (see
  // GRAMMAR_LOAD_SETTLE_MS). `flag` is shared with the worker, which sets it
  // just before it posts 'grammars-loaded': the pool reads it, not its message
  // queue, before it treats the worker as not started (see startedNow).
  private loads = new Map<ParsePoolWorker, { settled: Promise<void>; settle: () => void; cap: ReturnType<typeof setTimeout>; flag: Int32Array }>();
  // Workers whose start the pool has handled, from their message or their flag.
  private started = new WeakSet<ParsePoolWorker>();
  // Workers the pool has taken out of service (timed out, recycled, crashed or
  // not started in time) whose 'exit' hasn't fired yet. Each still holds its
  // isolate, so it keeps its place in maxSize until it exits, and its
  // replacement starts only then. `stop` terminates it, if that has not been
  // done yet. `settled` resolves when it leaves this map or
  // WORKER_EXIT_SETTLE_MS passes after its termination.
  private retiring = new Map<ParsePoolWorker, { settled: Promise<void>; leave: () => void; stop: () => void }>();
  // Retiring workers past their deadline: taken out of service because they
  // did not start within loadSettleMs ('start'), or not exited
  // WORKER_EXIT_SETTLE_MS after their termination ('exit'). They keep their
  // places; when they hold all of them the pool fails parses at once (see
  // `stuck`).
  private overdue = new Map<ParsePoolWorker, 'start' | 'exit'>();
  // Workers whose 'exit' has fired.
  private exited = new WeakSet<ParsePoolWorker>();
  private parseCounts = new Map<ParsePoolWorker, number>();
  private nextId = 1;
  private totalCrashes = 0;
  private destroyed = false;
  private parsesDone = 0;
  private parsesMeasured = 0;
  private parseMsMeasured = 0;

  private readonly languages: Language[];
  private readonly maxSize: number;
  private readonly expectedParses?: number;
  private readonly recycleInterval: number;
  private readonly parseTimeoutMs: number;
  private readonly createWorker: () => ParsePoolWorker;
  private readonly loadSettleMs: number;
  private readonly exitSettleMs: number;
  // Off Windows a worker still starting at the cap is terminated then (see GRAMMAR_LOAD_SETTLE_MS).
  private readonly terminatesStarting: boolean;
  private readonly log: (msg: string) => void;
  private readonly grammarBuffers?: Record<string, Uint8Array>;

  constructor(opts: ParseWorkerPoolOptions) {
    this.languages = opts.languages;
    this.grammarBuffers = opts.grammarBuffers;
    this.maxSize = Math.max(1, Math.min(opts.size, MAX_PARSE_POOL_SIZE));
    this.expectedParses = opts.expectedParses;
    this.recycleInterval = opts.recycleInterval ?? DEFAULT_RECYCLE_INTERVAL;
    this.parseTimeoutMs = opts.parseTimeoutMs ?? DEFAULT_PARSE_TIMEOUT_MS;
    this.loadSettleMs = opts.loadSettleMs ?? GRAMMAR_LOAD_SETTLE_MS;
    this.exitSettleMs = opts.exitSettleMs ?? WORKER_EXIT_SETTLE_MS;
    this.terminatesStarting = (opts.platform ?? process.platform) !== 'win32';
    this.log = opts.log ?? (() => {});
    if (opts.createWorker) {
      this.createWorker = opts.createWorker;
    } else if (opts.workerScriptPath) {
      const scriptPath = opts.workerScriptPath;
      // Deliberately no `resourceLimits.stackSizeMb`: a bigger worker stack
      // only moves the cliff a deeply nested file falls off (#1581 — the
      // 8 MiB main thread still dies at 100k levels). The native kernel
      // guards its own recursion against THIS thread's real stack bounds
      // (codegraph-kernel/src/stack.rs) and defers such a file to the wasm
      // path, which catches its JS RangeError per file.
      this.createWorker = () => new Worker(scriptPath);
    } else {
      throw new Error('ParseWorkerPool requires workerScriptPath or createWorker');
    }
    this.spawnOne(); // one eager warm worker, ready for the first parse
  }

  /**
   * Spawn the pool up front, as far as the run is worth it. The default
   * demand-driven growth avoids paying worker boot for small jobs, but a bulk
   * index knows how much work is coming — on a fast repo the one-by-one ramp-up
   * otherwise consumes most of the parse phase (each worker boot is a fresh Node
   * isolate + grammar load, ~hundreds of ms, and growth only triggers as queue
   * pressure builds).
   */
  prewarm(): void {
    while (this.workers.size < this.wantedSize()) {
      const before = this.workers.size;
      this.spawnOne();
      if (this.workers.size === before) break; // spawn failed / breaker tripped
    }
  }

  /** The workers the parsing still to come is worth. */
  private wantedSize(): number {
    if (this.expectedParses === undefined) return this.maxSize;
    const left = Math.max(0, this.expectedParses - this.parsesDone);
    const each = this.parsesMeasured >= PARSES_TO_MEASURE ? this.parseMsMeasured / this.parsesMeasured : TYPICAL_PARSE_MS;
    return workersWorthStarting(left * each, this.maxSize);
  }

  /** Pool size cap (for logging). */
  get size(): number { return this.maxSize; }

  /** Live worker count (for tests). */
  get liveWorkers(): number { return this.workers.size; }

  /** Isolates the pool holds: workers in service and terminated ones still exiting. */
  private get isolates(): number { return this.workers.size + this.retiring.size; }

  /** Every place is held by a worker that did not start or exit in time: no worker can run. */
  private get stuck(): boolean { return this.overdue.size >= this.maxSize; }

  private stuckMessage(): string {
    const late = new Set(this.overdue.values());
    const held = [
      ...(late.has('start') ? [`did not start within ${this.loadSettleMs}ms`] : []),
      ...(late.has('exit') ? [`did not exit within ${this.exitSettleMs}ms of being terminated`] : []),
    ].join(' or ');
    return `Parse pool has no worker to run on: all ${this.maxSize} of its places are held by workers that ${held}`;
  }

  /** How many places workers past their deadline hold, for the log. */
  private overdueNote(): string {
    return `(${this.overdue.size} of ${this.maxSize} places held by workers that did not start or exit in time)${this.stuck ? '; no worker can run, so parses fail until one exits' : ''}`;
  }

  /** False once the crash budget is exhausted (or after destroy). */
  get healthy(): boolean {
    return !this.destroyed && this.totalCrashes < CRASH_BUDGET;
  }

  /**
   * Parse one file on the pool. Resolves with the extraction result, or REJECTS
   * if the parse times out or its worker crashes — the caller records the error
   * and (for worker-exit/OOM/timeout rejections) re-attempts in its retry pass.
   */
  requestParse(task: ParseTask): Promise<ExtractionResult> {
    if (this.destroyed) return Promise.reject(new Error('Parse pool destroyed'));
    return new Promise<ExtractionResult>((resolve, reject) => {
      this.queue.push({ id: this.nextId++, task, resolve, reject, settled: false });
      this.drain();
    });
  }

  private spawnOne(): void {
    if (this.destroyed || this.isolates >= this.maxSize || !this.healthy) return;
    let w: ParsePoolWorker;
    try {
      w = this.createWorker();
    } catch {
      this.totalCrashes++; // counts toward the circuit breaker
      return;
    }
    this.workers.add(w);
    this.pending.add(w);
    this.parseCounts.set(w, 0);
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    const cap = setTimeout(() => this.onStartTimeout(w), this.loadSettleMs);
    cap.unref?.();
    const flag = new Int32Array(new SharedArrayBuffer(4));
    this.loads.set(w, { settled, settle, cap, flag });
    w.on('message', (m) => this.onMessage(w, (m ?? {}) as ParseWorkerMessage));
    w.on('error', (e) => { this.loadSettled(w); this.onWorkerGone(w, `Worker error: ${e?.message ?? 'unknown'}`); });
    w.on('exit', (code) => {
      this.exited.add(w);
      this.loadSettled(w);
      this.retiring.get(w)?.leave();
      // Whatever its code: a worker that ends by itself while starting would
      // otherwise stay registered as starting, with nothing left to replace it.
      this.onWorkerGone(w, `Worker exited with code ${code}`);
    });
    // Load grammars; the worker replies 'grammars-loaded' and only then is idle.
    // It sets `started` just before it replies (see startedNow). Pre-read WASM
    // bytes (when the orchestrator provided them) make this a memory load
    // instead of a per-spawn disk read.
    w.postMessage({ type: 'load-grammars', languages: this.languages, grammarBuffers: this.grammarBuffers, started: flag });
  }

  private onMessage(w: ParsePoolWorker, m: ParseWorkerMessage): void {
    if (m.type === 'grammars-loaded') {
      this.onStarted(w);
      return;
    }
    if (m.type === 'parse-result') {
      const job = this.inflight.get(w);
      if (!job || (m.id !== undefined && m.id !== job.id)) return; // stale (post-recycle)
      this.inflight.delete(w);
      this.parsesDone++;
      if (typeof m.parseMs === 'number' && this.parseCounts.get(w) !== 1) {
        this.parsesMeasured++;
        this.parseMsMeasured += m.parseMs;
      }
      if (job.timerExpired) {
        // The base timer fired before this result was processed. That almost
        // always means the MAIN THREAD was stalled (sync SQLite store on slow
        // disks) while the parse itself finished long ago — the worker's own
        // clock (parseMs) tells the two apart. Either way the result is here
        // and valid: accept it instead of the old behaviour (kill worker +
        // reject), which turned every main-thread stall into false timeouts
        // and dropped files (issue #1231).
        const parseMs = typeof m.parseMs === 'number' ? Math.round(m.parseMs) : undefined;
        const detail = parseMs === undefined
          ? ''
          : parseMs < (job.budgetMs ?? this.parseTimeoutMs)
            ? ` (parse took ${parseMs}ms in-worker — the main thread was stalled, not the parse)`
            : ` (parse genuinely took ${parseMs}ms)`;
        this.log(`Late parse-result accepted: ${job.task.filePath}${detail}`);
      }
      // Recycle the worker once it's done enough parses to have grown its WASM
      // heap; otherwise return it to the idle set for the next job.
      if ((this.parseCounts.get(w) ?? 0) >= this.recycleInterval) {
        this.recycle(w);
      } else {
        this.idle.push(w);
      }
      this.settle(job, m.result);
      this.drain();
    }
  }

  /** A worker died (crash hook / OOM exit / spawn error). Reject its in-flight
   *  parse so the caller's retry pass can re-attempt it, then respawn. */
  private onWorkerGone(w: ParsePoolWorker, message: string): void {
    if (!this.workers.has(w)) return; // already handled (error+exit both fire), or recycled
    this.removeWorker(w);
    this.totalCrashes++;
    const job = this.inflight.get(w);
    this.inflight.delete(w);
    if (job) this.settle(job, undefined, new Error(message));
    this.retire(w); // replaced once it has exited, to keep capacity
    this.drain();
  }

  /** Tear down a worker that has hit its recycle threshold and replace it. Not a
   *  crash, so it doesn't count against the budget. */
  private recycle(w: ParsePoolWorker): void {
    this.log(`Recycling worker after ${this.parseCounts.get(w)} parses (heap: ${Math.round(process.memoryUsage().rss / 1024 / 1024)}MB RSS)`);
    this.removeWorker(w);
    this.retire(w); // replaced once it has exited
  }

  /**
   * Terminate a worker already taken out of service, and replace it once it
   * has exited. Until its 'exit' it still holds its isolate and WASM heap, so
   * it keeps its place in the pool's size. Never awaited inline: terminate()
   * can take long or, if WASM is wedged, never complete; past `exitSettleMs`
   * the worker is overdue (see WORKER_EXIT_SETTLE_MS) but still keeps its place.
   * A worker that did not start is overdue at once (`late` 'start'); on
   * Windows it is not terminated yet (see GRAMMAR_LOAD_SETTLE_MS).
   */
  private retire(w: ParsePoolWorker, late?: 'start'): void {
    if (this.retiring.has(w)) return; // already retiring (e.g. destroy() called from the logger mid-recycle)
    if (this.exited.has(w)) {
      // Already gone (a crash exit): nothing holds its place.
      if (this.healthy && !this.destroyed) this.spawnOne();
      return;
    }
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    let cap: ReturnType<typeof setTimeout> | undefined;
    const leave = (): void => {
      if (!this.retiring.delete(w)) return;
      this.overdue.delete(w);
      clearTimeout(cap);
      settle();
      if (this.healthy && !this.destroyed) this.spawnOne();
      this.drain();
    };
    const stop = (): void => {
      if (cap !== undefined || !this.retiring.has(w)) return; // terminated already, or gone
      cap = setTimeout(() => {
        if (!this.retiring.has(w)) return;
        // Not charged to the crash budget: no replacement starts while it holds
        // its place, so a worker that never exits cannot cause a respawn loop.
        if (!this.overdue.has(w)) this.overdue.set(w, 'exit');
        settle(); // destroy() stops waiting on it
        this.log(this.destroyed
          ? `Worker did not exit within ${this.exitSettleMs}ms of being terminated at teardown — not waiting for it`
          : `Worker did not exit within ${this.exitSettleMs}ms of being terminated — it keeps its place in the pool until it exits ${this.overdueNote()}`);
        this.drain();
      }, this.exitSettleMs);
      cap.unref?.();
      // Its place is freed by its 'exit' or by terminate() fulfilling (a real
      // Worker's promise fulfils on its 'exit'; a test fake's may be all there
      // is). A termination that throws or rejects frees nothing: the worker may
      // still be alive, so it keeps its place until it exits.
      let stopping: Promise<number> | void;
      try { stopping = w.terminate(); } catch { return; }
      if (stopping) stopping.then(leave, () => {});
    };
    this.retiring.set(w, { settled, leave, stop });
    if (late) this.overdue.set(w, late);
    if (late !== 'start' || this.terminatesStarting) stop();
  }

  /** The worker has started: its 'grammars-loaded' was read, or its flag says it has been posted. Handled once. */
  private onStarted(w: ParsePoolWorker): void {
    if (this.started.has(w)) return;
    this.started.add(w);
    this.loadSettled(w);
    if (!this.workers.has(w)) {
      // Out of service before it was ready. One left running because it was
      // still starting at the cap (Windows) has started now: terminate it.
      this.retiring.get(w)?.stop();
      return;
    }
    this.pending.delete(w);
    this.idle.push(w);
    this.drain();
  }

  /**
   * Whether the worker has started, read synchronously from the flag it sets
   * just before it posts 'grammars-loaded'. The main thread reads that message
   * only in a later poll phase, so a worker that posted it during a stall
   * would otherwise count as not started. A start read here is handled now.
   */
  private startedNow(w: ParsePoolWorker): boolean {
    const load = this.loads.get(w);
    if (load && Atomics.load(load.flag, 0) !== 0) this.onStarted(w);
    return this.started.has(w);
  }

  /** The worker's grammar load is over: it reported ready, errored or exited, or it did not start in time. */
  private loadSettled(w: ParsePoolWorker): void {
    const load = this.loads.get(w);
    if (!load) return;
    this.loads.delete(w);
    clearTimeout(load.cap);
    load.settle();
  }

  /**
   * The worker has not started within `loadSettleMs` (GRAMMAR_LOAD_SETTLE_MS).
   * Take it out of service, and off Windows terminate it: it keeps its place
   * until it exits, and while workers past their deadline hold every place,
   * parses fail at once instead of waiting for a worker that may never come.
   */
  private onStartTimeout(w: ParsePoolWorker): void {
    if (!this.loads.has(w) || this.startedNow(w)) return; // it started, errored or exited after all
    this.loadSettled(w); // ends the wait of a destroy() already under way, which then terminates it
    if (!this.workers.has(w)) return; // destroy() took it
    this.removeWorker(w);
    this.totalCrashes++; // counts toward the circuit breaker
    this.retire(w, 'start');
    if (this.retiring.has(w)) {
      this.log(this.terminatesStarting
        ? `Worker did not start within ${this.loadSettleMs}ms — stopped; it keeps its place in the pool until it exits ${this.overdueNote()}`
        : `Worker did not start within ${this.loadSettleMs}ms — left running, as terminating a worker still starting is unsafe on Windows; it keeps its place in the pool until it starts and is terminated, or exits ${this.overdueNote()}`);
    }
    this.drain();
  }

  /**
   * Terminate a worker, but not while it is still loading grammars: wait for
   * the load to finish (or the worker to go away), up to `loadSettleMs` after
   * the worker was spawned (GRAMMAR_LOAD_SETTLE_MS — see that constant for the
   * crash this avoids; the start cap settles the load). Then retire it like
   * any terminated worker and wait for it to exit, up to `exitSettleMs`
   * (WORKER_EXIT_SETTLE_MS).
   */
  private async terminateSettled(w: ParsePoolWorker): Promise<void> {
    const load = this.loads.get(w);
    if (load && !this.startedNow(w)) await load.settled;
    this.retire(w);
    await this.retiring.get(w)?.settled;
  }

  private removeWorker(w: ParsePoolWorker): void {
    this.workers.delete(w);
    this.pending.delete(w);
    this.parseCounts.delete(w);
    this.idle = this.idle.filter((x) => x !== w);
  }

  private dispatch(w: ParsePoolWorker, job: ParseJob): void {
    this.inflight.set(w, job);
    this.parseCounts.set(w, (this.parseCounts.get(w) ?? 0) + 1);
    // Scale the timeout for large files: base + 10s per 100KB (matches the
    // original single-worker formula so pathological-file behaviour is unchanged).
    const timeoutMs = resolveParseBudgetMs(this.parseTimeoutMs, job.task.content.length);
    job.budgetMs = timeoutMs;
    job.timer = setTimeout(() => this.onTimeout(w, job, timeoutMs), timeoutMs);
    job.timer.unref?.();
    w.postMessage({
      type: 'parse',
      id: job.id,
      filePath: job.task.filePath,
      content: job.task.content,
      frameworkNames: job.task.frameworkNames,
      language: job.task.language,
    });
  }

  /**
   * The base timer fired with no result processed yet. Do NOT kill or settle:
   * the timer firing doesn't prove the parse is still running — after a long
   * synchronous main-thread stretch Node services the timers phase before the
   * poll phase, so an already-delivered `parse-result` is still queued behind
   * this callback. Mark the job late (onMessage accepts a result that shows up)
   * and arm the hard-kill backstop for workers that are genuinely hung.
   */
  private onTimeout(w: ParsePoolWorker, job: ParseJob, ms: number): void {
    if (job.settled || !this.workers.has(w)) return;
    const graceMs = ms * (HARD_KILL_MULTIPLIER - 1);
    this.log(`TIMEOUT: ${job.task.filePath} exceeded ${ms}ms with no result — waiting up to ${graceMs}ms more for a late result before killing the worker`);
    job.timerExpired = true;
    job.hardKillTimer = setTimeout(() => this.onHardTimeout(w, job, ms * HARD_KILL_MULTIPLIER), graceMs);
    job.hardKillTimer.unref?.();
  }

  /** No result after the full hard-kill window — the worker really is hung. */
  private onHardTimeout(w: ParsePoolWorker, job: ParseJob, totalMs: number): void {
    if (job.settled || !this.workers.has(w)) return;
    this.log(`TIMEOUT: ${job.task.filePath} got no result after ${totalMs}ms — killing worker`);
    // Kill the (WASM-wedged) worker and reject this parse. A timeout isn't a
    // crash — don't charge the budget — but the worker is gone, so a
    // replacement keeps capacity; it starts once the killed worker has exited,
    // so the pool never holds more isolates than its size. The rejection
    // message contains "timed out" so the orchestrator's retry pass
    // re-attempts the file.
    this.removeWorker(w);
    this.inflight.delete(w);
    this.retire(w);
    this.settle(job, undefined, new Error(`Parse timed out after ${totalMs}ms`));
    this.drain();
  }

  private drain(): void {
    // Grow toward maxSize while queued work outstrips workers that are idle OR
    // already on their way up — throttled so we never cold-start the whole pool
    // at once, and never past maxSize isolates counting workers still exiting.
    while (
      this.queue.length > this.idle.length + this.pending.size &&
      this.workers.size < this.wantedSize() &&
      this.isolates < this.maxSize &&
      this.pending.size < MAX_CONCURRENT_SPAWN &&
      !this.destroyed &&
      this.healthy
    ) {
      this.spawnOne();
    }
    // Dispatch queued jobs to idle workers.
    while (this.idle.length && this.queue.length) {
      let job: ParseJob | undefined;
      while (this.queue.length && (job = this.queue.shift()) && job.settled) job = undefined;
      if (!job || job.settled) break;
      const w = this.idle.pop()!;
      this.dispatch(w, job);
    }
    // Hang-prevention: if there's queued work but nothing can ever run it (no
    // idle workers, none spawning, none alive, none exiting in time to be
    // replaced), fail it instead of hanging forever. Reached when the crash
    // budget is exhausted, after destroy, or when every place is held by a
    // worker that did not start or did not exit in time (see `overdue`).
    if (this.queue.length && this.idle.length === 0 && this.pending.size === 0 && this.workers.size === 0 && this.retiring.size === this.overdue.size) {
      const reason = this.destroyed ? 'parse pool destroyed'
        : this.stuck ? this.stuckMessage()
        : 'parse pool exhausted its worker crash budget';
      for (const job of this.queue.splice(0)) this.settle(job, undefined, new Error(reason));
    }
  }

  private settle(job: ParseJob, result?: ExtractionResult, err?: Error): void {
    if (job.settled) return;
    job.settled = true;
    if (job.timer) clearTimeout(job.timer);
    if (job.hardKillTimer) clearTimeout(job.hardKillTimer);
    if (err) job.reject(err);
    else job.resolve(result!);
  }

  /**
   * Recycle every idle worker now (fresh WASM heaps). The orchestrator calls
   * this before its retry pass so crash-on-memory files get the cleanest heap.
   */
  recycleAll(): void {
    for (const w of [...this.idle]) this.recycle(w);
  }

  /** Terminate all workers, reject any outstanding parses, and wait for every
   *  worker to exit (each up to `exitSettleMs` after its termination). */
  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    const ws = [...this.workers];
    // A worker left running because it had not started by the cap is
    // terminated now: teardown waits at most loadSettleMs for a start.
    const exiting = [...this.retiring.values()].map((r) => { r.stop(); return r.settled; });
    this.workers.clear();
    this.pending.clear();
    this.parseCounts.clear();
    this.idle = [];
    for (const job of [...this.inflight.values(), ...this.queue]) {
      this.settle(job, undefined, new Error('parse pool destroyed'));
    }
    this.inflight.clear();
    this.queue = [];
    await Promise.all([...ws.map((w) => this.terminateSettled(w)), ...exiting]);
  }
}
