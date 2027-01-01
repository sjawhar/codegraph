import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import * as acceptanceChecks from './acceptance.mjs';
import { CheckFailure, expectCheckFailure } from './check-failure.mjs';
import { run } from './command.mjs';
import { fullScenario, writeRevisionPaths } from './fixtures.mjs';
import * as performanceChecks from './performance.mjs';
import { compareForkPatchedQueryJson, removeNodeUpdatedAt } from './project-query-json.mjs';
import { Fixture } from './repair-fixture.mjs';
import { orderReport } from './check-repair.mjs';
import * as rowChecks from './rows.mjs';
import * as harnessChecks from '../test-shared-graph.mjs';

const { checkOrigins } = rowChecks;

test('its origin oracle detects an absent base parent without correlated scans', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE baseNodes(id TEXT PRIMARY KEY, file_path TEXT);
      CREATE TABLE overlayNodes(id TEXT PRIMARY KEY, file_path TEXT);
      CREATE TABLE main.files(path TEXT PRIMARY KEY);
      CREATE TABLE main.edges(source TEXT,target TEXT);
      CREATE TABLE main.unresolved_refs(from_node_id TEXT,file_path TEXT);
      CREATE TEMP VIEW files AS SELECT * FROM main.files;
      CREATE TEMP VIEW edges AS SELECT * FROM main.edges;
      CREATE TEMP VIEW unresolved_refs AS SELECT * FROM main.unresolved_refs;
      CREATE TEMP VIEW nodes AS SELECT * FROM baseNodes UNION ALL SELECT * FROM overlayNodes;
      INSERT INTO main.files VALUES ('base.ts'), ('overlay.ts');
      INSERT INTO baseNodes VALUES ('a','base.ts');
      INSERT INTO overlayNodes VALUES ('b','overlay.ts');
      INSERT INTO main.edges VALUES ('b','a');
      INSERT INTO main.unresolved_refs VALUES ('b','overlay.ts');
    `);
    const plans = [];
    checkOrigins({ prepare(sql) {
      plans.push(...db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail));
      return db.prepare(sql);
    } }, 'temp', 'origin control');
    db.exec("UPDATE main.edges SET target = 'absent'");
    assert.throws(() => checkOrigins(db, 'temp', 'origin control'), /edges.target has an invisible nodes origin/);
    assert(plans.length > 0);
    assert.deepEqual(plans.filter(line => line.includes('CORRELATED')), []);
  } finally { db.close(); }
});

// b2 (infra-6812/r9-part-b2-keyed-route) stops writing the reference_group* tables; its base keeps
// raw_reference_file_counts (src/shared/replay-facts.ts captureBaseFacts), the population read here.
test('sealed base reference capacity is the raw reference population, with no reference-group read', () => {
  const db = new DatabaseSync(':memory:');
  try {
    assert.throws(() => performanceChecks.observeBaseReferenceCapacity(db), /UNKNOWN: sealed raw reference population is not available/);
    db.exec('CREATE TABLE raw_reference_file_counts (path TEXT PRIMARY KEY, population INTEGER NOT NULL, prerequisites INTEGER NOT NULL)');
    assert.throws(() => performanceChecks.observeBaseReferenceCapacity(db), /UNKNOWN: sealed raw reference population is empty or invalid/);
    db.exec("INSERT INTO raw_reference_file_counts VALUES ('a.ts', 3, 0), ('b.ts', 7, 2)");
    assert.deepEqual(performanceChecks.observeBaseReferenceCapacity(db), { raw: 10 });
    // A base built before b2 still holds the table, here larger than the raw population: it is not read.
    db.exec('CREATE TABLE reference_group (population INTEGER); INSERT INTO reference_group VALUES (11)');
    assert.deepEqual(performanceChecks.observeBaseReferenceCapacity(db), { raw: 10 });
  } finally { db.close(); }
});
const commandModule = new URL('./command.mjs', import.meta.url).href;

test('diagnostic base progress reaches the job log and ordinary reads retain stderr', () => {
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { run } from ${JSON.stringify(commandModule)};
    const args = ['-e', 'process.stderr.write("live progress\\\\n"); process.stdout.write("finished")'];
    const captured = run(process.execPath, args, {});
    const live = run(process.execPath, args, {}, { liveStderr: true });
    console.log(JSON.stringify([captured.stderr.toString(), live.stderr.toString(), live.stdout.toString()]));
  `], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, 'live progress\n');
  assert.deepEqual(JSON.parse(run.stdout), ['live progress\n', '', 'finished']);
});
const harness = fileURLToPath(new URL('../test-shared-graph.mjs', import.meta.url));

test('full acceptance refuses to report success without a private scenario', () => {
  const run = spawnSync(process.execPath, [harness, '--fixture', 'full', '--cli', '/not-opened'], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /UNKNOWN: full acceptance requires --scenario/);
});

test('performance mode refuses to substitute the candidate binary for stock', () => {
  const run = spawnSync(process.execPath, [harness, '--performance', '--cli', '/not-opened'], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /UNKNOWN: performance requires --stock-cli/);
});

test('a witnessed timing has to observe nonzero reuse on the measured sync', () => {
  const phase = { phase: 'reference-replay', reused: 8, invalidated: 1, resolved: 3 };
  assert.throws(() => performanceChecks.assertObservedReuse([], 'one-file'), /UNKNOWN: one-file reference replay counters/);
  assert.throws(() => performanceChecks.assertObservedReuse([{ ...phase, reused: 0 }], 'one-file'),
    /one-file: no reference outcomes were reused/);
  assert.deepEqual(performanceChecks.assertObservedReuse([phase], 'one-file'), { reused: 8, invalidated: 1, resolved: 3 });
});

// The 'reference-replay' record of b2's exact replay: the finishReferences call in src/shared/replay.ts
// at b2 70d00f18 without its lines 337-341 (groupReferencesAdmitted and the groupRejected* counters,
// which b2 deletes). Keys as in a real trace record (2026-12-29); counts with no group admission, so
// reused + resolved is the first-pass population, as invalidated outcomes are resolved again.
const b2ReferenceReplay = Object.freeze({
  phase: 'reference-replay', wallMs: 130.42, cpuMicros: 152408, peakStagingBytes: 0, peakWalBytes: 0,
  reused: 524, invalidated: 4, resolved: 4, lineInputsDigested: 524, inserted: 1, deleted: 0, omitted: 527, retainedFailed: 0,
  referenceBatchPopulation: 528, rawReferencePopulation: 528,
  goFuncFieldReused: 0, goFuncFieldChecks: 0, goFuncFieldEdgeSeeks: 0, goFuncFieldNodeSeeks: 0, goFuncFieldProposals: 0,
});

test('reuse on a b2 replay record is the reused count alone, against the first-pass population', () => {
  assert.deepEqual(performanceChecks.assertObservedReuse([b2ReferenceReplay], 'one-file'), {
    reused: 524, invalidated: 4, resolved: 4, rawReferencePopulation: 528, referenceBatchPopulation: 528,
    reuseFraction: 524 / 528,
  });
  const { reused: _reused, ...noReused } = b2ReferenceReplay;
  const { referenceBatchPopulation: _population, ...noPopulation } = b2ReferenceReplay;
  for (const [name, phases, expected] of [
    ['no work record', [], /UNKNOWN: one-file reference replay counters missing or ambiguous/],
    ['two work records', [b2ReferenceReplay, b2ReferenceReplay], /UNKNOWN: one-file reference replay counters missing or ambiguous/],
    ['reused absent', [noReused], /UNKNOWN: one-file reference replay counters are malformed/],
    ['reused 0', [{ ...b2ReferenceReplay, reused: 0, resolved: 528 }], /one-file: no reference outcomes were reused/],
    ['unbalanced population', [{ ...b2ReferenceReplay, referenceBatchPopulation: 527 }],
      /UNKNOWN: one-file reference replay population does not balance/],
    ['first-pass population absent', [noPopulation], /UNKNOWN: one-file reference population counters are empty or malformed/],
    // A record from before b2, where group admissions cover part of the population, no longer balances.
    ['group admissions', [{ ...b2ReferenceReplay, reused: 131, groupReferencesAdmitted: 393 }],
      /UNKNOWN: one-file reference replay population does not balance/],
  ]) {
    assert.throws(() => performanceChecks.assertObservedReuse(phases, 'one-file'), expected, `row '${name}'`);
  }
});

