#!/usr/bin/env node
// Class-check driver for the t7b root fixes.
//
//   "$runtime" --disable-warning=ExperimentalWarning scripts/shared-graph/check-repair.mjs \
//     --class {A|B|C|D|E} --cli "$pkg/bin/codegraph" --source "$code" --baseline "$stock/bin/codegraph" \
//     --scratch "$cell" [--case <name>]
// Exit 0 pass, 1 a named-class failure (prints the case, fixture and streams)
// in any case of the run, else 2 UNKNOWN (the instrument could not see the
// population it needs, or failed itself).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { CHECK_CODES, CheckFailure, isCheckFailure } from './check-failure.mjs';
import { Fixture, REPO, Unknown } from './repair-fixture.mjs';
import { finishedFixture } from './sync-memory.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const faults = join(here, 'faults.cjs');

export const WINDOW_KEYS = Object.freeze([
  'initial-verification', 'late-revalidation/wal', 'late-revalidation/private-swap', 'publication/wal', 'publication/private-swap',
]);

const windowKey = (window, route) => (route ? `${window}/${route}` : window);

/**
 * Counts the main-thread calls each reported window reached. A window that was
 * never reported, or reported with no call in it, is UNKNOWN, never zero.
 * @param {object[]} records faults.cjs inventory lines
 */
export function windowPopulation(records) {
  const population = Object.fromEntries(WINDOW_KEYS.map((key) => [key, {
    reported: 0, calls: 0, ops: [], workerCalls: 0, publish: [], unknown: 'window never reported',
  }]));
  const entry = (key) => (population[key] ??= { reported: 0, calls: 0, ops: [], workerCalls: 0, publish: [], unknown: 'window never reported' });
  for (const record of records) {
    if (!record.window) continue;
    const slot = entry(windowKey(record.window, record.route));
    if (record.publish && !slot.publish.includes(record.publish)) slot.publish.push(record.publish);
    if (record.kind === 'window') {
      if (record.edge === 'start') slot.reported++;
    } else if (record.kind === 'call') {
      if ((record.thread ?? 0) !== 0) slot.workerCalls++;
      else if (record.ordinal !== null && record.ordinal !== undefined) {
        slot.calls++;
        if (!slot.ops.includes(record.op)) slot.ops.push(record.op);
      }
    }
  }
  for (const slot of Object.values(population)) {
    if (slot.calls > 0) delete slot.unknown;
    else if (slot.reported > 0) slot.unknown = 'window reported but no call reached it';
  }
  return population;
}

// ---------------------------------------------------------------------------
function failWith(code, detail, message, fixture) {
  const failure = new CheckFailure(code, detail, message);
  failure.fixture = fixture;
  return failure;
}

const names = (stdout) => JSON.parse(stdout).map((entry) => entry.node.name);

