#!/usr/bin/env node
// Class-check driver for the t7b root fixes.
//
//   "$runtime" --disable-warning=ExperimentalWarning scripts/shared-graph/check-repair.mjs \
//     --class {A|B|C|D|E} --cli "$pkg/bin/codegraph" --source "$code" --baseline "$stock/bin/codegraph" \
//     --scratch "$cell" [--case <name>]
// Exit 0 pass, 1 a named-class failure (prints the case, fixture and streams),
// 2 UNKNOWN (the instrument could not see the population it needs).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { CHECK_CODES, CheckFailure, isCheckFailure } from './check-failure.mjs';
import { Fixture, PUBLIC_FIXTURE, sweepFile, Unknown } from './repair-fixture.mjs';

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
  const fixture = new Fixture(cell, name, { 'src/main.ts': original, 'control.ts': 'export function control() { return 1; }\n' },
    options).setUp();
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
    if (sync.status === 0) throw failWith('FALSE_REFUSAL', { path: 'src/main.ts', subject: name }, `${name}: sync succeeded on an unreadable input`, fixture);
  } finally {
    for (const checkout of [fixture.checkout, fixture.fresh]) restore(join(checkout, 'src/main.ts'), original);
  }
  const recovered = fixture.codegraph(fixture.checkout, ['sync'], { label: 'recovery-sync' });
  const after = fixture.codegraph(fixture.checkout, query, { label: 'recovery-query' });
  if (recovered.status !== 0 || after.stdout !== healthy.stdout) throw new Unknown('the restored source did not recover the read', fixture);
  return { fixture: fixture.root, streams: fixture.streams };
}

// B: the states that reach each window. `warmups` plain dirty syncs come
// first (the first publishes a sealed overlay; a later one can take the
// in-place WAL route), then the observed sync. `transition` forces the
// product's own UnprovedOverlayPatch fallback to the private-swap route.
const ROUTE_STATES = {
  'initial-verification': { warmups: 0 },
  'late-revalidation/wal': { warmups: 1 },
  'late-revalidation/private-swap': { warmups: 0 },
  'late-revalidation/private-swap/backup': { warmups: 1, transition: 'unproved-patch' },
  'publication/wal': { warmups: 1 },
  'publication/private-swap': { warmups: 0 },
};

// B: every ordinal of a window, one fresh fixture each, until the window has no
// more calls. A fault that leaves a shared read answering is STALE_READ.
function faultSweep(cell, options, window, route, stateKey = windowKey(window, route)) {
  const state = ROUTE_STATES[stateKey];
  const key = windowKey(window, route);
  const swept = [];
  const plan = (dir, at) => ({ mode: 'throw', window, ...(route ? { route } : {}), at, error: 'EIO', dir,
    ...(state.transition ? { transition: state.transition } : {}) });
  const label = stateKey.replaceAll('/', '-');
  const inventoryCell = mkdtempSync(join(cell, `inventory-${label}-`));
  const census = sweepFixture(cell, options, `census-${label}`, { mode: 'inventory', dir: inventoryCell,
    ...(state.transition ? { transition: state.transition } : {}) }, state);
  const population = windowPopulation(readRecords(inventoryCell))[key];
  if (population.unknown) throw new Unknown(`${stateKey}: ${population.unknown}`, census.fixture);
  for (let at = 1; at <= population.calls; at++) {
    const dir = mkdtempSync(join(cell, `fault-${label}-${at}-`));
    const result = sweepFixture(cell, options, `fault-${label}-${at}`, plan(dir, at), state);
    const injected = readRecords(dir).filter((record) => record.injected);
    swept.push({ at, injected: injected.map(({ op, path, argv, pid }) => ({ op, path, argv, pid })), sync: result.sync.status,
      read: result.read.status, readStdout: result.read.stdout.trim().slice(0, 200), fixture: result.fixture.root });
    if (injected.length === 0) continue;
    const answered = result.read.status === 0 && result.read.stdout.length > 0;
    const current = answered && names(result.read.stdout).includes('sweepAdded');
    if ((result.sync.status !== 0 && answered) || (result.sync.status === 0 && !current)) {
      throw failWith('STALE_READ', { subject: `${stateKey}#${at}`, path: injected[0].path ?? injected[0].op },
        `fault at ${stateKey} ordinal ${at} (${injected[0].op}): sync exited ${result.sync.status}, ` +
        `then query exited ${result.read.status} with ${result.read.stdout.trim().slice(0, 80)}`, result.fixture);
    }
  }
  if (!swept.some(({ injected }) => injected.length)) throw new Unknown(`no fault was injected in ${stateKey}`, census.fixture);
  return { population, swept: swept.length, injected: swept.filter(({ injected }) => injected.length).length, cases: swept };
}