// b2's ReplayWork (src/shared/replay-facts.ts at 70d00f18) without the fields its deletion plan removes
// (grouped, groupsAdmitted, groupReferencesAdmitted, groupRejections, rawEdgeGroupsAdmitted, affectedReferences).
test('the routing probe summarizes a b2 replay with no reference-group counters', () => {
  const { summarizeReplayRoute } = createRequire(import.meta.url)('./replay-routing-probe.cjs');
  const replayWork = {
    measured: true, rawReferencePopulation: 528, rawReferencesVisited: 4, tempReferencesWritten: 1, mainReferencesWritten: 1,
    edgeInsertAttempts: 2, baseEdgesActivated: 0, mainEdgesWritten: 2, sealReferencesVisited: 0, sealEdgesVisited: 0,
    goFuncField: { result: 'not-attempted', checks: 0, edgeSeeks: 0, nodeSeeks: 0, proposals: 0 },
  };
  const referenceReuse = { reused: 524, invalidated: 4, resolved: 4, lineInputsDigested: 524 };
  const summary = summarizeReplayRoute({ discovery: { paths: ['src/a.ts'] } }, { replayWork, referenceReuse });
  assert.equal(summary.route, 'exact-replay');
  assert.deepEqual(summary.keys, [{ file: 'src/a.ts', route: 'exact-replay', reasons: { patch: 'no-previous-overlay' } }]);
  assert.deepEqual(summary.referenceReuse, referenceReuse);
  assert.equal(summary.rawReferencePopulation, 528);
  assert.equal(Object.hasOwn(summary, 'groups'), false, `the probe reports a reference-group term: ${JSON.stringify(summary)}`);
});

test('generation filtering is restricted to c-r9 acceptance and accepts only named generations', () => {
  for (const [args, expected] of [
    [['--sync-generation', 'newest'], /--sync-generation requires --performance without --measure-first/],
    [['--performance', '--stock-cli', '/not-opened', '--measure-first', '--sync-generation', 'old-pinned'],
      /--sync-generation requires --performance without --measure-first/],
    [['--performance', '--stock-cli', '/not-opened', '--sync-generation', 'unknown'],
      /--sync-generation must be newest or old-pinned/],
  ]) {
    const run = spawnSync(process.execPath, [harness, '--cli', '/not-opened', ...args], { encoding: 'utf8' });
    assert.ifError(run.error);
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, expected);
  }
});

test('stock storage sampling does not spin after the WAL shrinks', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'stock-wal-test-'));
  const state = join(scratch, '.codegraph');
  const wal = join(state, 'codegraph.db-wal');
  const trace = join(scratch, 'profile.jsonl');
  const profile = fileURLToPath(new URL('./stock-profile.cjs', import.meta.url));
  try {
    mkdirSync(state);
    writeFileSync(join(state, 'codegraph.db'), '');
    writeFileSync(wal, Buffer.alloc(4096));
    const run = spawnSync(process.execPath, ['--require', profile, '-e', `
      require('node:fs').truncateSync(process.argv[1], 0);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
    `, wal], { cwd: scratch, env: { ...process.env, CODEGRAPH_DIR: '.codegraph', CODEGRAPH_TRACE_SHARED_PHASES: trace }, encoding: 'utf8' });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    const total = readFileSync(trace, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
      .find(row => row.phase === 'stock-total');
    assert.equal(total?.peakWalBytes, 4096, 'the sampler must see the WAL before truncation');
    assert(total.storageSamples > 1, 'the sampler must run again after truncation');
    assert(total.storageSamples <= Math.ceil(total.wallMs / 5) + 2, `sampled ${total.storageSamples} times in ${total.wallMs} ms`);
  } finally {
    rmSync(scratch, { recursive: true });
  }
});