// B: a source file the next sync cannot read must not leave the previous
// answer readable (STALE_READ).
function damagedSource(cell, options, name, damage, restore) {
  const original = 'export function staleAnchor() { return 9; }\n';
  // A shared sync or init that dies is FAIL SYNC_ABORTED (C26), not UNKNOWN.
  const fixture = finishedFixture(new Fixture(cell, name, { 'src/main.ts': original, 'control.ts': 'export function control() { return 1; }\n' },
    options)).setUp();
  const query = ['query', 'staleAnchor', '--json'];
  const healthy = fixture.codegraph(fixture.checkout, query, { label: 'healthy-query' });
  if (healthy.status !== 0 || names(healthy.stdout).join() !== 'staleAnchor') throw new Unknown('the healthy shared read did not find staleAnchor', fixture);
  for (const checkout of [fixture.checkout, fixture.fresh]) damage(join(checkout, 'src/main.ts'));
  try {
    fixture.codegraph(fixture.fresh, ['init', '--yes', '--local-only'], { label: 'fresh-init' });
    const fresh = fixture.codegraph(fixture.fresh, query, { label: 'fresh-query' });
    const control = fixture.codegraph(fixture.fresh, ['query', 'control', '--json'], { label: 'fresh-control' });
    if (fresh.status !== 0 || names(fresh.stdout).includes('staleAnchor') || names(control.stdout)[0] !== 'control') {
      throw new Unknown('the fresh index did not drop staleAnchor and keep control', fixture);
    }
    const sync = fixture.codegraph(fixture.checkout, ['sync'], { label: 'shared-sync' });
    const read = fixture.codegraph(fixture.checkout, query, { label: 'shared-query' });
    if (read.status === 0 && read.stdout.length > 0 && names(read.stdout).includes('staleAnchor')) {
      throw failWith('STALE_READ', { path: 'src/main.ts', subject: name },
        `${name}: sync exited ${sync.status}, then query exited 0 with the removed staleAnchor`, fixture);
    }
    if (sync.status === 0) throw failWith('MISSING_REFUSAL', { path: 'src/main.ts', subject: name }, `${name}: sync succeeded on an unreadable input`, fixture);
  } finally {
    for (const checkout of [fixture.checkout, fixture.fresh]) restore(join(checkout, 'src/main.ts'), original);
  }
  // With the source restored, the fresh answer is the healthy one again, so a
  // refusal is false and any other answer is stale.
  const recovered = fixture.codegraph(fixture.checkout, ['sync'], { label: 'recovery-sync' });
  const after = fixture.codegraph(fixture.checkout, query, { label: 'recovery-query' });
  const recovery = { path: 'src/main.ts', subject: `${name}-recovery` };
  if (recovered.status !== 0 || after.status !== 0) {
    throw failWith('FALSE_REFUSAL', recovery, `${name}: with the source restored, sync exited ${recovered.status} and query exited ${after.status}`, fixture);
  }
  if (after.stdout !== healthy.stdout) throw failWith('STALE_READ', recovery, `${name}: with the source restored, the read differs from the healthy read`, fixture);
  return { fixture: fixture.root, streams: fixture.streams };
}

// A: an empty untracked directory beside the Cargo members changes no fresh
// answer, so shared sync and reads must not refuse (FALSE_REFUSAL).
function cargoTargetEmpty(cell, options) {
  const fixture = finishedFixture(new Fixture(cell, 'cargo-target', {
    'Cargo.toml': '[workspace]\nmembers = ["*"]\nresolver = "2"\n',
    'app/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nglob-tools = "0.1.0"\n',
    'app/src/lib.rs': 'pub fn use_workspace() -> i32 { glob_tools::workspace_value() }\n',
    'provider/Cargo.toml': '[package]\nname = "glob-tools"\nversion = "0.1.0"\nedition = "2021"\n',
    'provider/src/lib.rs': 'pub fn workspace_value() -> i32 { 1 }\n',
  }, options)).setUp();
  const call = ['callees', 'use_workspace', '--file', 'app/src/lib.rs', '--json'];
  const healthy = fixture.codegraph(fixture.checkout, call, { label: 'healthy-callees' });
  const callees = healthy.status === 0 ? JSON.parse(healthy.stdout).callees.map((n) => `${n.name}@${n.filePath}`) : [];
  if (callees.join() !== 'workspace_value@provider/src/lib.rs') throw new Unknown('the healthy shared read did not reach provider', fixture);
  for (const checkout of [fixture.checkout, fixture.fresh]) {
    mkdirSync(join(checkout, 'target'));
    if (fixture.git(checkout, ['status', '--porcelain', '--untracked-files=all'])) throw new Unknown('target/ made Git dirty', fixture);
  }
  fixture.codegraph(fixture.fresh, ['init', '--yes', '--local-only'], { label: 'fresh-init' });
  const fresh = fixture.codegraph(fixture.fresh, call, { label: 'fresh-callees' });
  if (fresh.stdout !== healthy.stdout) throw new Unknown('the fresh index changed with target/; this is not the empty-target case', fixture);
  const sync = fixture.codegraph(fixture.checkout, ['sync'], { label: 'shared-sync' });
  const read = fixture.codegraph(fixture.checkout, call, { label: 'shared-callees' });
  rmdirSync(join(fixture.checkout, 'target'));
  if (sync.status !== 0 || read.status !== 0 || read.stdout !== healthy.stdout) {
    throw failWith('FALSE_REFUSAL', { path: 'target', subject: 'cargo-target-empty' },
      `empty target/: sync exited ${sync.status}, callees exited ${read.status} with ${read.stdout.length} bytes`, fixture);
  }
  return { fixture: fixture.root, streams: fixture.streams };
}