function readRecords(dir) {
  return readdirSync(dir).filter((name) => /^faults\.\d+\.jsonl$/.test(name))
    .flatMap((name) => readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)));
}

// The sweep subject. The first sync adds one untracked file, which lets the
// writer seal a dependency schedule and publish a WAL overlay; each later sync
// edits that indexed file, which the in-place WAL route can patch. The plan
// applies to the last sync child only.
function sweepFixture(cell, options, name, plan, { warmups = 0 } = {}) {
  const fixture = new Fixture(cell, name, PUBLIC_FIXTURE, options).setUp();
  const added = join(fixture.checkout, 'src/added.ts');
  for (let step = 1; step <= warmups; step++) {
    writeFileSync(added, sweepFile([`sweepWarm${step}`]));
    const warm = fixture.codegraph(fixture.checkout, ['sync'], { label: `warm-sync-${step}` });
    if (warm.status !== 0) throw new Unknown(`warm-up sync ${step} exited ${warm.status}`, fixture);
  }
  writeFileSync(added, sweepFile([...(warmups ? [`sweepWarm${warmups}`] : []), 'sweepAdded']));
  const receipts = join(fixture.root, 'windows.jsonl');
  const sync = fixture.codegraph(fixture.checkout, ['sync'], { label: 'shared-sync', extra: {
    NODE_OPTIONS: `--require ${JSON.stringify(faults)}`,
    CODEGRAPH_HARNESS_FAULT: JSON.stringify({ receipts }), CODEGRAPH_FAULT_PLAN: JSON.stringify(plan),
  } });
  const read = fixture.codegraph(fixture.checkout, ['query', 'sweepAdded', '--json'], { label: 'shared-query' });
  return { fixture, sync, read, receipts };
}

