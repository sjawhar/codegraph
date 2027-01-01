// Shared sync memory (runbook row C26). Every shared `sync` or `init` the
// acceptance harness runs must finish at Node's default heap: the release
// launcher sets no --max-old-space-size. One that ends by a signal, or whose
// stderr holds V8's heap-exhaustion text, is FAIL SYNC_ABORTED
// (acceptance.shared-sync-finish), never UNKNOWN or ERROR. Each candidate or
// stock `sync` and `init` runs under peak-rss.py, both arms alike, so timed pairs
// keep the same overhead, and the wrapper's spawn-to-reap time is the timed
// seconds; its record gives the peak RSS, and a one-time probe of
// the candidate gives the heap limit its Node process gets. A run with no record
// or a zero reading is UNKNOWN, as is a command that cannot start.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { constants, homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineCheck } from './check-failure.mjs';

const sharedSyncFinish = defineCheck('acceptance.shared-sync-finish', 'SYNC_ABORTED');
export const PEAK_RSS_WRAPPER = fileURLToPath(new URL('./peak-rss.py', import.meta.url));
const heapProbe = fileURLToPath(new URL('./heap-limit-probe.cjs', import.meta.url));
// The fatal lines V8 prints when it cannot grow the heap, e.g. "FATAL ERROR: Reached
// heap limit Allocation failed - JavaScript heap out of memory".
const HEAP_EXHAUSTED = /FATAL ERROR: [^\n]*JavaScript heap out of memory|Fatal JavaScript out of memory[^\n]*/;
const INDEX_COMMANDS = new Set(['sync', 'init']);
const signalNames = new Map(Object.entries(constants.signals).map(([name, number]) => [number, name]));
const text = value => Buffer.isBuffer(value) ? value.toString() : String(value ?? '');
const mib = bytes => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

export function signalName(number) {
  return signalNames.get(number) ?? null;
}

// The CLI reads the shared configuration from XDG_CONFIG_HOME, or HOME/.config.
// An arm that has that file is a shared arm.
export function sharedArm(target) {
  const env = target?.env ?? process.env;
  const config = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config');
  return existsSync(join(config, 'codegraph', 'shared.json'));
}

// Arms are named by their state directory, `.codegraph-<label>`.
export function armLabel(target) {
  const dir = target?.env?.CODEGRAPH_DIR;
  if (!dir) return basename(target?.cwd ?? process.cwd());
  return basename(dir).replace(/^\.codegraph-/, '');
}

/**
 * Throws FAIL SYNC_ABORTED for a shared sync or init that did not finish: it
 * ended by a signal, or V8 reported that its heap was exhausted.
 */
export function assertSharedRunFinished({ command, target, at = null, exit = null, signal = null, stderr,
  maxRssBytes = null, heapLimitBytes = null, arm = null, anyArm = false }) {
  const shared = sharedArm(target);
  if (!shared && !anyArm) return;
  const heap = HEAP_EXHAUSTED.exec(text(stderr))?.[0];
  if (!signal && !heap) return;
  const subject = `${command} in arm ${arm ?? armLabel(target)}${at ? ` at ${at}` : ''}`;
  const how = `${signal ? `ended by ${signal}` : `exited ${exit}`}${heap ? ' with V8 heap exhaustion' : ''}`;
  const memory = `${maxRssBytes ? `peak RSS ${mib(maxRssBytes)}` : 'no peak RSS record'}; `
    + `${heapLimitBytes ? `heap limit ${mib(heapLimitBytes)}` : 'heap limit unknown'}`;
  const tail = text(stderr).split('\n').filter(Boolean).slice(-12).join('\n');
  throw sharedSyncFinish.fail({ subject }, `${shared ? 'shared' : 'standalone'} ${subject} ${how} (${memory})\n${tail}`);
}

/**
 * The same check for a `sync` or `init` that a tool ran itself (check-repair.mjs,
 * the class controls and standalone-parity.mjs): `result` is its spawnSync
 * result in `target` ({ cwd, env }). Other commands pass, and so does a run that
 * the tool's own timeout stopped (`result.error`): the tool reports that one.
 * `anyArm` checks an arm that is not shared (standalone-parity's --after CLI).
 * A failure carries `fixture` for the tool's report. Returns `result`.
 */
export function assertRunFinished(args, target, result, { at = null, arm = null, anyArm = false, fixture } = {}) {
  if (!INDEX_COMMANDS.has(args[0]) || result.error) return result;
  try {
    assertSharedRunFinished({ command: args[0], target, at, arm, anyArm, exit: result.status, signal: result.signal,
      stderr: result.stderr });
  } catch (error) {
    if (fixture) error.fixture = fixture;
    throw error;
  }
  return result;
}

// Gives a class-check fixture (repair-fixture.mjs) the check on each `sync` and
// `init` that its codegraph() runs with the candidate `cli`, setUp's shared init
// included; another CLI's runs (an older baseline) are not the candidate's. The
// arm is the checkout directory's name.
export function finishedFixture(fixture, { cli = fixture.cli } = {}) {
  const codegraph = fixture.codegraph.bind(fixture);
  fixture.codegraph = (cwd, args, options = {}) => {
    const result = codegraph(cwd, args, options);
    if ((options.cli ?? fixture.cli) !== cli) return result;
    return assertRunFinished(args, { cwd, env: fixture.env(cwd, options.extra) }, result,
      { at: options.label ?? null, arm: basename(cwd), fixture });
  };
  return fixture;
}