// C: shared mode is opted into with CODEGRAPH_SHARED_CONFIG alone (plan v22,
// architect decision 62 C: no XDG fallback), which s1's CLI 1 brings. With the
// variable unset, a standalone read must not read the XDG shared config, so a
// mode-000 file there changes nothing (CONFIG_ACCESS). Fixture.env builds the
// environment from nothing, so leaving the key out unsets it; an empty value is
// not unset. An engine that ignores the variable cannot be judged: UNKNOWN.
const sharedMode = (result) => {
  if (result.status !== 0) return false;
  try { return JSON.parse(result.stdout).mode === 'shared'; } catch { return false; }
};

function xdgMode000(cell, options) {
  if (process.getuid?.() === 0) throw new Unknown('mode 000 needs a non-root identity');
  const fixture = finishedFixture(new Fixture(cell, 'xdg-mode-000', { 'src/main.ts': 'export function optinAnchor() { return 1; }\n' }, options));
  fixture.codegraph(fixture.fresh, ['init', '--yes', '--local-only'], { label: 'standalone-init' });
  const query = ['query', 'optinAnchor', '--json'];
  const status = ['status', '--json'];
  // Positive control: with no XDG config, the variable naming the fixture's
  // repository must turn the read shared.
  const optedIn = fixture.codegraph(fixture.fresh, status, { label: 'opt-in-status', extra: { CODEGRAPH_SHARED_CONFIG: fixture.config } });
  if (!sharedMode(optedIn)) {
    throw new Unknown(`s1 CLI 1 not in this engine: with CODEGRAPH_SHARED_CONFIG naming ${REPO} and no XDG config, ` +
      `status --json exited ${optedIn.status} without mode shared`, fixture);
  }
  const unset = { XDG_CONFIG_HOME: fixture.sharedXdg };
  const unsetStatus = fixture.codegraph(fixture.fresh, status, { label: 'standalone-status', extra: unset });
  if (sharedMode(unsetStatus)) {
    throw failWith('CONFIG_ACCESS', { path: 'codegraph/shared.json', subject: 'xdg-fallback' },
      'with CODEGRAPH_SHARED_CONFIG unset, the read turned shared from the XDG shared.json', fixture);
  }
  const before = fixture.codegraph(fixture.fresh, query, { label: 'standalone-query', extra: unset });
  if (before.status !== 0 || names(before.stdout).join() !== 'optinAnchor') throw new Unknown('the standalone read did not answer', fixture);
  chmodSync(fixture.config, 0);
  let after;
  let unreadable;
  try {
    after = fixture.codegraph(fixture.fresh, query, { label: 'standalone-query-xdg-000', extra: unset });
    // The control: named by the variable, the mode-000 file must be unreadable to the CLI.
    unreadable = fixture.codegraph(fixture.fresh, status, { label: 'opt-in-status-000', extra: { CODEGRAPH_SHARED_CONFIG: fixture.config } });
  } finally { chmodSync(fixture.config, 0o644); }
  if (unreadable.status === 0) throw new Unknown('the CLI still read the mode-000 shared.json, so the XDG read cannot be judged', fixture);
  if (after.status !== before.status || after.stdout !== before.stdout || after.stderr !== before.stderr) {
    throw failWith('CONFIG_ACCESS', { path: 'codegraph/shared.json', subject: 'xdg-mode-000' },
      `standalone read with an unreadable XDG shared.json exited ${after.status}: ${after.stderr.trim()}`, fixture);
  }
  return { fixture: fixture.root, streams: fixture.streams };
}