test('rejects a PR whose transplanted files already match the pinned base', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'codegraph-pr-preflight-'));
  const git = (...args) => execFileSync('git', ['-C', scratch,
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8' }).trimEnd();
  try {
    git('init', '-q');
    const commit = (path, contents) => {
      writeFileSync(join(scratch, path), contents);
      git('add', '--', path);
      git('commit', '-qm', path);
      return git('rev-parse', 'HEAD');
    };
    const from = commit('seed.ts', 'export const seed = 0;\n');
    const pullRequests = [];
    let parent = from;
    for (let number = 1; number <= 5; number++) {
      const merge = commit(`file${number}.ts`, `export const value = ${number};\n`);
      pullRequests.push({ number, parent, merge });
      parent = merge;
    }
    const scenario = { pullRequests, highFanIn: 'seed.ts',
      samples: ['changed', 'caller', 'third-file', 'unchanged'].map(role => ({ role, symbol: 'seed', file: 'seed.ts' })) };
    assert.equal(fullScenario(scenario, git, from), scenario);
    assert.throws(() => fullScenario(scenario, git, pullRequests[0].merge),
      /UNKNOWN: pull request 1 has no file content changes at the pinned base/);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

test('sealed full sync requires the exact release archive identity before opening it', () => {
  const args = [harness, '--fixture', 'full', '--performance', '--cli', '/not-opened',
    '--stock-cli', '/not-opened-stock', '--repo', '/not-opened-repo',
    '--from', '1'.repeat(40), '--to', '2'.repeat(40), '--sealed-store', '/not-opened-store'];
  const missing = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.ifError(missing.error);
  assert.equal(missing.status, 2, missing.stderr);
  assert.match(missing.stderr, /UNKNOWN: full sealed store requires --sealed-release-sha/);
});

test('refuses an old sealed generation without a verified newest generation to compare', () => {
  const run = spawnSync(process.execPath, [harness, '--fixture', 'full', '--performance',
    '--sync-generation', 'old-pinned', '--cli', '/not-opened', '--stock-cli', '/not-opened-stock',
    '--repo', '/not-opened-repo', '--from', '1'.repeat(40), '--to', '2'.repeat(40),
    '--sealed-old-store', '/not-opened-old', '--sealed-release-sha', '3'.repeat(64)], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /UNKNOWN: old sealed generation requires a verified newest generation/);
});

// Per-check parts (ruling 166; ruling 184 item 5). Each part runs one check
// alone, and its stage ledger reports every control that did not run.

const scratchDir = (t, prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

function harnessRefusal(args) {
  const run = spawnSync(process.execPath, [harness, '--cli', '/not-opened', ...args], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 2, run.stderr);
  return run.stderr;
}

test('a failed stage reports each later control as UNKNOWN and names the failure', async t => {
  const { stageLedger } = await import('./stages.mjs');
  const lines = [];
  const file = join(scratchDir(t, 'stage-ledger-'), 'c-r2-stages.json');
  const ledger = stageLedger('c-r2', ['receipts', 'graph-rows', 'cli-bytes', 'public-controls'], { log: line => lines.push(line), file });
  ledger.enter('receipts');
  ledger.enter('graph-rows');
  const failure = new CheckFailure('ROW_MISMATCH', { table: 'unresolved_refs' }, 'row order', { check: 'rows.unresolved-order' });
  const stages = ledger.fail(failure);
  assert.deepEqual(stages.map(({ name, status }) => [name, status]),
    [['receipts', 'PASS'], ['graph-rows', 'FAIL'], ['cli-bytes', 'UNKNOWN'], ['public-controls', 'UNKNOWN']]);
  assert.equal(stages[1].code, 'ROW_MISMATCH');
  assert.equal(stages[1].check, 'rows.unresolved-order');
  assert.match(stages[2].reason, /not run: graph-rows did not pass/);
  assert(lines.some(line => /^c-r2 stage public-controls: UNKNOWN \(not run: graph-rows did not pass\)$/.test(line)), lines.join('\n'));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).stages, stages);
});

test('a stage ledger never reports a pass for a declared stage that did not run', async () => {
  const { stageLedger } = await import('./stages.mjs');
  const lines = [];
  const skipped = stageLedger('c-r1', ['unchanged', 'fixture-thirty', 'older-engine-overlay'], { log: line => lines.push(line) });
  skipped.enter('unchanged');
  skipped.enter('older-engine-overlay');
  assert.throws(() => skipped.complete(), /UNKNOWN: c-r1 stages did not run: fixture-thirty/);
  assert(lines.includes('c-r1 stage fixture-thirty: UNKNOWN (not run)'), lines.join('\n'));
  const typo = stageLedger('c-r1', ['unchanged'], { log() {} });
  assert.throws(() => typo.enter('unchanged-typo'), /undeclared stage unchanged-typo/);
  const clean = stageLedger('c-r1', ['unchanged', 'older-engine-overlay'], { log() {} });
  clean.enter('unchanged');
  clean.enter('older-engine-overlay');
  assert.deepEqual(clean.complete().map(({ status }) => status), ['PASS', 'PASS']);
});

test('a stage ledger separates UNKNOWN and harness errors from check failures', async () => {
  const { stageLedger } = await import('./stages.mjs');
  const setup = stageLedger('seal', ['base-build', 'seal-stage-record'], { log() {} }).fail(new Error('ENOENT: no cli'));
  assert.deepEqual(setup.map(({ status, reason }) => [status, reason]),
    [['UNKNOWN', 'not run: setup did not pass'], ['UNKNOWN', 'not run: setup did not pass']]);
  const ledger = stageLedger('seal', ['base-build', 'seal-stage-record'], { log() {} });
  ledger.enter('base-build');
  ledger.enter('seal-stage-record');
  const stages = ledger.fail(new Error('UNKNOWN: no read-statistics-seal record'));
  assert.deepEqual(stages.map(({ status }) => status), ['PASS', 'UNKNOWN']);
  const errored = stageLedger('seal', ['base-build', 'seal-stage-record'], { log() {} });
  errored.enter('base-build');
  assert.deepEqual(errored.fail(new Error('codegraph exited 1')).map(({ status }) => status), ['ERROR', 'UNKNOWN']);
});

test('the declared stages follow the repository and the scenario, not a fixed list', async () => {
  const { declaredStages } = await import('./stages.mjs');
  assert(declaredStages('c-r2', { full: true, historical: true }).includes('historical-control'));
  assert(!declaredStages('c-r2', { full: true, historical: false }).includes('historical-control'));
  const pullRequests = [{ number: 41 }, { number: 7 }];
  const full = declaredStages('allocation', { full: true, pullRequests });
  assert.deepEqual(full.filter(name => name.startsWith('fixture-pr-')), ['fixture-pr-41', 'fixture-pr-7']);
  assert.deepEqual(declaredStages('allocation', { full: false }).filter(name => name.startsWith('fixture-')), []);
  assert.equal(declaredStages('graph', { full: true }), null);
});

test('per-check parts are accepted and keep the full acceptance prerequisites', () => {
  assert.match(harnessRefusal(['--fixture', 'full', '--part', 'c-r2']), /UNKNOWN: full acceptance requires --scenario/);
  assert.match(harnessRefusal(['--fixture', 'full', '--part', 'c-r2', '--scenario', '/not-opened']),
    /UNKNOWN: full acceptance requires --stock-cli/);
  for (const part of ['allocation', 'read-timing']) {
    assert.match(harnessRefusal(['--fixture', 'full', '--part', part]), /UNKNOWN: full acceptance requires --scenario/);
    // These parts run no stock diagnostic: the next prerequisite is the pinned pair.
    assert.match(harnessRefusal(['--fixture', 'full', '--part', part, '--scenario', '/not-opened']),
      /UNKNOWN: full acceptance requires --repo/);
  }
  for (const part of ['c-r2', 'allocation', 'read-timing', 'seal']) {
    assert.match(harnessRefusal(['--fixture', 'full', '--part', part, '--performance', '--stock-cli', '/x']),
      new RegExp(`--part ${part} runs one check alone`));
  }
});

test('the seal part needs only the base commit and refuses stores it would not build', () => {
  for (const part of ['seal', 'seal-input']) {
    const opened = harnessRefusal(['--fixture', 'full', '--part', part, '--repo', '/not-opened-repo', '--from', '1'.repeat(40)]);
    assert.doesNotMatch(opened, /UNKNOWN: full acceptance requires|--part must be/);
    assert.match(opened, /ENOENT.*not-opened/);
  }
  const base = ['--fixture', 'full', '--repo', '/not-opened-repo', '--from', '1'.repeat(40)];
  assert.match(harnessRefusal([...base, '--part', 'seal', '--sealed-store', '/x']), /--part seal builds its own base/);
  assert.match(harnessRefusal([...base, '--part', 'seal', '--sealed-release-sha', '3'.repeat(64)]),
    /--sealed-release-sha with --part seal requires --seal-output/);
  assert.match(harnessRefusal([...base, '--part', 'init', '--seal-output', '/x']), /--seal-output requires --part seal/);
});

function edgePair(t) {
  const open = () => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec(`CREATE TABLE nodes (id TEXT PRIMARY KEY, name TEXT, file_path TEXT, signature TEXT, decorators TEXT, type_parameters TEXT);
      CREATE TABLE edges (id INTEGER PRIMARY KEY, source TEXT, target TEXT, kind TEXT, metadata TEXT, line INTEGER, col INTEGER);
      CREATE TABLE unresolved_refs (id INTEGER PRIMARY KEY, file_path TEXT, reference_name TEXT, candidates TEXT);
      INSERT INTO nodes (id, name, file_path) VALUES ('a', 'a', 'unchanged.ts'), ('b', 'b', 'changed.ts'), ('c', 'c', 'changed.ts');
      INSERT INTO edges VALUES (1, 'a', 'b', 'calls', NULL, 1, 1), (2, 'b', 'c', 'calls', NULL, 2, 1), (3, 'c', 'a', 'calls', NULL, 3, 1);
      INSERT INTO unresolved_refs VALUES (1, 'changed.ts', 'missing', '["x"]');`);
    return db;
  };
  return [open(), open()];
}

const blindComparison = () => ({ nodes: 3, edges: 3, unresolved_refs: 1 });

test('c-r2 drops one edge of a changed file and the row comparison rejects it', t => {
  const [expected, second] = edgePair(t);
  const differences = new Map([['changed.ts', 'M'], ['added.ts', 'A']]);
  const witness = rowChecks.checkChangedFileEdgeControl(expected, second, differences);
  // The edge comes from a modified file and is not the edge checkRowControls deletes.
  assert.deepEqual({ ...witness }, { id: 2, path: 'changed.ts' });
  assert.deepEqual(rowChecks.compareRows(expected, second, 'main', 'restored', { only: ['edges'] }), { edges: 3 });
  assert.throws(() => rowChecks.checkChangedFileEdgeControl(expected, second, differences, { compare: blindComparison }),
    /Expected CheckFailure ROW_MISMATCH from rows\.payload; nothing was thrown/);
  assert.throws(() => rowChecks.checkChangedFileEdgeControl(expected, second, new Map([['added.ts', 'A']])),
    /UNKNOWN: no distinct outgoing edge from a modified file/);
});

test('the row negative controls fire on a real comparison and refuse a blind one', t => {
  const [expected, second] = edgePair(t);
  rowChecks.checkRowControls(expected, second);
  assert.deepEqual(rowChecks.compareRows(expected, second, 'main', 'restored', { only: ['nodes', 'edges', 'unresolved_refs'] }),
    { nodes: 3, edges: 3, unresolved_refs: 1 });
  assert.throws(() => rowChecks.checkRowControls(expected, second, { compare: blindComparison }),
    /Expected CheckFailure ROW_MISMATCH from rows\.payload; nothing was thrown/);
});

const engine = { schema: 9, search: 1, resolutionInputs: 6, overlay: 3, baseFormat: 2, ambiguousNameCeiling: 50,
  parseTimeoutMs: 30000, valueReferences: true };
const overlayFor = value => `overlay-${createHash('sha256').update(JSON.stringify(value)).digest('hex')}.db`;

test('c-r1 names an overlay of the previous overlay format from the base engine', () => {
  const current = overlayFor(engine);
  assert.equal(acceptanceChecks.olderEngineOverlayName(engine, current), overlayFor({ ...engine, overlay: 2 }));
  assert.throws(() => acceptanceChecks.olderEngineOverlayName({ ...engine, search: 2 }, current),
    /UNKNOWN: c-r1 cannot derive the overlay name from the base engine/);
  assert.throws(() => acceptanceChecks.olderEngineOverlayName({ ...engine, overlay: 1 }, overlayFor({ ...engine, overlay: 1 })),
    /UNKNOWN: c-r1 base engine has no older overlay format/);
});

function overlayContext(t, deletesOlder) {
  const checkout = scratchDir(t, 'older-overlay-');
  const current = overlayFor(engine);
  const inits = [];
  const ctx = {
    checkout,
    arm: label => ({ cwd: checkout, env: { CODEGRAPH_DIR: `.codegraph-${label}` } }),
    init(target, label) {
      const dir = join(checkout, target.env.CODEGRAPH_DIR);
      inits.push([label, existsSync(dir) ? readdirSync(dir).sort() : []]);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, current), 'current overlay');
      if (deletesOlder) {
        for (const name of readdirSync(dir)) if (/^overlay-/.test(name) && name !== current) rmSync(join(dir, name));
      }
      return { paths: [] };
    },
    readShared: target => ({ differences: 0, generation: 'g', indexPath: join(checkout, target.env.CODEGRAPH_DIR) }),
  };
  return { ctx, base: { manifest: { engine, generation: 'g' } }, inits, current };
}