// The candidate or stock CLI followed by sync or init, run directly or as the
// arguments of a shell (the delay control and the measure-first I/O reader).
function indexCommand(program, args, clis) {
  const argv = [program, ...args];
  const at = argv.findIndex((value, index) => clis.includes(value) && INDEX_COMMANDS.has(argv[index + 1]));
  return at < 0 ? null : { cli: argv[at], command: argv[at + 1], shell: at > 0 };
}

/**
 * Wraps a harness `run(program, args, target, flags)`. Other commands pass
 * through. `stage()` names the running stage; `note(entry)` receives each
 * measurement; `mark(text)` names the step of later runs until the next mark or
 * drain; a `where` flag names one run.
 */
export function syncMemory({ run, cli, stockCli, stage = () => null, note = () => {}, log = console.log,
  python = 'python3', wrapper = PEAK_RSS_WRAPPER }) {
  const clis = [cli, stockCli].filter(Boolean);
  const heapLimits = new Map();
  const pending = [];
  let marked = null;

  // The heap limit V8 gives the CLI's Node process, read once per CLI.
  function heapLimit(program, target) {
    if (heapLimits.has(program)) return heapLimits.get(program);
    let probe = null;
    const dir = mkdtempSync(join(tmpdir(), 'codegraph-heap-limit-'));
    try {
      const output = join(dir, 'probe.json');
      const env = target.env ?? process.env;
      const options = [env.NODE_OPTIONS, `--require ${JSON.stringify(heapProbe)}`].filter(Boolean).join(' ');
      run(program, ['--version'], { ...target, env: { ...env, NODE_OPTIONS: options, CODEGRAPH_HEAP_LIMIT_PROBE: output } },
        { permitFailure: true });
      if (existsSync(output)) probe = JSON.parse(readFileSync(output, 'utf8'));
    } catch {
      probe = null;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    heapLimits.set(program, probe);
    log(`heap-limit ${JSON.stringify(probe ? { cli: program, ...probe } : { cli: program, heapLimitBytes: null })}`);
    return probe;
  }

  function measuredRun(program, args, target, flags = {}) {
    const { where, ...runFlags } = flags ?? {};
    const index = indexCommand(program, args, clis);
    if (!index) return run(program, args, target, runFlags);
    const shared = sharedArm(target);
    const running = stage();
    const at = where ?? marked ?? (running ? `stage ${running}` : null);
    const name = `${index.command} in arm ${armLabel(target)}${at ? ` at ${at}` : ''}`;
    const heapLimitBytes = shared && index.cli === cli ? heapLimit(index.cli, target)?.heapLimitBytes ?? null : null;
    const dir = mkdtempSync(join(tmpdir(), 'codegraph-peak-rss-'));
    const record = join(dir, 'record.json');
    let result;
    let measured = null;
    try {
      try {
        result = run(program, args, target, { ...runFlags, permitFailure: true, peakRss: { record, python, wrapper } });
      } catch (error) {
        // The wrapper itself did not start: an environment error, not a check result.
        if (!String(error?.syscall ?? '').startsWith('spawn')) throw error;
        throw new Error(`UNKNOWN: ${name} did not start under the peak RSS wrapper: ${error.message}`, { cause: error });
      }
      if (existsSync(record)) measured = JSON.parse(readFileSync(record, 'utf8'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const exit = measured ? measured.exit : result.status;
    let signal = measured ? measured.signal : result.signal ?? null;
    // A shell reports a command that a signal ended as 128 plus the signal number.
    if (!signal && index.shell && exit > 128) signal = signalName(exit - 128);
    const maxRssBytes = measured?.maxRssBytes ?? null;
    // run() gives the wrapper's spawn-to-reap seconds when it wrote a record.
    const seconds = result.seconds;
    const entry = { command: index.command, arm: armLabel(target), shared, at, exit, signal, seconds, maxRssBytes,
      heapLimitBytes };
    log(`peak-rss ${JSON.stringify(entry)}`);
    note(entry);
    pending.push(entry);
    assertSharedRunFinished({ command: index.command, target, at, exit, signal, stderr: result.stderr, maxRssBytes, heapLimitBytes });
    if (!measured) {
      const reason = text(result.stderr).split('\n').filter(line => line.startsWith('UNKNOWN: ')).at(-1)
        ?? `the wrapper wrote no record (exit ${result.status ?? result.signal})`;
      throw new Error(`UNKNOWN: ${name} has no peak RSS record: ${reason}`);
    }
    if (!(Number.isSafeInteger(maxRssBytes) && maxRssBytes > 0)) {
      throw new Error(`UNKNOWN: ${name} recorded no peak RSS (${maxRssBytes})`);
    }
    if (!runFlags.permitFailure && exit !== 0) {
      throw new Error(`${program} ${args.join(' ')} exited ${exit ?? signal}\n${result.stdout}${result.stderr}`);
    }
    // `childPid` is the measured program's pid (the wrapper's record); `pid` stays the wrapper's.
    return { ...result, seconds, status: exit, signal, childPid: measured.pid ?? null, peakRss: entry };
  }

  return {
    run: measuredRun,
    mark(text) { marked = text ?? null; },
    // The measurements since the last drain, for a decision record.
    drain() {
      marked = null;
      return pending.splice(0);
    },
  };
}

// Gives a harness context the measured runner once.
export function withSyncMemory(ctx, options = {}) {
  if (ctx.syncMemory) return ctx;
  const memory = syncMemory({ run: ctx.run, cli: ctx.cli, stockCli: ctx.stockCli, ...options });
  return { ...ctx, run: memory.run, syncMemory: memory };
}