// C: decision 65's named order cases. order-baseline.cjs and
// decision-65-pinned.json are Task 3's fixture driver and pinned answers,
// copied byte for byte (sha256 054175e6…84dcd6e and 393842a6…6c4b94).
// The subject must give one answer on the fresh, synced and shared arms, equal
// to the pinned fork answer. The baseline must match the pinned offer answer
// and fail the same arm check, or the check could not have failed.
const ORDER_READS = ['members2', 'members1', 'holdingTwo1', 'exact20', 'search20', 'fullPage', 'partialPage'];

export function orderReport(cli, driver, cell, label) {
  const pkg = resolve(cli, '..', '..');
  const work = mkdtempSync(join(cell, `order-${label}-`));
  // The driver's temporary files stay in a directory of its own in the cell,
  // never in a shared /tmp; the driver's work directory must start empty.
  const tmp = mkdtempSync(join(cell, `order-${label}-tmp-`));
  const run = spawnSync(join(pkg, 'node'), [driver, join(pkg, 'lib', 'dist'), work], { encoding: 'utf8', timeout: 600_000,
    env: { PATH: process.env.PATH, TMPDIR: tmp, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  writeFileSync(join(work, 'report.stdout'), run.stdout ?? '');
  writeFileSync(join(work, 'report.stderr'), run.stderr ?? '');
  if (run.status !== 0) throw new Unknown(`${label}: order driver exited ${run.status}; streams in ${work}`);
  return { work, tmp, report: JSON.parse(run.stdout) };
}

function orderDifferences({ arms, cli }) {
  const differences = [];
  const names = Object.keys(arms);
  for (const read of ORDER_READS) {
    const answers = names.filter((arm) => arms[arm][read] !== undefined).map((arm) => JSON.stringify(arms[arm][read]));
    if (new Set(answers).size > 1) differences.push({ code: 'STANDALONE_DIFF', read });
  }
  for (const [read, entry] of Object.entries(cli ?? {})) {
    if (entry.sameBytes === false || entry.sameBytesAsFresh === false || entry.printsUpdatedAt) {
      differences.push({ code: 'BYTE_MISMATCH', read: `cli ${read}` });
    }
  }
  return differences;
}

function orderCase(options) {
  const pinnedBytes = readFileSync(options.orderPinned);
  const pinned = JSON.parse(pinnedBytes);
  const pinnedSha256 = createHash('sha256').update(pinnedBytes).digest('hex');
  if (!options.baseline) throw new Unknown('C:order needs --baseline for its comparison and its failing control');
  const subject = orderReport(options.cli, options.orderDriver, options.scratch, 'subject');
  const baseline = orderReport(options.baseline, options.orderDriver, options.scratch, 'baseline');
  const evidence = { line: options.orderLine, pinned: options.orderPinned, pinnedSha256, driver: options.orderDriver,
    subject: subject.work, baseline: baseline.work, subjectArms: Object.keys(subject.report.arms),
    sharedArm: subject.report.sharedArm ?? 'run' };
  const differences = [];
  if (options.orderLine === 'offer') {
    // The offer must leave standalone answers as its upstream gives them.
    const control = ORDER_READS.filter((read) => JSON.stringify(pinned.fork['synced standalone'][read]) !==
      JSON.stringify(baseline.report.arms['synced standalone']?.[read]));
    if (control.length === 0) throw new Unknown(`the pinned fork answers equal the baseline, so the comparison cannot fail (${baseline.work})`);
    evidence.control = control.map((read) => ({ code: 'STANDALONE_DIFF', read: `pinned fork synced ${read}` }));
    for (const arm of ['fresh standalone', 'synced standalone']) {
      for (const read of ORDER_READS) {
        if (JSON.stringify(subject.report.arms[arm]?.[read]) !== JSON.stringify(baseline.report.arms[arm]?.[read])) {
          differences.push({ code: 'STANDALONE_DIFF', read: `${arm} ${read} against the upstream baseline` });
        }
      }
    }
  } else {
    for (const [arm, reads] of Object.entries(pinned.offer)) {
      if (JSON.stringify(baseline.report.arms[arm]) !== JSON.stringify(reads)) {
        throw new Unknown(`baseline ${arm} differs from the pinned offer answers; the fixture or the baseline moved (${baseline.work})`);
      }
    }
    evidence.control = orderDifferences(baseline.report);
    if (evidence.control.length === 0) throw new Unknown(`the baseline arms agree, so the arm check cannot fail here (${baseline.work})`);
    differences.push(...orderDifferences(subject.report));
    for (const [arm, reads] of Object.entries(pinned.fork)) {
      for (const read of ORDER_READS) {
        if (JSON.stringify(subject.report.arms[arm]?.[read]) !== JSON.stringify(reads[read])) {
          differences.push({ code: 'STANDALONE_DIFF', read: `${arm} ${read} against pinned fork` });
        }
      }
    }
  }
  if (differences.length) {
    const failure = new CheckFailure(differences[0].code, { subject: differences[0].read },
      `${differences.length} order difference(s): ${differences.map(({ read }) => read).join(', ')}`);
    failure.fixture = { root: subject.work, streams: [{ label: 'order', stdout: join(subject.work, 'report.stdout'),
      stderr: join(subject.work, 'report.stderr') }], evidence };
    throw failure;
  }
  if (options.orderLine !== 'offer' && !subject.report.arms['shared overlay']) {
    throw Object.assign(new Unknown(`the subject ran no shared arm: ${subject.report.sharedArm}`), { evidence });
  }
  return evidence;
}

// D and E run Task 4's harness itself. D runs it under the message scrambler,
// so a control that pins message text fails. The harness's own exit status,
// stdout and stderr are kept unchanged.
const scrambler = join(here, 'scramble-check-message.cjs');

function harnessRun(options, name, args, { scramble, accept }) {
  const harness = options.source ? join(options.source, 'scripts', 'test-shared-graph.mjs') : join(here, '..', 'test-shared-graph.mjs');
  if (!existsSync(harness)) throw new Unknown(`no harness at ${harness}`);
  const cell = mkdtempSync(join(options.scratch, `${name}-`));
  mkdirSync(join(cell, 'harness'));
  const log = join(cell, 'scramble.jsonl');
  const dist = resolve(options.cli, '..', '..', 'lib', 'dist');
  const run = spawnSync(process.execPath, [
    ...(scramble ? ['--require', scrambler] : []), harness,
    '--cli', options.cli, '--dist', dist, '--scratch', join(cell, 'harness'), ...args,
  ], { timeout: 3_600_000, maxBuffer: 1 << 30,
    env: { ...process.env, ...(scramble ? { CODEGRAPH_SCRAMBLE_CHECK_MESSAGE: JSON.stringify({ log }) } : {}) } });
  writeFileSync(join(cell, 'harness.stdout'), run.stdout ?? Buffer.alloc(0));
  writeFileSync(join(cell, 'harness.stderr'), run.stderr ?? Buffer.alloc(0));
  const stdout = (run.stdout ?? Buffer.alloc(0)).toString('utf8');
  const scrambled = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  const evidence = { harness, cell, status: run.status, signal: run.signal, stdout: join(cell, 'harness.stdout'),
    stderr: join(cell, 'harness.stderr'), ...(scramble ? { scrambleLog: log, scrambled: scrambled.length,
      codes: [...new Set(scrambled.map(({ code }) => code))] } : {}) };
  const fixture = { root: cell, streams: [{ label: 'harness', status: run.status, stdout: evidence.stdout, stderr: evidence.stderr }],
    evidence };
  if (run.status === 1) {
    // A named stop prints `Harness check failure: {code, check, detail}`. An
    // old harness has no such line; under the scrambler its stop is a legacy
    // assert matcher that read the scrambled message (the log names it).
    const named = [...stdout.matchAll(/^Harness check failure: (.*)$/gm)].map(([, json]) => {
      try { return JSON.parse(json); } catch { return undefined; }
    }).filter((entry) => CHECK_CODES.includes(entry?.code)).at(-1);
    const legacy = scrambled.filter(({ via }) => via === 'assert.throws' || via === 'assert.rejects');
    evidence.messagePinned = legacy.map(({ site, code, original }) => ({ site, code, original }));
    if (named) {
      evidence.named = named;
      const failure = new CheckFailure(named.code, { subject: named.check ?? name }, `harness ${name}: ${named.check} ${named.code}`);
      failure.fixture = fixture;
      throw failure;
    }
    const last = legacy.at(-1);
    if (scramble && CHECK_CODES.includes(last?.code)) {
      const failure = new CheckFailure(last.code, { subject: name },
        `harness ${name} exited 1 at a message-pinned matcher (${last.site}); ${legacy.length} scrambled assert matcher(s)`);
      failure.fixture = fixture;
      throw failure;
    }
    throw Object.assign(new Unknown(`harness ${name} exited 1 without a recognized check code`, fixture), { evidence });
  }
  if (run.status !== 0) throw Object.assign(new Unknown(`harness ${name} exited ${run.status ?? run.signal}`, fixture), { evidence });
  const missing = accept(stdout, scrambled, evidence);
  if (missing.length) throw Object.assign(new Unknown(`harness ${name} passed without: ${missing.join('; ')}`, fixture), { evidence });
  return evidence;
}

// What a D pass must show: each named check failed under the scrambler with
// its code, and the matcher's own negative controls ran.
const HARNESS_CODES = [
  ['acceptance.parse-trace', 'PARSED_FILES'], ['harness.ambiguous-definitions', 'MISSING_DEFINITION'],
  ['harness.point-plan', 'NOT_INDEXED'], ['harness.point-plan-database', 'WRONG_DATABASE'],
  ['rows.payload', 'ROW_MISMATCH'], ['rows.cli-bytes', 'BYTE_MISMATCH'],
];
function acceptHarnessCodes(stdout, scrambled) {
  const missing = HARNESS_CODES.filter(([check, code]) => !scrambled.some((entry) => entry.check === check && entry.code === code))
    .map(([check, code]) => `scrambled ${check}/${code}`);
  if (!stdout.includes('Harness failure matcher: rejected wrong code, wrong check and unrelated check')) {
    missing.push('the failure matcher negative controls');
  }
  return missing;
}

// What an E pass must show: one parity line, both fresh indexes populated, and
// a nodes and an edges mutant each caught as rows.physical-ids.
function acceptPhysicalIds(stdout, _scrambled, evidence) {
  const lines = stdout.split('\n').filter((line) => line.startsWith('Physical ID parity: '));
  if (lines.length !== 1) return [`one Physical ID parity line (saw ${lines.length})`];
  let parity;
  try { parity = JSON.parse(lines[0].slice('Physical ID parity: '.length)); } catch { return ['a JSON parity line']; }
  evidence.parity = parity;
  const missing = [];
  for (const arm of ['freshA', 'freshB']) {
    if (!(parity[arm]?.nodes > 0 && parity[arm]?.edges > 0)) missing.push(`${arm} nodes and edges`);
  }
  const counted = (rows) => ['files', 'nodes', 'edges', 'unresolved_refs']
    .every((table) => Number.isSafeInteger(rows?.[table]) && rows[table] > 0);
  for (const table of ['nodes', 'edges']) {
    const mutants = (parity.mutants ?? []).filter((mutant) => mutant.table === table);
    if (mutants.length !== 1 || mutants[0].code !== 'PHYSICAL_ID_MISMATCH' || mutants[0].check !== 'rows.physical-ids' ||
        !counted(mutants[0].logicalRows)) {
      missing.push(`exactly one ${table} mutant caught as rows.physical-ids with positive files, nodes, edges and unresolved_refs`);
    }
  }
  if ((parity.mutants ?? []).some((mutant) => !['nodes', 'edges'].includes(mutant.table))) missing.push('only nodes and edges mutants');
  return missing;
}

// Cases another task owns run through its module's exported runner, which
// returns {executed, unknown} and throws CheckFailure on a red.
async function delegated(file, runner, options, caseName) {
  const module = join(here, file);
  if (!existsSync(module)) throw new Unknown(`${module} is not in this tree yet, so ${caseName ?? 'its cases'} did not run`);
  const imported = await import(pathToFileURL(module).href);
  if (typeof imported[runner] !== 'function') throw new Unknown(`${module} exports no ${runner}`);
  const result = await imported[runner]({ cli: options.cli, baseline: options.baseline, source: options.source,
    scratch: options.scratch, caseName });
  if (!result?.executed?.length || result.unknown?.length) throw new Unknown(`${runner}: ${JSON.stringify(result)}`);
  return result;
}

async function runCase(cls, name, options) {
  const cell = options.scratch;
  switch (`${cls}:${name}`) {
    case 'A:cargo-target-empty': return cargoTargetEmpty(cell, options);
    case 'B:symlink-loop': return damagedSource(cell, options, name, (file) => { unlinkSync(file); symlinkSync('main.ts', file); },
      (file, original) => { unlinkSync(file); writeFileSync(file, original); });
    case 'B:mode-000':
      if (process.getuid?.() === 0) throw new Unknown('mode 000 needs a non-root identity');
      return damagedSource(cell, options, name, (file) => chmodSync(file, 0), (file) => chmodSync(file, 0o644));
    case 'B:inventory': return delegated('sync-controls.mjs', 'runOrdinalSweep', options, 'fault-sweep-census');
    case 'C:order': return orderCase(options);
    case 'D:harness-codes': return harnessRun(options, name, ['--quick'], { scramble: true, accept: acceptHarnessCodes });
    case 'E:physical-ids':
      return harnessRun(options, name, ['--part', 'physical-ids'], { scramble: false, accept: acceptPhysicalIds });
    case 'C:optin':
    case 'C:xdg-mode-000': return xdgMode000(cell, options);
    default: {
      // Every other A case belongs to Task 1's input controls.
      if (cls === 'A') return delegated('input-controls.mjs', 'runInputControls', options, name);
      // Every other B case, and B with no case, belongs to Task 2's controls.
      if (cls !== 'B') throw new Unknown(`no case ${cls}:${name} in this driver; see scripts/shared-graph/README.md`);
      return delegated('sync-controls.mjs', 'runSyncControls', options, name === 'sync-controls' ? undefined : name);
    }
  }
}

export const DEFAULT_CASES = {
  A: ['cargo-target-empty', 'cargo-member-added', 'cargo-alias-order', 'csharp-list-order', 'vbproj-ignored',
    'next-app-manifest', 'workspace-exports-order', 'supported-untracked', 'package-location', 'read-audit'],
  B: ['symlink-loop', 'mode-000', 'sync-controls'], C: ['order', 'optin'], D: ['harness-codes'], E: ['physical-ids'],
};

// A class run without --case must run every case runCase handles, or it could
// pass while a case that would fail never ran. The labels are read from
// runCase's own source, and labels that fall through to one body are one case.
// One exception, stated by the code it applies to: a case whose body runs the
// ordinal sweep (runOrdinalSweep) only takes the census for a later fault sweep
// and gives no verdict, so no default runs it.
const caseLabel = /^\s*case '([A-Z]):([^']+)':(.*)$/;
export function runCaseGroups(source = runCase.toString()) {
  const start = source.indexOf('switch (`${cls}:${name}`)');
  const end = start < 0 ? -1 : source.indexOf('default:', start);
  if (end < 0) throw new Error('runCase has no case switch to read');
  const groups = [];
  let labels = [];
  let body = '';
  const close = () => {
    if (labels.length) groups.push({ labels, census: /\brunOrdinalSweep\b/.test(body) });
    labels = [];
    body = '';
  };
  for (const line of source.slice(start, end).split('\n').slice(1)) {
    const label = caseLabel.exec(line);
    if (!label) {
      body += `${line}\n`;
      continue;
    }
    if (body.trim()) close();
    labels.push(`${label[1]}:${label[2]}`);
    body += `${label[3]}\n`;
  }
  close();
  return groups;
}

/** Each case group of runCase that its class's default list does not run. */
export function uncoveredDefaults(defaults = DEFAULT_CASES, groups = runCaseGroups()) {
  if (groups.length === 0) throw new Error('read no case label from runCase');
  return groups.filter(({ labels, census }) => !census && !labels.some((label) => defaults[label[0]]?.includes(label.slice(2))))
    .map(({ labels }) => labels.join(' = '));
}

async function main(argv) {
  const { values } = parseArgs({ args: argv, options: {
    class: { type: 'string' }, cli: { type: 'string' }, source: { type: 'string' }, baseline: { type: 'string' },
    scratch: { type: 'string' }, case: { type: 'string' },
    'order-driver': { type: 'string', default: join(here, 'order-baseline.cjs') },
    'order-pinned': { type: 'string', default: join(here, 'decision-65-pinned.json') },
    'order-line': { type: 'string', default: 'fork' },
  } });
  if (!values.class || !values.cli || !values.scratch || !(values.class in DEFAULT_CASES)) {
    console.error('usage: check-repair.mjs --class {A|B|C|D|E} --cli <CLI> --source <dir> --baseline <CLI> --scratch <dir> [--case <name>]');
    return 2;
  }
  const scratch = resolve(values.scratch);
  mkdirSync(scratch, { recursive: true });
  const options = { cli: resolve(values.cli), baseline: values.baseline && resolve(values.baseline),
    source: values.source && resolve(values.source), scratch, caseName: values.case,
    orderDriver: resolve(values['order-driver']), orderPinned: resolve(values['order-pinned']), orderLine: values['order-line'] };
  const cases = values.case ? [values.case] : DEFAULT_CASES[values.class];
  const uncovered = values.case ? [] : uncoveredDefaults().filter((group) => group[0] === values.class);
  if (uncovered.length) {
    console.log(JSON.stringify({ class: values.class, result: 'unknown', reason: `the ${values.class} default list does not run ${uncovered.join(', ')}` }));
    return 2;
  }
  if (cases.length === 0) {
    console.log(JSON.stringify({ class: values.class, result: 'unknown', reason: `class ${values.class} has no driver case yet; see README` }));
    return 2;
  }
  // A named failure is exit 1 even when another case is UNKNOWN; the JSON
  // reports every case. Any other error is that case's UNKNOWN, not a crash.
  let failed = false;
  let unknown = false;
  for (const name of cases) {
    try {
      const result = await runCase(values.class, name, options);
      console.log(JSON.stringify({ class: values.class, case: name, result: 'pass', ...result }, null, 2));
    } catch (error) {
      if (isCheckFailure(error)) {
        console.log(JSON.stringify({ class: values.class, case: name, result: 'fail', code: error.code, detail: error.detail,
          message: error.message, fixture: error.fixture?.root, streams: error.fixture?.streams,
          evidence: error.fixture?.evidence }, null, 2));
        failed = true;
      } else if (error instanceof Unknown) {
        console.log(JSON.stringify({ class: values.class, case: name, result: 'unknown', reason: error.message,
          fixture: error.fixture?.root, streams: error.fixture?.streams, evidence: error.evidence }, null, 2));
        unknown = true;
      } else {
        console.log(JSON.stringify({ class: values.class, case: name, result: 'unknown',
          reason: `instrument error: ${error?.stack ?? String(error)}` }, null, 2));
        unknown = true;
      }
    }
  }
  return failed ? 1 : unknown ? 2 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