test('c-r1 requires the first successful init to delete an older engine overlay', t => {
  const { ctx, base, inits, current } = overlayContext(t, true);
  const older = overlayFor({ ...engine, overlay: 2 });
  assert.deepEqual(acceptanceChecks.checkOlderEngineOverlay(ctx, base), { current, older });
  // The planted overlay was present when the measured init started.
  assert.deepEqual(inits.find(([label]) => label === 'older-engine'), ['older-engine', [older]]);
  assert.deepEqual(readdirSync(join(ctx.checkout, '.codegraph-older-engine')), [current]);
  assert.deepEqual(readdirSync(join(ctx.checkout, '.codegraph-older-engine-donor')), [current]);
});

test('c-r1 rejects a CLI that keeps the older engine overlay', t => {
  const { ctx, base } = overlayContext(t, false);
  expectCheckFailure(() => acceptanceChecks.checkOlderEngineOverlay(ctx, base), 'ALLOCATION_BUDGET',
    { check: 'acceptance.older-engine-overlay' });
  const dir = scratchDir(t, 'older-overlay-check-');
  writeFileSync(join(dir, 'overlay-kept.db'), '');
  expectCheckFailure(() => acceptanceChecks.assertOlderOverlayRemoved(dir, ['overlay-kept.db']), 'ALLOCATION_BUDGET',
    { check: 'acceptance.older-engine-overlay' });
  rmSync(join(dir, 'overlay-kept.db'));
  acceptanceChecks.assertOlderOverlayRemoved(dir, ['overlay-kept.db']);
});

test('c-r1 rejects an unchanged index directory made 9 MiB larger and refuses a blind size reading', t => {
  const dir = scratchDir(t, 'planted-allocation-');
  writeFileSync(join(dir, 'overlay.db'), Buffer.alloc(4096, 1));
  const du = path => Number(/^(\d+)\s/.exec(spawnSync('du', ['-s', '-B1', '--', path], { encoding: 'utf8' }).stdout)[1]);
  const before = du(dir);
  // The unplanted directory is inside the 0-difference budget.
  acceptanceChecks.allocationBudget(before, 1 << 30, 0);
  const planted = acceptanceChecks.checkPlantedAllocation(dir, 1 << 30, du);
  assert(planted >= before + 9 * 1024 * 1024, `planted directory measured ${planted} bytes`);
  assert.deepEqual(readdirSync(dir), ['overlay.db'], 'the planted bytes must be removed');
  assert.throws(() => acceptanceChecks.checkPlantedAllocation(dir, 1 << 30, () => before),
    /UNKNOWN: c-r1 planted 9 MiB was not measured/);
  assert.deepEqual(readdirSync(dir), ['overlay.db']);
});

const progress = entry => `[base-build-progress] ${JSON.stringify(entry)}\n`;
const sealStart = progress({ stage: 'read-statistics-seal', event: 'start' });
const sealDone = progress({ stage: 'read-statistics-seal', event: 'done', wallMs: 16899.5, databasePageBytesAdded: 31195136 });
const sealStderr = progress({ stage: 'producer-seal', event: 'start' }) + progress({ stage: 'producer-seal', event: 'done', wallMs: 4 })
  + sealStart + 'unrelated diagnostic\n' + sealDone + '[base-build-memory] {"samples":3,"peakSampledHeapBytes":1}\n';

test('the seal time comes from one matched read-statistics-seal stage record', async () => {
  const { readStatisticsSeal } = await import('./seal.mjs');
  assert.deepEqual(readStatisticsSeal(sealStderr), { wallMs: 16899.5, databasePageBytesAdded: 31195136 });
  for (const [label, stderr] of [
    ['missing', sealStderr.replace(sealStart, '').replace(sealDone, '')],
    ['no done record', sealStderr.replace(sealDone, '')],
    ['no start record', sealStderr.replace(sealStart, '')],
    ['two done records', sealStderr + sealDone],
    ['done before start', sealStderr.replace(sealStart, '').replace(sealDone, sealDone + sealStart)],
    ['malformed record', sealStderr.replace(sealDone, '[base-build-progress] {"stage":"read-statistics-seal",\n')],
    ['no wall time', sealStderr.replace(sealDone, progress({ stage: 'read-statistics-seal', event: 'done' }))],
    ['no page bytes', sealStderr.replace(sealDone, progress({ stage: 'read-statistics-seal', event: 'done', wallMs: 3 }))],
  ]) {
    assert.throws(() => readStatisticsSeal(stderr), /^Error: UNKNOWN: .*read-statistics-seal/, label);
  }
});

function sealedDatabase(t, tables) {
  const path = join(scratchDir(t, 'seal-db-'), 'codegraph.db');
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE nodes (id TEXT PRIMARY KEY); INSERT INTO nodes VALUES ('a'), ('b');");
  if (tables.includes('shared_file_edge_totals')) {
    db.exec(`CREATE TABLE shared_file_edge_totals (file_path TEXT PRIMARY KEY, edge_count INTEGER) WITHOUT ROWID;
      INSERT INTO shared_file_edge_totals VALUES ('a.ts', 2);`);
  }
  if (tables.includes('shared_node_fts_tokens')) {
    db.exec(`CREATE TABLE shared_node_fts_tokens (node_id TEXT PRIMARY KEY, tokens INTEGER) WITHOUT ROWID;
      INSERT INTO shared_node_fts_tokens VALUES ('a', 1), ('b', 4);`);
  }
  db.close();
  return path;
}

test('the seal part reports the stage time, its controls and both summary tables', async t => {
  const { checkSealStage } = await import('./seal.mjs');
  const scratch = scratchDir(t, 'seal-part-');
  const database = sealedDatabase(t, ['shared_file_edge_totals', 'shared_node_fts_tokens']);
  const result = checkSealStage({ stderr: sealStderr, database, scratch, log() {} });
  assert.equal(result.wallMs, 16899.5);
  assert.deepEqual(result.tables, { shared_file_edge_totals: 1, shared_node_fts_tokens: 2 });
  assert.equal(result.controls.length, 3);
  assert.equal(JSON.parse(readFileSync(join(scratch, 'seal-stage.json'), 'utf8')).wallMs, 16899.5);
  assert.throws(() => checkSealStage({ stderr: sealStderr, database: sealedDatabase(t, ['shared_file_edge_totals']),
    scratch: scratchDir(t, 'seal-part-'), log() {} }), /UNKNOWN: the sealed base has no shared_node_fts_tokens/);
  // A parser that accepts any stream cannot measure: its own controls must refuse it.
  assert.throws(() => checkSealStage({ stderr: sealStderr, database, scratch: scratchDir(t, 'seal-part-'), log() {},
    parse: () => ({ wallMs: 1, databasePageBytesAdded: 0 }) }), /UNKNOWN: seal control .* was accepted/);
});

test('c-r6 divides median shared by median fresh per case and takes the nearest-rank p95 per action', async () => {
  const { scoreReadTiming } = await import('./read-timing.mjs');
  const pairs = (fresh, shared) => fresh.map((value, i) => [value, shared[i]]);
  const scored = scoreReadTiming([
    { args: ['query', 'a'], pairs: pairs([1, 2, 3, 4, 100], [2, 2, 2, 2, 2]) },
    { args: ['query', 'b'], pairs: pairs([1, 1, 1, 1, 1], [1, 1, 1.2, 9, 9]) },
    { args: ['query', 'a', '--json'], pairs: pairs([2, 2, 2, 2, 2], [3, 3, 3, 3, 3]) },
    { args: ['node', '--file', 'a.ts'], pairs: pairs([1, 1, 1, 1, 1], [1, 1, 1, 1, 1]) },
  ]);
  assert.deepEqual(scored.map(({ action, p95 }) => [action, p95]), [['query', 1.2], ['query --json', 1.5], ['node --file', 1]]);
  assert.deepEqual(scored[0].cases.map(({ ratio }) => ratio), [2 / 3, 1.2]);
  assert.throws(() => scoreReadTiming([{ args: ['query', 'a'], pairs: pairs([1, 1, 1, 1], [1, 1, 1, 1]) }]),
    /UNKNOWN: c-r6 needs five positive pairs per case/);
});

// The c-r6 tests time reads with this clock, not the wall clock, so a slow shared
// read fails READ_BUDGET on any machine load. Each read still runs the fake CLI,
// and its bytes are compared for real; its seconds are the arm's planted
// FAKE_READ_SECONDS plus the delay the delay control asked for. An arm whose delay
// sleep is planted blind (FAKE_DELAY_BLIND) gets no delay, as a timer that does not
// see the delay would report.
function modelClock(program, args, target, options) {
  const result = run(program, args, target, options);
  const delayed = program === 'sh' && args[2] === 'codegraph-timing-control';
  const delay = delayed && target.env.FAKE_DELAY_BLIND !== '1' ? Number(args[3]) : 0;
  assert(Number.isFinite(delay) && delay >= 0, `model clock: unreadable delay ${args[3]}`);
  return { ...result, seconds: Number(target.env.FAKE_READ_SECONDS) + delay };
}