// B: the census behind the sweeps. Each route state gets its own fixture and
// inventory; a window no state reached stays UNKNOWN.
function inventoryCensus(cell, options) {
  const states = {};
  const merged = [];
  for (const [stateKey, state] of Object.entries({ 'first-sync': { warmups: 0 }, 'second-sync': { warmups: 1 },
    'forced-fallback': { warmups: 1, transition: 'unproved-patch' } })) {
    const dir = mkdtempSync(join(cell, `inventory-${stateKey}-`));
    const result = sweepFixture(cell, options, `inventory-${stateKey}`, { mode: 'inventory', dir,
      ...(state.transition ? { transition: state.transition } : {}) }, state);
    const records = readRecords(dir);
    merged.push(...records);
    const receipts = existsSync(result.receipts) ? readFileSync(result.receipts, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    states[stateKey] = { fixture: result.fixture.root, inventory: dir, receipts: result.receipts, sync: result.sync.status,
      read: result.read.status, windows: receipts.map(({ window, route, edge, publish }) => [window, route, edge, publish].filter(Boolean).join(':')),
      transitions: records.filter(({ kind }) => kind === 'transition').length,
      population: Object.fromEntries(Object.entries(windowPopulation(records)).map(([key, value]) =>
        [key, value.unknown ? value.unknown : `${value.calls} main-thread calls, ${value.workerCalls} worker calls`])) };
  }
  const population = windowPopulation(merged);
  const unknown = Object.entries(population).filter(([, value]) => value.unknown).map(([key, value]) => `${key}: ${value.unknown}`);
  if (unknown.length) throw new Unknown(`windows not reached: ${unknown.join('; ')}; states ${JSON.stringify(states)}`);
  return { states, population: Object.fromEntries(Object.entries(population).map(([key, { calls, workerCalls, publish }]) =>
    [key, { calls, workerCalls, publish }])) };
}

// A: an empty untracked directory beside the Cargo members changes no fresh
// answer, so shared sync and reads must not refuse (FALSE_REFUSAL).
function cargoTargetEmpty(cell, options) {
  const fixture = new Fixture(cell, 'cargo-target', {
    'Cargo.toml': '[workspace]\nmembers = ["*"]\nresolver = "2"\n',
    'app/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nglob-tools = "0.1.0"\n',
    'app/src/lib.rs': 'pub fn use_workspace() -> i32 { glob_tools::workspace_value() }\n',
    'provider/Cargo.toml': '[package]\nname = "glob-tools"\nversion = "0.1.0"\nedition = "2021"\n',
    'provider/src/lib.rs': 'pub fn workspace_value() -> i32 { 1 }\n',
  }, options).setUp();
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

// C: with CODEGRAPH_SHARED_CONFIG unset, a standalone read must not touch the
// XDG shared config, so a mode-000 file there changes nothing (CONFIG_ACCESS).
function xdgMode000(cell, options) {
  if (process.getuid?.() === 0) throw new Unknown('mode 000 needs a non-root identity');
  const fixture = new Fixture(cell, 'xdg-mode-000', { 'src/main.ts': 'export function optinAnchor() { return 1; }\n' }, options);
  fixture.codegraph(fixture.fresh, ['init', '--yes', '--local-only'], { label: 'standalone-init' });
  const query = ['query', 'optinAnchor', '--json'];
  const env = { XDG_CONFIG_HOME: fixture.sharedXdg, CODEGRAPH_SHARED_CONFIG: '' };
  const before = fixture.codegraph(fixture.fresh, query, { label: 'standalone-query', extra: env });
  chmodSync(fixture.config, 0);
  let after;
  try {
    after = fixture.codegraph(fixture.fresh, query, { label: 'standalone-query-xdg-000', extra: env });
  } finally { chmodSync(fixture.config, 0o644); }
  if (before.status !== 0 || names(before.stdout).join() !== 'optinAnchor') throw new Unknown('the standalone read did not answer', fixture);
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

function orderReport(cli, driver, cell, label) {
  const pkg = resolve(cli, '..', '..');
  const work = mkdtempSync(join(cell, `order-${label}-`));
  const run = spawnSync(join(pkg, 'node'), [driver, join(pkg, 'lib', 'dist'), work], { encoding: 'utf8', timeout: 600_000,
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR ?? '/tmp', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  writeFileSync(join(work, 'report.stdout'), run.stdout ?? '');
  writeFileSync(join(work, 'report.stderr'), run.stderr ?? '');
  if (run.status !== 0) throw new Unknown(`${label}: order driver exited ${run.status}; streams in ${work}`);
  return { work, report: JSON.parse(run.stdout) };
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
    case 'B:inventory': return inventoryCensus(cell, options);
    case 'B:fault-sweep-initial': return faultSweep(cell, options, 'initial-verification');
    case 'B:fault-sweep-late-wal': return faultSweep(cell, options, 'late-revalidation', 'wal');
    case 'B:fault-sweep-late-private-swap': return faultSweep(cell, options, 'late-revalidation', 'private-swap');
    case 'B:fault-sweep-late-backup':
      return faultSweep(cell, options, 'late-revalidation', 'private-swap', 'late-revalidation/private-swap/backup');
    case 'B:fault-sweep-late': return {
      wal: faultSweep(cell, options, 'late-revalidation', 'wal'),
      privateSwap: faultSweep(cell, options, 'late-revalidation', 'private-swap'),
      backup: faultSweep(cell, options, 'late-revalidation', 'private-swap', 'late-revalidation/private-swap/backup'),
    };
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

const DEFAULT_CASES = {
  A: ['cargo-target-empty', 'cargo-member-added', 'cargo-alias-order', 'csharp-list-order', 'vbproj-ignored',
    'next-app-manifest', 'workspace-exports-order', 'supported-untracked', 'package-location', 'read-audit'],
  B: ['sync-controls'], C: ['order', 'optin'], D: ['harness-codes'], E: ['physical-ids'],
};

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
  if (cases.length === 0) {
    console.log(JSON.stringify({ class: values.class, result: 'unknown', reason: `class ${values.class} has no driver case yet; see README` }));
    return 2;
  }
  let status = 0;
  for (const name of cases) {
    try {
      const result = await runCase(values.class, name, options);
      console.log(JSON.stringify({ class: values.class, case: name, result: 'pass', ...result }, null, 2));
    } catch (error) {
      if (isCheckFailure(error)) {
        console.log(JSON.stringify({ class: values.class, case: name, result: 'fail', code: error.code, detail: error.detail,
          message: error.message, fixture: error.fixture?.root, streams: error.fixture?.streams,
          evidence: error.fixture?.evidence }, null, 2));
        status = Math.max(status, 1);
      } else if (error instanceof Unknown) {
        console.log(JSON.stringify({ class: values.class, case: name, result: 'unknown', reason: error.message,
          fixture: error.fixture?.root, streams: error.fixture?.streams, evidence: error.evidence }, null, 2));
        status = 2;
      } else throw error;
    }
  }
  return status;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