function fakeReads(t, { sharedSeconds = '0.04', sharedMark = '', sharedSleep } = {}) {
  const dir = scratchDir(t, 'fake-reads-');
  const cli = join(dir, 'codegraph');
  writeFileSync(cli, '#!/bin/sh\n/bin/sleep "$FAKE_READ_SECONDS"\nprintf \'read %s\\n\' "$*"\n'
    + '[ -z "$FAKE_READ_MARK" ] || printf \'%s\\n\' "$FAKE_READ_MARK"\n', { mode: 0o700 });
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  if (sharedSleep) writeFileSync(join(bin, 'sleep'), sharedSleep, { mode: 0o700 });
  const env = { PATH: process.env.PATH, FAKE_READ_SECONDS: '0.04', FAKE_READ_MARK: '', FAKE_DELAY_BLIND: '' };
  const arms = [{ cwd: dir, env }, { cwd: dir, env: { ...env, PATH: `${bin}:${env.PATH}`,
    FAKE_READ_SECONDS: sharedSeconds, FAKE_READ_MARK: sharedMark, FAKE_DELAY_BLIND: sharedSleep ? '1' : '' } }];
  const observation = { scratch: dir, fixture: { repo: 'fixture' }, normalizeStatus: result => result.stdout };
  return { cli, arms, observation, dir };
}

test('c-r6 read timing passes equal reads and its twice-fresh delay control fails the ratio', t => {
  const { cli, arms, observation, dir } = fakeReads(t);
  harnessChecks.timeReads(cli, arms, [['query', 'fixtureAnchor']], observation, { run: modelClock });
  const report = JSON.parse(readFileSync(join(dir, 'r6-timing.result.json'), 'utf8'));
  assert.equal(report.event, 'complete');
  const [{ action, p95, controls }] = report.actions;
  assert.equal(action, 'query');
  assert(p95 <= 1.5, `equal reads scored ${p95}`);
  assert(controls.doubleDelayP95 > 1.5, `the twice-fresh delay scored ${controls.doubleDelayP95}`);
  const trials = readFileSync(join(dir, 'r6-timing.trials.jsonl'), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(trials.filter(({ kind }) => kind === 'pair').length, 5);
  assert.equal(trials.filter(({ kind, factor }) => kind === 'delay' && factor === 2).length, 5);
});

test('c-r6 read timing fails a slow shared read, a changed shared output and a delay it cannot see', t => {
  const slow = fakeReads(t, { sharedSeconds: '0.2' });
  expectCheckFailure(() => harnessChecks.timeReads(slow.cli, slow.arms, [['query', 'fixtureAnchor']], slow.observation, { run: modelClock }),
    'READ_BUDGET', { check: 'harness.read-budget' });
  const changed = fakeReads(t, { sharedMark: 'extra' });
  expectCheckFailure(() => harnessChecks.timeReads(changed.cli, changed.arms, [['query', 'fixtureAnchor']], changed.observation, { run: modelClock }),
    'BYTE_MISMATCH', { check: 'rows.cli-bytes' });
  // The delay control's sleep returns at once: the control must refuse to pass.
  const blind = fakeReads(t, { sharedSleep: '#!/bin/sh\nexit 0\n' });
  assert.throws(() => harnessChecks.timeReads(blind.cli, blind.arms, [['query', 'fixtureAnchor']], blind.observation, { run: modelClock }),
    /UNKNOWN: query timer did not see|Expected CheckFailure READ_BUDGET/);
});

// c-r3 (check text c-r3): the sealed init measures writes with the subreaper,
// /proc/self/io and a strace mapping trace, and runs each negative control.

test('--part init needs the strace mapping tracer and no longer takes a cgroup directory', () => {
  const base = ['--fixture', 'full', '--repo', '/not-opened-repo', '--from', '1'.repeat(40), '--part', 'init',
    '--sealed-store', '/not-opened-store'];
  assert.match(harnessRefusal(base), /UNKNOWN: c-r3 requires --strace PATH for the mapping trace/);
  assert.match(harnessRefusal([...base, '--cgroup-parent', '/sys/fs/cgroup']), /Unknown option '--cgroup-parent'/);
  assert.match(harnessRefusal(['--fixture', 'full', '--part', 'c-r2', '--strace', '/x']),
    /--strace measures c-r3 writes in --part init or all/);
  // A measured init other than an unchanged one gets the time left of --init-deadline.
  for (const deadline of [[], ['--init-deadline', '0'], ['--init-deadline', '1.5']]) {
    assert.match(harnessRefusal([...base, '--strace', '/not-opened-strace', ...deadline]),
      /UNKNOWN: c-r3 requires --init-deadline SECONDS with --strace/, deadline.join(' '));
  }
  assert.match(harnessRefusal([...base, '--init-deadline', '3600']), /--init-deadline bounds the c-r3 measured inits: it needs --strace/);
  const opened = harnessRefusal([...base, '--strace', '/not-opened-strace', '--init-deadline', '3600']);
  assert.doesNotMatch(opened, /requires --strace|requires --init-deadline/);
  assert.match(opened, /ENOENT.*not-opened/);
});

const MiB = 1024 * 1024;

// A stand-in for the c-r1/c-r3 allocation flow. Each init writes a real
// codegraph.db into its state directory; `writes` sets each measured init's
// write bound, and `sizes` (path to bytes) overrides an allocation reading.
function allocationContext(t, { fixture = 'sparse', meter = true, writes = {} } = {}) {
  const checkout = scratchDir(t, 'c-r1-allocation-');
  const scratch = scratchDir(t, 'c-r1-allocation-scratch-');
  const database = join(scratch, 'base.db');
  writeFileSync(database, Buffer.alloc(MiB, 1));
  const du = path => Number(/^(\d+)\s/.exec(spawnSync('du', ['-s', '-B1', '--', path], { encoding: 'utf8' }).stdout)[1]);
  const sizes = {};
  const events = [];
  const databaseBytes = { unchanged: 64 * 1024, 'allocation-control': 256 * 1024 };
  const bound = { unchanged: BigInt(MiB), 'allocation-control': 4n * BigInt(MiB), ...writes };
  const ctx = {
    checkout, scratch, fixture, meter: meter ? {} : null, scenario: { highFanIn: 'src/hub.ts', pullRequests: [] },
    changedInitDeadline: () => 7200,
    arm: (label, store) => ({ cwd: checkout, env: { CODEGRAPH_DIR: `.codegraph-${label}` }, store }),
    init(target, label, io) {
      events.push(`init ${label}${io ? ` measured within ${io} s` : ''}`);
      const state = join(checkout, target.env.CODEGRAPH_DIR);
      mkdirSync(state);
      writeFileSync(join(state, 'codegraph.db'), Buffer.alloc(databaseBytes[label], 1));
      const paths = label === 'allocation-control' ? [join(checkout, 'src', 'a.ts')] : [];
      return { paths, seconds: 1, ...(io ? { writes: bound[label] } : {}) };
    },
    readShared: target => ({ differences: 0, generation: 'g', indexPath: join(checkout, target.env.CODEGRAPH_DIR) }),
    allocated: path => sizes[path] ?? du(path),
    setRevision: () => events.push('restore'),
    stage: name => events.push(`stage ${name}`),
  };
  const base = { manifest: { generation: 'g', files: [] }, database, store: join(scratch, 'store') };
  const zero = ctx.arm('unchanged', base.store);
  const control = join(checkout, '.codegraph-allocation-control');
  return { run: () => acceptanceChecks.checkAllocationAndParsing(ctx, base, zero), events, sizes, database, control };
}

test('c-r3 checks the fresh control\'s write bound against its database on every fixture, before the write limit', t => {
  const blind = /UNKNOWN: c-r3 the fresh control's write bound of \d+ bytes is below its \d+-byte database/;
  const wrong = [];
  for (const [label, options] of [
    ['sparse, blind meter', { writes: { unchanged: 0n, 'allocation-control': 0n } }],
    ['sparse, fresh control below its database', { writes: { 'allocation-control': 4096n } }],
    ['full, fresh control below its database', { fixture: 'full', writes: { 'allocation-control': 1n } }],
    ['full, blind fresh control and an unchanged arm over the limit',
      { fixture: 'full', writes: { unchanged: 65n * BigInt(MiB), 'allocation-control': 0n } }],
  ]) {
    try {
      allocationContext(t, options).run();
      wrong.push(`${label}: accepted`);
    } catch (error) {
      if (!blind.test(error.message)) wrong.push(`${label}: ${error.code ?? error.constructor.name}: ${error.message.split('\n')[0]}`);
    }
  }
  assert.deepEqual(wrong, []);
  // A fresh control that wrote at least its database lets the limit decide.
  const { run, events } = allocationContext(t);
  run();
  assert.deepEqual(events, ['init unchanged measured within 600 s', 'init allocation-control measured within 7200 s']);
  expectCheckFailure(allocationContext(t, { writes: { unchanged: 65n * BigInt(MiB) } }).run, 'WRITE_BUDGET',
    { check: 'acceptance.write-budget' });
  // Without a meter there is no write bound to check.
  allocationContext(t, { meter: false }).run();
});

test('c-r1 allocation self-control measures the fresh control against the 100-difference limit', t => {
  const full = controlBytes => {
    const context = allocationContext(t, { fixture: 'full' });
    context.sizes[context.database] = 400 * MiB;
    context.sizes[context.control] = controlBytes;
    return context;
  };
  // A control directory read as 10 MiB against a 400 MiB base is over the
  // 8 MiB limit but inside the 20 MiB limit at 100 differences: a partial
  // reading of a fresh full index.
  assert.throws(full(10 * MiB).run,
    /Expected CheckFailure ALLOCATION_BUDGET from acceptance\.allocation-budget; nothing was thrown/);
  // A control directory above both limits lets the check go on to the edited fixtures.
  const { run, events } = full(30 * MiB);
  assert.throws(run, /UNKNOWN: fewer than 100 editable indexed source paths/);
  assert(events.includes('stage high-fan-in-census'), JSON.stringify(events));
});

function sealedInitContext(t, { bounds = {}, seconds = {}, parseControlStatus = 0, blindIncomplete = false, meter = true } = {}) {
  const checkout = scratchDir(t, 'c-r3-flow-');
  const files = Array.from({ length: 100 }, (_, i) => `src/f${String(i).padStart(3, '0')}.ts`);
  mkdirSync(join(checkout, 'src'));
  for (const file of files) writeFileSync(join(checkout, file), 'export const x = 1;\n');
  const events = [];
  const deadlines = {};
  const bound = { 'sealed-write-control': 70n * BigInt(MiB), 'sealed-unchanged': BigInt(MiB), 'sealed-thirty': 2n * BigInt(MiB), ...bounds };
  const fakeMeter = {
    qualify: () => events.push('qualify'),
    extraWrite: target => ({ target: { ...target, forced: true }, check: () => {
      events.push('extra-write witnessed');
      return { payloadBytes: 65 * MiB };
    } }),
    incompleteTraceControls: measured => {
      events.push(`incomplete-trace controls on ${measured.label}`);
      if (blindIncomplete) throw new Error('UNKNOWN: c-r3 incomplete-trace control did not fire');
      return {};
    },
  };
  const ctx = {
    checkout, scratch: scratchDir(t, 'c-r3-flow-scratch-'), dist: '/not-opened-dist', meter: meter ? fakeMeter : null,
    arm: label => ({ cwd: checkout, env: { CODEGRAPH_DIR: `.codegraph-${label}` }, label }),
    changedInitDeadline: () => 7200,
    init(target, label, io) {
      events.push(`init ${label}${target.forced ? ' forced' : ''}`);
      deadlines[label] = io;
      const paths = label === 'sealed-thirty'
        ? files.filter(file => existsSync(join(checkout, file)) && readFileSync(join(checkout, file), 'utf8').includes('fixture'))
          .map(file => join(checkout, file))
        : [];
      return { label, paths, writes: bound[label], wchar: Number(bound[label]), seconds: seconds[label] ?? 1 };
    },
    readShared: target => ({ generation: 'g', differences: target.label === 'sealed-thirty' ? 30 : 0 }),
    run(program, args, options) {
      events.push(`parse control in ${options.cwd === checkout ? 'checkout' : options.cwd}`);
      return { status: parseControlStatus, stdout: Buffer.alloc(0), stderr: Buffer.from('control stderr') };
    },
    setRevision: () => events.push('restore'),
    stage: name => events.push(`stage ${name}`),
  };
  const base = { store: '/not-opened-store', manifest: { files: files.map(path => ({ path })), generation: 'g', commit: 'c'.repeat(40) } };
  return { ctx, events, base, deadlines };
}

test('c-r3 qualifies the meter, runs each control and measures both sealed arms', async t => {
  const { declaredStages, stageLedger } = await import('./stages.mjs');
  const { ctx, events, base, deadlines } = sealedInitContext(t);
  const ledger = stageLedger('init', declaredStages('init'), { log() {} });
  ctx.stage = name => {
    events.push(`stage ${name}`);
    ledger.enter(name);
  };
  acceptanceChecks.checkInitWithSealedBase(ctx, base);
  // Every declared stage ran: none is left UNKNOWN.
  assert(ledger.complete().every(({ status }) => status === 'PASS'));
  assert.deepEqual(events, [
    'stage instrument-qualification', 'qualify',
    'stage write-limit-control', 'init sealed-write-control forced', 'extra-write witnessed',
    'stage unchanged', 'init sealed-unchanged',
    'stage parse-control', 'parse control in checkout',
    'stage thirty', 'init sealed-thirty',
    'stage incomplete-trace-control', 'incomplete-trace controls on sealed-thirty',
    'restore',
  ]);
  assert.equal(JSON.parse(readFileSync(join(ctx.scratch, 'sealed-thirty.differences.json'), 'utf8')).length, 30);
  // Each measured init has a meter deadline: a short one for the unchanged
  // inits (their 60 s bound is checked on their seconds), and the time left of
  // --init-deadline for the 30-difference init.
  assert.deepEqual(deadlines, {
    'sealed-write-control': acceptanceChecks.UNCHANGED_INIT_DEADLINE, 'sealed-unchanged': acceptanceChecks.UNCHANGED_INIT_DEADLINE,
    'sealed-thirty': 7200,
  });
  assert.equal(acceptanceChecks.UNCHANGED_INIT_DEADLINE, 600);
});

test('c-r3 refuses a blind control and fails an unchanged init over the bound or the time limit', t => {
  const run = options => {
    const { ctx, base } = sealedInitContext(t, options);
    return () => acceptanceChecks.checkInitWithSealedBase(ctx, base);
  };
  assert.throws(run({ meter: false }), /UNKNOWN: c-r3 requires --strace/);
  // The forced 65 MiB write must take the bound over 64 MiB, or the limit check is blind.
  assert.throws(run({ bounds: { 'sealed-write-control': 64n * BigInt(MiB) } }), /UNKNOWN: c-r3 write-limit control/);
  expectCheckFailure(run({ bounds: { 'sealed-unchanged': 65n * BigInt(MiB) } }), 'WRITE_BUDGET', { check: 'acceptance.write-budget' });
  assert.throws(run({ seconds: { 'sealed-unchanged': 61 } }), /c-r3: unchanged init exceeded 60 seconds/);
  assert.throws(run({ parseControlStatus: 1 }), /UNKNOWN: c-r3 unchanged-file parse control/);
  assert.throws(run({ blindIncomplete: true }), /UNKNOWN: c-r3 incomplete-trace control did not fire/);
  assert.throws(run({ bounds: { 'sealed-thirty': 0n } }), /UNKNOWN: c-r3 the 30-difference arm measured no writes/);
});

// writeRevisionPaths (fixtures.mjs) materializes a revision's files in the checkout.

function revisionRepo(t, prefix) {
  const checkout = scratchDir(t, prefix);
  const gitBytes = (...args) => execFileSync('git', ['-C', checkout, '-c', 'core.hooksPath=/dev/null', ...args]);
  const git = (...args) => gitBytes(...args).toString().replace(/\n$/, '');
  const commit = label => {
    git('add', '-A');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', label);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '--initial-branch=main');
  return { checkout, git, commit, blob: oid => gitBytes('cat-file', 'blob', oid) };
}

test('writing revision paths ends its symlink walk for a checkout named with a trailing slash or ..', t => {
  const { checkout, commit } = revisionRepo(t, 'revision-walk-');
  mkdirSync(join(checkout, 'src'));
  writeFileSync(join(checkout, 'src', 'a.ts'), 'export const a = 0;\n');
  const base = commit('base');
  writeFileSync(join(checkout, 'src', 'a.ts'), 'export const a = 1;\n');
  const revision = commit('revision');
  const fixtures = new URL('./fixtures.mjs', import.meta.url).href;
  // The walk is synchronous, so a walk that never ends is seen as the child's timeout.
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { execFileSync } from 'node:child_process';
    import { readFileSync } from 'node:fs';
    import { writeRevisionPaths } from ${JSON.stringify(fixtures)};
    const [checkout, base, revision, name] = process.argv.slice(1);
    const git = (...args) => execFileSync('git', ['-C', checkout, '-c', 'core.hooksPath=/dev/null', ...args]).toString().replace(/\\n$/, '');
    const blob = oid => execFileSync('git', ['-C', checkout, 'cat-file', 'blob', oid]);
    const contents = [];
    for (const spelling of [checkout + '/', checkout + '/../' + name]) {
      git('checkout', '-q', '--detach', base);
      writeRevisionPaths(revision, ['src/a.ts'], spelling, git, blob);
      contents.push(readFileSync(checkout + '/src/a.ts', 'utf8'));
      git('reset', '-q', '--hard');
    }
    console.log(JSON.stringify(contents));
  `, checkout, base, revision, checkout.split('/').at(-1)], { encoding: 'utf8', timeout: 60_000 });
  assert.ifError(child.error?.code === 'ETIMEDOUT' ? new Error('writeRevisionPaths did not return in 60 s') : child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), ['export const a = 1;\n', 'export const a = 1;\n']);
});

test('writing revision paths replaces a directory that the revision holds as a file, and only an empty one', t => {
  const { checkout, git, commit, blob } = revisionRepo(t, 'revision-dir-');
  mkdirSync(join(checkout, 'a', 'nested'), { recursive: true });
  writeFileSync(join(checkout, 'a', 'b.ts'), 'export const b = 0;\n');
  writeFileSync(join(checkout, 'a', 'nested', 'c.ts'), 'export const c = 0;\n');
  const base = commit('a is a directory');
  git('rm', '-q', '-r', 'a');
  writeFileSync(join(checkout, 'a'), 'export const a = 1;\n');
  const revision = commit('a is a file');
  git('checkout', '-q', '--detach', base);
  const names = ['a', 'a/b.ts', 'a/nested/c.ts'];
  writeRevisionPaths(revision, names, checkout, git, blob);
  assert.equal(readFileSync(join(checkout, 'a'), 'utf8'), 'export const a = 1;\n');
  assert.deepEqual(git('diff', '--cached', '--no-renames', '--name-status').split('\n'),
    ['A\ta', 'D\ta/b.ts', 'D\ta/nested/c.ts']);
  // A file the revision does not list is not this revision's to delete.
  git('reset', '-q', '--hard');
  git('checkout', '-q', '--detach', base);
  writeFileSync(join(checkout, 'a', 'nested', 'untracked.txt'), 'kept\n');
  assert.throws(() => writeRevisionPaths(revision, names, checkout, git, blob),
    /refusing to replace a directory that still holds a\/nested\/untracked\.txt with a file/);
  assert.equal(readFileSync(join(checkout, 'a', 'nested', 'untracked.txt'), 'utf8'), 'kept\n');
});

// project-query-json.mjs removes node.updatedAt from `query --json` output.

test('removing node.updatedAt decodes each byte of the output a bounded number of times', t => {
  const results = Array.from({ length: 400 }, (_, i) => ({ node: { id: `n${i}`, updatedAt: 1767225600000 + i, startLine: i },
    score: i / 7 }));
  const stdout = Buffer.from(JSON.stringify(results, null, 2));
  let decoded = 0;
  const { toString } = Buffer.prototype;
  t.mock.method(Buffer.prototype, 'toString', function counted(...args) {
    decoded += this.length;
    return toString.apply(this, args);
  });
  const projected = removeNodeUpdatedAt(stdout);
  t.mock.restoreAll();
  // The scanner reads its strings and numbers once and the meaning check parses
  // each buffer once; a scanner that decodes the rest of the output for every
  // number decodes a multiple of the output that grows with the output.
  assert(decoded <= 8 * stdout.length, `decoded ${decoded} bytes for a ${stdout.length}-byte output`);
  assert.deepEqual(JSON.parse(projected), results.map(({ node: { updatedAt, ...node }, score }) => ({ node, score })));
});

test('removing node.updatedAt as the first member of a node gives the bytes printed without it', () => {
  for (const indent of [0, 2]) {
    const print = node => Buffer.from(JSON.stringify([{ node, score: 1 }], null, indent));
    const pristine = print({ updatedAt: 1767225600000, id: 'n1', name: 'first' });
    const fork = print({ id: 'n1', name: 'first' });
    assert.equal(removeNodeUpdatedAt(pristine).toString(), fork.toString(), `indent ${indent}`);
    compareForkPatchedQueryJson(fork, pristine);
  }
});

test('each class-check fixture gives its CLI children a temporary directory of its own', t => {
  const cell = scratchDir(t, 'fixture-tmpdir-');
  const saved = process.env.TMPDIR;
  t.after(() => { if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved; });
  const childTmpdir = fixture => fixture.codegraph(fixture.checkout,
    ['-e', 'process.stdout.write(require("node:os").tmpdir())'], { cli: process.execPath }).stdout;
  // Without TMPDIR, and with a TMPDIR that every fixture of the run would share.
  for (const [name, tmpdir] of [['unset', undefined], ['shared', cell]]) {
    if (tmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tmpdir;
    const fixture = new Fixture(cell, name, { 'src/a.ts': 'export const a = 1;\n' }, { cli: '/not-opened' });
    const dir = childTmpdir(fixture);
    assert(dir.startsWith(`${fixture.root}/`), `${name}: the CLI child's temporary directory is ${dir}`);
    assert(existsSync(dir), `${name}: ${dir} does not exist`);
  }
});

test('the decision 65 order driver gets a temporary directory of its own in the cell', t => {
  const cell = scratchDir(t, 'order-tmpdir-');
  const pkg = join(cell, 'package');
  mkdirSync(join(pkg, 'bin'), { recursive: true });
  writeFileSync(join(pkg, 'bin', 'codegraph'), '');
  symlinkSync(process.execPath, join(pkg, 'node'));
  const driver = join(cell, 'driver.cjs');
  writeFileSync(driver, 'process.stdout.write(JSON.stringify({ tmpdir: require("node:os").tmpdir() }));\n');
  const saved = process.env.TMPDIR;
  t.after(() => { if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved; });
  for (const [name, tmpdir] of [['unset', undefined], ['shared', cell]]) {
    if (tmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tmpdir;
    const { tmp, report } = orderReport(join(pkg, 'bin', 'codegraph'), driver, cell, name);
    assert.equal(report.tmpdir, tmp, `${name}: the order driver's temporary directory is ${report.tmpdir}`);
    assert(tmp.startsWith(`${cell}/`) && existsSync(tmp), `${name}: ${tmp} is not a directory in the cell`);
  }
});

// prepare-scenario.mjs chooses the c-r1 and c-r2 samples from the A base and a fresh index of B.

const prepareScenario = fileURLToPath(new URL('./prepare-scenario.mjs', import.meta.url));

function scenarioInputs(t) {
  const dir = scratchDir(t, 'prepare-scenario-');
  const clone = join(dir, 'clone');
  mkdirSync(clone);
  const git = (...args) => execFileSync('git', ['-C', clone, '-c', 'core.hooksPath=/dev/null', ...args]).toString().replace(/\n$/, '');
  const commit = label => {
    git('add', '-A');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', label);
    return git('rev-parse', 'HEAD');
  };
  const put = (path, text) => writeFileSync(join(clone, path), text);
  git('init', '-q', '--initial-branch=main');
  put('hub.ts', 'export function unchangedFunction() { return 0; }\n');
  put('caller.ts', 'export function callerFunction() { return 0; }\n');
  for (let i = 0; i < 10; i++) put(`imp${i}.ts`, `import { unchangedFunction } from './hub';\nexport const v${i} = unchangedFunction();\n`);
  const from = commit('A');
  const pullRequests = [];
  for (let number = 1; number <= 5; number++) {
    put(`pr${number}.ts`, number === 1 ? 'export function changedFunction() { return 1; }\n' : `export const pr${number} = 1;\n`);
    if (number === 5) put('caller.ts', 'import { changedFunction } from "./pr1";\nexport function callerFunction() { return changedFunction(); }\n');
    pullRequests.push({ number, mergedAt: `2026-01-0${number}T00:00:00Z`, mergeCommit: { oid: commit(`pull request ${number}`) } });
  }
  const to = git('rev-parse', 'HEAD');
  const blobs = revision => new Map(git('ls-tree', '-r', '-z', '--full-tree', revision).split('\0').filter(Boolean)
    .map(entry => [entry.slice(entry.indexOf('\t') + 1), entry.split(' ')[2].split('\t')[0]]));
  // Stand-ins for the index's content hashes: one value per file content.
  const contentHash = oid => `content-${oid}`;
  const atFrom = blobs(from);
  const atTo = blobs(to);
  const manifestFiles = [...atFrom].map(([path, blob]) => ({ path, size: 1, contentHash: contentHash(blob), blob, language: 'typescript' }));
  const prs = join(dir, 'pulls.json');
  writeFileSync(prs, JSON.stringify(pullRequests));

  const database = (path, files, nodes, edges, generated) => {
    mkdirSync(join(path, '..'), { recursive: true });
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE files (path TEXT PRIMARY KEY, content_hash TEXT${generated ? ', generated INTEGER' : ''});
      CREATE TABLE nodes (id TEXT PRIMARY KEY, name TEXT, kind TEXT, file_path TEXT, start_line INTEGER);
      CREATE TABLE edges (source TEXT, target TEXT, kind TEXT, provenance TEXT, metadata TEXT);`);
    for (const [file, hash] of files) db.prepare(`INSERT INTO files VALUES (?, ?${generated ? ', 0' : ''})`).run(file, hash);
    for (const [id, name, file] of nodes) db.prepare("INSERT INTO nodes VALUES (?, ?, 'function', ?, 1)").run(id, name, file);
    for (const edge of edges) db.prepare('INSERT INTO edges VALUES (?, ?, ?, ?, ?)').run(...edge);
    db.close();
    return path;
  };
  const importers = Array.from({ length: 10 }, (_, i) => [`imp${i}`, `importer${i}`, `imp${i}.ts`]);
  const baseNodes = [['u1', 'unchangedFunction', 'hub.ts'], ['k1', 'callerFunction', 'caller.ts'], ...importers];
  const baseEdges = importers.map(([id]) => [id, 'u1', 'imports', 'static', null]);
  const freshNodes = [['u1', 'unchangedFunction', 'hub.ts'], ['k1', 'callerFunction', 'caller.ts'], ['c1', 'changedFunction', 'pr1.ts']];
  const freshEdges = [['k1', 'c1', 'calls', 'static', null], ['k1', 'c1', 'calls', 'heuristic', '{"registeredAt":"hub.ts:1"}']];
  const base = (name, { commit = from, files = manifestFiles, rows = manifestFiles } = {}) => {
    const path = database(join(dir, name, 'codegraph.db'), rows.map(file => [file.path, file.contentHash]), baseNodes, baseEdges, false);
    writeFileSync(join(dir, name, 'manifest.json'), JSON.stringify({ commit, files }));
    return path;
  };
  const fresh = (name, hashes = atTo) => database(join(dir, name, 'codegraph.db'),
    [...hashes].map(([path, blob]) => [path, contentHash(blob)]), freshNodes, freshEdges, true);
  let outputs = 0;
  const prepare = (baseDb, freshDb) => {
    const output = join(dir, `scenario-${++outputs}.json`);
    const run = spawnSync(process.execPath, [prepareScenario, clone, from, baseDb, freshDb, prs, output, to], { encoding: 'utf8' });
    assert.ifError(run.error);
    return { ...run, output, scenario: existsSync(output) ? JSON.parse(readFileSync(output, 'utf8')) : null };
  };
  return { from, to, atFrom, atTo, manifestFiles, base, fresh, prepare };
}

test('scenario preparation selects the samples from a base built at FROM and a fresh index of B', t => {
  const { base, fresh, prepare } = scenarioInputs(t);
  const { status, stderr, scenario } = prepare(base('a'), fresh('b'));
  assert.equal(status, 0, stderr);
  assert.equal(scenario.highFanIn, 'hub.ts');
  assert.deepEqual(scenario.samples.map(({ role, symbol }) => [role, symbol]), [['changed', 'changedFunction'],
    ['caller', 'callerFunction'], ['third-file', 'callerFunction'], ['unchanged', 'unchangedFunction']]);
});

test('scenario preparation refuses databases that are not the base at FROM and a fresh index of B', t => {
  const { to, atFrom, atTo, manifestFiles, base, fresh, prepare } = scenarioInputs(t);
  const good = { a: base('a'), b: fresh('b') };
  // B_COMMIT changed caller.ts; this "B" index holds its FROM content.
  const stale = fresh('b-with-from-caller', new Map([...atTo, ['caller.ts', atFrom.get('caller.ts')]]));
  // The manifest and database of a base built at B_COMMIT, not at FROM.
  const wrongCommit = base('a-at-b', { commit: to });
  // A manifest beside a database whose rows are another tree's.
  const otherRows = base('a-other-rows', { rows: manifestFiles.map(file => file.path === 'imp3.ts' ? { ...file, contentHash: 'content-other' } : file) });
  // An index of a file that B_COMMIT does not hold.
  const extraPath = fresh('b-with-extra-path', new Map([...atTo, ['untracked.ts', 'e'.repeat(40)]]));
  // An index of only the files B added shares no file with FROM, so nothing binds it to B.
  const onlyAdded = fresh('b-only-added', new Map([...atTo].filter(([path]) => !atFrom.has(path))));
  const wrong = [];
  for (const [label, baseDb, freshDb, reason] of [
    ['B index holds FROM content', good.a, stale, /UNKNOWN: B_FRESH_DB holds the FROM content of caller\.ts, which B_COMMIT changed/],
    ['base built at another commit', wrongCommit, good.b, /UNKNOWN: BASE_DB was built at [0-9a-f]{40}, not at FROM/],
    ['base rows differ from its manifest', otherRows, good.b, /UNKNOWN: BASE_DB is not the database of its manifest: imp3\.ts differs/],
    ['B index holds a path B lacks', good.a, extraPath, /UNKNOWN: B_FRESH_DB indexes untracked\.ts, which is not a file of B_COMMIT/],
    ['B index shares no file with FROM', good.a, onlyAdded, /UNKNOWN: B_FRESH_DB cannot be told from another tree/],
  ]) {
    const run = prepare(baseDb, freshDb);
    if (run.status === 0 || !reason.test(run.stderr) || run.scenario !== null) {
      wrong.push(`${label}: exit ${run.status}, ${run.scenario ? 'wrote a scenario' : 'no scenario'}, stderr ${run.stderr.trim().split('\n').at(-1)}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test('the historical 1.6.4 control removes its donor worktree whether or not it finishes', t => {
  const dir = scratchDir(t, 'historical-donor-');
  const source = join(dir, 'source');
  const checkout = join(dir, 'checkout');
  const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (...args) => run('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: source, env }).stdout.toString().trimEnd();
  mkdirSync(source);
  git('init', '-q', '--initial-branch=main');
  writeFileSync(join(source, 'a.ts'), 'export const a = 1;\n');
  git('add', '-A');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'A');
  const from = git('rev-parse', 'HEAD');
  git('worktree', 'add', '-q', '--detach', checkout, from);
  // A stand-in for upstream 1.6.4: it reports the version, and its init leaves
  // either no database (the donor check fails) or an empty closed one (the
  // control goes on past the copy and fails at the row comparison).
  const legacyCli = join(dir, 'codegraph-1.6.4');
  writeFileSync(legacyCli, ['#!/bin/sh', 'case "$1" in', "  --version) echo 'codegraph 1.6.4' ;;",
    '  init) mkdir -p "$CODEGRAPH_DIR" && if [ "$FAKE_LEGACY_DB" = closed ]; then : > "$CODEGRAPH_DIR/codegraph.db"; fi ;;',
    'esac', ''].join('\n'), { mode: 0o700 });
  const worktrees = () => git('worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree '))
    .map(line => line.slice('worktree '.length));
  const left = [];
  for (const [database, reason] of [['none', /UNKNOWN: historical donor has no closed database/], ['closed', /no such table/]]) {
    const scratch = join(dir, `scratch-${database}`);
    mkdirSync(scratch);
    const ctx = {
      run, legacyCli, scratch, checkout, source, env, from, setRevision() {},
      arm: label => ({ cwd: checkout, env: { ...env, CODEGRAPH_DIR: `.codegraph-${database}-${label}`, FAKE_LEGACY_DB: database } }),
    };
    assert.throws(() => acceptanceChecks.historicalControl(ctx, from), reason, database);
    const donor = join(scratch, 'legacy-donor');
    if (worktrees().includes(donor)) left.push(`${database}: ${donor} is still a registered worktree`);
    if (existsSync(donor)) left.push(`${database}: ${donor} is still there`);
  }
  assert.deepEqual(left, []);
  assert.deepEqual(worktrees(), [source, checkout]);
});
