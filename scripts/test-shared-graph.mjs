import assert, { AssertionError } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineCheck, expectCheckFailure, isCheckFailure } from './shared-graph/check-failure.mjs';
import { run } from './shared-graph/command.mjs';
import { pooledAction, ratioOfMedians, scoreReadTiming, timingAction } from './shared-graph/read-timing.mjs';
import { compareStreams } from './shared-graph/rows.mjs';
import { runHarness } from './shared-graph/run.mjs';
import { runWithDelay } from './shared-graph/timed-control.mjs';

const branch = 'shared-graph-fixture';
const publicOrigin = 'https://example.invalid/codegraph/shared-fixture.git';
const stateName = (label) => `.codegraph-${label}`;

const ambiguousDefinitions = defineCheck('harness.ambiguous-definitions', 'MISSING_DEFINITION');
const pointPlan = defineCheck('harness.point-plan', 'NOT_INDEXED');
const pointPlanDatabase = defineCheck('harness.point-plan-database', 'WRONG_DATABASE');
const attachedBase = defineCheck('harness.attached-base', 'WRONG_DATABASE');
const readBudget = defineCheck('harness.read-budget', 'READ_BUDGET');

function isolatedEnv(scratch, label) {
  const home = join(scratch, `home-${label}`);
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'), XDG_STATE_HOME: join(home, '.local', 'state'),
    TMPDIR: join(home, 'tmp'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'file', GIT_OPTIONAL_LOCKS: '0',
    LANG: 'C.UTF-8', TERM: 'dumb', NO_COLOR: '1', CI: '1',
    CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_DAEMON: '1',
    CODEGRAPH_DIR: stateName(label),
  };
  mkdirSync(env.TMPDIR, { recursive: true });
  return env;
}

function configure(env, store, repo, sourceClone) {
  const dir = join(env.XDG_CONFIG_HOME, 'codegraph');
  mkdirSync(dir, { recursive: true });
  const config = join(dir, 'shared.json');
  writeFileSync(config, JSON.stringify({
    store, repositories: [{ repo, defaultBranch: branch, sourceClone }],
  }));
  env.CODEGRAPH_SHARED_CONFIG = config;
}

function fixture(scratch, options, env, normalizeOrigin) {
  const source = join(scratch, 'source');
  const checkout = join(scratch, 'checkout');
  const gitRun = (cwd, ...args) => run('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env });
  const git = (cwd, ...args) => gitRun(cwd, ...args).stdout.toString().replace(/\r?\n$/, '');
  let origin;
  let commit;
  if (options.fixture === 'full') {
    const supplied = realpathSync(options.repo);
    origin = git(supplied, 'config', '--local', '--get', 'remote.origin.url');
    commit = git(supplied, 'rev-parse', '--verify', `${options.from}^{commit}`);
    assert.equal(commit, options.from, '--from and --to must name the exact commit object');
    git(scratch, 'clone', '--shared', '--no-checkout', '--', supplied, source);
    git(source, 'remote', 'set-url', 'origin', origin);
    git(source, 'update-ref', `refs/heads/${branch}`, commit);
    git(source, 'update-ref', `refs/remotes/origin/${branch}`, commit);
  } else {
    git(scratch, 'init', '--initial-branch', branch, source);
    mkdirSync(join(source, 'src'));
    writeFileSync(join(source, 'src', 'core.ts'), [
      'export function fixtureLeaf(value: number) { return value + 1; }',
      'export function fixtureAnchor() { return fixtureLeaf(2); }',
      'export function fixtureUnresolved() { return unknownFixtureTarget(); }',
      'export function fixtureAmbiguous() { return fixtureAnchor(); }',
      'export const fixtureChangedSettings = {',
      '  fixtureFiller: "This fixture literal exceeds the initializer signature budget and is indexed by member name.",',
      '  fixtureOldMember: 1,',
      '};',
      '',
    ].join('\n'));
    writeFileSync(join(source, 'src', 'caller.ts'), [
      'import { fixtureAnchor } from "./core";',
      'export function fixtureCaller() { return fixtureAnchor(); }',
      'export function fixtureAmbiguous() { return fixtureCaller(); }',
      'export const fixtureHeldSettings = {',
      '  fixtureFiller: "This fixture literal exceeds the initializer signature budget and is indexed by member name.",',
      '  fixtureHeldMember: 1,',
      '};',
      '',
    ].join('\n'));
    writeFileSync(join(source, 'src', 'caller.test.ts'), [
      'import { fixtureCaller } from "./caller";',
      'export function fixtureTest() { return fixtureCaller() === 3; }',
      '',
    ].join('\n'));
    writeFileSync(join(source, 'src', 'context.mjs'), 'export function fixtureContext() { return 1; }\n');
    git(source, 'add', '--all');
    git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Public shared graph fixture');
    origin = publicOrigin;
    git(source, 'remote', 'add', 'origin', origin);
    commit = git(source, 'rev-parse', 'HEAD');
  }
  const repo = normalizeOrigin(origin);
  assert(repo, 'origin must identify a canonical forge host/owner/repository');
  if (options.fixture === 'sparse') assert.equal(repo, 'example.invalid/codegraph/shared-fixture');
  git(source, '-c', 'core.sparseCheckout=false', 'worktree', 'add', '--detach', checkout, commit);
  if (options.fixture === 'full' && git(checkout, 'ls-files', '-t', '-z').split('\0').some((row) => row.startsWith('S '))) {
    throw new Error('UNKNOWN: full checkout has sparse paths');
  }
  const gitDir = git(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  mkdirSync(join(gitDir, 'info'), { recursive: true });
  writeFileSync(join(gitDir, 'info', 'exclude'), '/.codegraph-*/\n');
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), commit);
  assert.equal(git(checkout, 'status', '--porcelain', '--untracked-files=all'), '', 'checkout has differences before indexing');
  return { source, checkout: realpathSync(checkout), repo, commit,
    git: (...args) => git(checkout, ...args), blob: (oid) => gitRun(checkout, 'cat-file', 'blob', oid).stdout,
  };
}

function allocated(path, options) {
  const output = run('du', ['-s', '-B1', '--', path], options).stdout.toString();
  const bytes = /^([1-9]\d*)\s/.exec(output)?.[1];
  assert(bytes, `UNKNOWN: du did not report positive allocated bytes for ${path}`);
  return Number(bytes);
}

function parsePaths(file, checkout) {
  const contents = readFileSync(file, 'utf8');
  assert(!contents || contents.endsWith('\n'), `UNKNOWN: incomplete parser trace ${file}`);
  if (!contents) return [];
  return contents.slice(0, -1).split('\n').map((record) => {
    const path = decodeURIComponent(record);
    assert(path && existsSync(resolve(checkout, path)), `UNKNOWN: parser trace did not name a checkout file: ${record}`);
    return resolve(checkout, path);
  });
}

function readStatus(cli, opts, checkout, label) {
  const result = run(cli, ['status', '--json'], opts);
  const status = JSON.parse(result.stdout.toString());
  assert.equal(status.initialized, true, `${label} status: uninitialized`);
  assert.equal(status.projectPath, checkout, `${label} status: wrong project root`);
  assert.equal(status.indexPath, join(checkout, opts.env.CODEGRAPH_DIR), `${label} status: wrong state directory`);
  for (const field of ['fileCount', 'nodeCount', 'edgeCount']) {
    assert(Number.isSafeInteger(status[field]) && status[field] > 0, `UNKNOWN: ${label} status has no ${field}`);
  }
  assert.deepEqual(status.pendingChanges, { added: 0, modified: 0, removed: 0 }, `${label} status: checkout not fresh`);
  assert.equal(status.index?.state, 'complete', `${label} status: index not complete`);
  assert.equal(status.index.pendingRefs, 0, `${label} status: unresolved work pending`);
  return { ...result, status };
}

function selectedSamples(options, scenario, db) {
  const samples = scenario?.samples ?? [
    { symbol: 'fixtureAnchor', file: 'src/core.ts', affected: 'src/caller.test.ts' },
  ];
  assert(Array.isArray(samples) && samples.length > 0, 'UNKNOWN: no CLI samples selected');
  for (const { symbol, file } of samples) {
    assert(typeof symbol === 'string' && symbol && !symbol.startsWith('-'), 'invalid sample symbol');
    assert(typeof file === 'string' && file && !isAbsolute(file) && !file.startsWith('-') && posix.normalize(file) === file && !file.startsWith('../'), 'invalid sample file');
    assert(db.prepare('SELECT 1 FROM nodes WHERE name = ? AND file_path = ? LIMIT 1').get(symbol, file),
      `UNKNOWN: sample ${symbol} is not indexed in ${file}`);
  }
  // Separate files ensure two definition groups, not two overloads of one group.
  const ambiguousSymbol = options.fixture === 'sparse' ? 'fixtureAmbiguous' : db.prepare(`
    SELECT n.name
    FROM nodes n JOIN files f ON f.path = n.file_path
    WHERE length(n.name) >= 12 AND n.name GLOB '[a-zA-Z]*' AND n.name NOT GLOB '*[^a-zA-Z0-9_]*'
    GROUP BY n.name
    HAVING count(*) = 2 AND count(DISTINCT n.file_path) = 2
      AND sum(n.kind IN ('function', 'method') AND f.generated = 0) = 2
    ORDER BY n.name LIMIT 1
  `).get()?.name;
  assert(ambiguousSymbol, 'UNKNOWN: no name with two definitions in different files selected');
  const definitions = db.prepare(`
    SELECT file_path AS file, start_line AS line, kind FROM nodes WHERE name = ? ORDER BY file_path, start_line, id
  `).all(ambiguousSymbol);
  assert.equal(new Set(definitions.map(({ file }) => file)).size, 2, 'UNKNOWN: ambiguous sample does not span two files');
  assert.equal(definitions.length, 2, 'UNKNOWN: ambiguous sample must have two definitions');
  assert(definitions.every(({ kind }) => kind === 'function' || kind === 'method'), 'UNKNOWN: ambiguous sample is not callable');
  const locations = definitions.map(({ file, line }) => `${file}:${line}`);
  if (options.fixture === 'sparse') assert.deepEqual(locations, ['src/caller.ts:3', 'src/core.ts:4']);
  return [
    ...samples,
    { symbol: ambiguousSymbol, file: definitions[0].file, locations },
  ];
}


export function checkAmbiguousImpact(stdout, symbol, locations) {
  const result = JSON.parse(stdout.toString());
  const shown = new Set(result.definitions.map(({ definition }) => `${definition.filePath}:${definition.startLine}`));
  ambiguousDefinitions.assert(result.symbol === symbol && result.ambiguous === true && shown.size === locations.length
    && locations.every((location) => shown.has(location)), {},
    `UNKNOWN: impact did not show the distinct definitions of ${symbol} at ${locations.join(', ')}`);
}

function basePlanNames(db, table) {
  const sql = db.prepare("SELECT sql FROM temp.sqlite_schema WHERE type='view' AND name=?").get(table)?.sql;
  const ref = sql && new RegExp(`\\bFROM\\s+base\\.${table}\\b(?:\\s+(?:AS\\s+)?([a-z_]\\w*))?`, 'i').exec(sql);
  assert(ref, `UNKNOWN: logical ${table} view does not name a base source`);
  const name = ref[1] && !/^(?:WHERE|UNION|JOIN|LEFT|INNER|CROSS|ORDER|LIMIT)$/i.test(ref[1]) ? ref[1] : table;
  return new Set([`base.${table}`, name]);
}

function scanBase(detail, aliases) {
  const [, name] = /^SCAN (\S+)/.exec(detail) ?? [];
  return aliases.has(name);
}

function assertIndexedPointPlan(plan, aliases, table, keys, label) {
  const steps = plan.map(({ detail }) => detail);
  const search = (step) => {
    const [, name] = /^SEARCH (\S+) USING /.exec(step) ?? [];
    return name && keys.some(key => step.includes(`(${key}=?`) || step.includes(`AND ${key}=?`)) ? name : null;
  };
  assert(steps.length, `UNKNOWN: c-r6 ${label} has no plan steps`);
  const seeks = steps.map(search).filter(Boolean);
  const seeksBase = seeks.some(name => aliases.has(name));
  const scansBase = steps.some(step => scanBase(step, aliases));
  pointPlanDatabase.assert(seeksBase || scansBase || seeks.length === 0, { table },
    `c-r6 ${label}: indexed ${table} lookup used a different source; got ${steps.join('; ')}`);
  pointPlan.assert(seeksBase && !scansBase, { table },
    `c-r6 ${label}: expected an indexed base ${table} lookup by ${keys.join(' or ')} without a base scan; got ${steps.join('; ')}`);
}

function assertAttachedBase(db, baseDb) {
  const file = db.prepare('PRAGMA database_list').all().find(({ name }) => name === 'base')?.file;
  attachedBase.assert(file === baseDb, { path: baseDb }, 'query plans are not for the published base');
}

function rejectWrongControl(control, decoy) {
  try {
    control();
  } catch (error) {
    if (error instanceof AssertionError && error.operator === 'expectCheckFailure' && error.actual === decoy) return;
    throw error;
  }
  throw new Error('harness failure matcher accepted an unrelated failure');
}

export function checkPointPlans(db, QueryBuilder, sample, baseDb) {
  assertAttachedBase(db, baseDb);
  const explain = (sql, ...params) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
  const { file, symbol } = sample;
  const node = db.prepare('SELECT id FROM base.nodes WHERE file_path = ? AND name = ? ORDER BY start_line, id LIMIT 1').get(file, symbol);
  assert(node, 'UNKNOWN: point lookup sample is missing from the published base');
  const { id } = node;
  // Unary + prevents an index constraint without changing the attachment or result.
  const nodes = basePlanNames(db, 'nodes');
  const forcedScan = explain('SELECT * FROM nodes WHERE +id = ?', id);
  assert(forcedScan.some(({ detail }) => scanBase(detail, nodes)),
    `UNKNOWN: forced plan did not scan base nodes: ${JSON.stringify(forcedScan)}`);
  const scanned = expectCheckFailure(() => assertIndexedPointPlan(forcedScan, nodes, 'nodes', ['id'], 'forced scan control'),
    'NOT_INDEXED', { check: 'harness.point-plan' });
  assert.equal(scanned.detail.table, 'nodes');
  const wrongDatabase = explain('SELECT * FROM main.nodes AS local_node WHERE local_node.id = ?', id);
  assert(wrongDatabase.some(({ detail }) => /^SEARCH local_node USING .*\(id=\?\)/.test(detail)),
    `UNKNOWN: wrong database control did not seek main.nodes: ${JSON.stringify(wrongDatabase)}`);
  const wrongSeek = expectCheckFailure(
    () => assertIndexedPointPlan(wrongDatabase, nodes, 'nodes', ['id'], 'wrong database seek control'),
    'WRONG_DATABASE', { check: 'harness.point-plan-database' });
  assert.equal(wrongSeek.detail.table, 'nodes');
  rejectWrongControl(() => expectCheckFailure(() => { throw scanned; },
    'WRONG_DATABASE', { check: 'harness.point-plan-database' }), scanned);
  rejectWrongControl(() => expectCheckFailure(() => { throw wrongSeek; },
    'WRONG_DATABASE', { check: 'harness.attached-base' }), wrongSeek);
  let unrelated;
  try {
    db.prepare('SELECT no_such_harness_column FROM main.nodes');
  } catch (error) {
    unrelated = error;
  }
  assert(unrelated, 'UNKNOWN: unrelated SQL error did not fire');
  rejectWrongControl(() => expectCheckFailure(() => { throw unrelated; },
    'NOT_INDEXED', { check: 'harness.point-plan' }), unrelated);
  console.log('Harness failure matcher: rejected wrong code, wrong check and unrelated check');

  const files = basePlanNames(db, 'files');
  const forcedAlias = explain(`SELECT path FROM files WHERE path = ?
    UNION ALL SELECT f.path FROM base.files AS f WHERE +f.path = ?`, file, file);
  assert(forcedAlias.some(({ detail }) => /^SCAN f\b/.test(detail)),
    `UNKNOWN: forced plan did not scan the base alias f: ${JSON.stringify(forcedAlias)}`);
  const aliasScan = expectCheckFailure(
    () => assertIndexedPointPlan(forcedAlias, new Set([...files, 'f']), 'files', ['path'], 'forced alias scan control'),
    'NOT_INDEXED', { check: 'harness.point-plan' });
  assert.equal(aliasScan.detail.table, 'files');
  const materialized = explain(`WITH picked AS MATERIALIZED (SELECT path FROM files WHERE path = ?) SELECT * FROM picked`, file);
  assert(materialized.some(({ detail }) => /^SCAN picked\b/.test(detail)), 'UNKNOWN: temporary table control did not scan its result');
  assertIndexedPointPlan(materialized, files, 'files', ['path'], 'materialized result control');

  // Explain the SQL the bundled read methods prepare, not copies of those queries.
  const prepared = [];
  const traced = new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') return (sql) => {
        prepared.push(sql);
        return target.prepare(sql);
      };
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const queries = new QueryBuilder(traced, true);
  const cases = [
    ['getFileByPath', 'files', ['path'], [file]],
    ['getNodeById', 'nodes', ['id'], [id]],
    ['getNodesByName', 'nodes', ['name'], [symbol]],
    ['getNodesByFile', 'nodes', ['file_path'], [file]],
    ['getNodesByFileAndName', 'nodes', ['file_path', 'name'], [file, symbol]],
    ['getIncomingEdges', 'edges', ['target'], [id]],
    ['getOutgoingEdges', 'edges', ['source'], [id]],
    ['getIncomingEdgesExceptContains', 'edges', ['target'], [id]],
  ];
  for (const [method, table, keys, args] of cases) {
    prepared.length = 0;
    queries[method](...args);
    assert.equal(prepared.length, 1, `UNKNOWN: ${method} did not prepare exactly one point lookup`);
    const plan = explain(prepared[0], ...args);
    assertIndexedPointPlan(plan, basePlanNames(db, table), table, keys, method);
    console.log(`c-r6 plan ${method}: ${plan.map(({ detail }) => detail).join('; ')}`);
  }
  console.log(`c-r6 forced scan control: ${forcedScan.map(({ detail }) => detail).join('; ')} rejected`);
  console.log(`c-r6 forced alias f scan control: ${forcedAlias.map(({ detail }) => detail).join('; ')} rejected; temporary result scan accepted`);
}

function readP95(action, ratios) {
  assert(ratios.length >= 5 && ratios.every((ratio) => Number.isFinite(ratio) && ratio > 0),
    `UNKNOWN: c-r6 ${action} has incomplete timings`);
  const ordered = ratios.toSorted((a, b) => a - b);
  return ordered[Math.ceil(0.95 * ordered.length) - 1];
}

export function assertReadBudget(results) {
  assert(results.length && results.every(([, p95]) => Number.isFinite(p95) && p95 > 0),
    'UNKNOWN: c-r6 read budgets have missing or invalid p95 ratios');
  const failures = results.filter(([, p95]) => p95 > 1.5);
  readBudget.assert(failures.length === 0, {},
    failures.map(([action, p95]) => `c-r6 ${action}: p95 ratio ${p95.toFixed(3)} exceeds 1.5`).join('\n'));
}

function runRead(cli, args, arm, runCommand = run) {
  if (args[0] !== 'cycles') return runCommand(cli, args, arm);
  const result = runCommand(cli, args, arm, { permitFailure: true });
  assert(result.stdout.length, 'UNKNOWN: cycles did not return its graph result');
  const { count, cycles } = JSON.parse(result.stdout.toString());
  assert(Array.isArray(cycles));
  assert.equal(count, cycles.length);
  assert.equal(result.status, count > 0 ? 1 : 0, 'cycles exit did not match its graph result');
  return result;
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const stream = bytes => ({ bytes: bytes.length, sha256: digest(bytes) });
const readReceipt = result => ({ seconds: result.seconds, exit: result.status,
  stdout: stream(result.stdout), stderr: stream(result.stderr) });

// Without an observation this is the timing loop of full acceptance. With one,
// it is the c-r6 part: every pair is recorded and compared, a twice-fresh delay
// must fail the ratio, and the score is the per-case median ratio. `run` replaces
// the command runner: the harness tests pass one whose clock is a model, so the
// scoring and its controls are checked the same way on any machine load.
export function timeReads(cli, arms, cases, observation, { run: runCommand = run } = {}) {
  const byAction = new Map();
  const scoredCases = [];
  const sharedArm = arms.at(-1);
  const raw = observation && join(observation.scratch, 'r6-timing.trials.jsonl');
  const record = row => appendFileSync(raw, `${JSON.stringify(row)}\n`);
  if (observation) writeFileSync(raw, '', { flag: 'wx' });
  for (const [caseIndex, args] of cases.entries()) {
    const pairs = [];
    for (let trial = 0; trial < 5; trial++) {
      // Swap the lead arm on alternate pairs to reduce cache/order bias.
      const sharedFirst = trial % 2 === 1;
      const lead = runRead(cli, args, sharedFirst ? sharedArm : arms[0], runCommand);
      const next = runRead(cli, args, sharedFirst ? arms[0] : sharedArm, runCommand);
      const [fresh, shared] = sharedFirst ? [next, lead] : [lead, next];
      pairs.push([fresh.seconds, shared.seconds]);
      if (observation) {
        const label = `c-r6 ${args.join(' ')} trial ${trial + 1}`;
        const row = { kind: 'pair', caseIndex, args, action: timingAction(args), trial: trial + 1,
          first: sharedFirst ? 'shared' : 'fresh', fresh: readReceipt(fresh), shared: readReceipt(shared) };
        assert(fresh.stdout.length && shared.stdout.length, `UNKNOWN: ${label} requires nonempty stdout in both arms`);
        if (args[0] === 'status') {
          const freshStatus = observation.normalizeStatus(fresh, 'fresh');
          const sharedStatus = observation.normalizeStatus(shared, 'shared');
          row.stableStatus = { fresh: stream(freshStatus), shared: stream(sharedStatus) };
          record(row);
          compareStreams({ ...fresh, stdout: freshStatus }, { ...shared, stdout: sharedStatus }, label);
        } else {
          record(row);
          compareStreams(fresh, shared, label);
        }
      }
    }
    const action = observation ? timingAction(args) : pooledAction(args);
    if (observation) scoredCases.push({ args, pairs });
    if (!byAction.has(action)) byAction.set(action, { pairs: [], controlArgs: args });
    byAction.get(action).pairs.push(...pairs);
    console.log(`c-r6 read ${args.join(' ')}: ${JSON.stringify(pairs)} s [fresh, shared]`);
  }
  const results = [];
  const controls = new Map();
  for (const [action, { pairs, controlArgs }] of byAction) {
    const ratios = pairs.map(([fresh, shared]) => shared / fresh);
    const equalTime = `${action} equal-time control`;
    const equalP95 = readP95(equalTime, pairs.map(([fresh]) => fresh / fresh));
    assertReadBudget([[equalTime, equalP95]]);
    const clean = runRead(cli, controlArgs, sharedArm, runCommand);
    const observedControl = [];
    const doubleDelay = [];
    const delayedRead = (arm, seconds) => runWithDelay((program, args, target) =>
      runCommand(program, args, target, { permitFailure: controlArgs[0] === 'cycles' }), cli, controlArgs, arm, seconds);
    for (let trial = 0; trial < 5; trial++) {
      const fresh = runRead(cli, controlArgs, arms[0], runCommand);
      const delayed = delayedRead(sharedArm, fresh.seconds);
      assert(delayed.seconds >= fresh.seconds, `UNKNOWN: ${action} timer did not see the injected delay`);
      assert(delayed.status === clean.status && delayed.stdout.equals(clean.stdout) && delayed.stderr.equals(clean.stderr),
        `UNKNOWN: ${action} delay control changed command output`);
      observedControl.push([fresh.seconds, delayed.seconds]);
      if (observation) {
        const freshOutput = controlArgs[0] === 'status' ? observation.normalizeStatus(fresh, 'fresh') : fresh.stdout;
        const cleanOutput = controlArgs[0] === 'status' ? observation.normalizeStatus(clean, 'shared') : clean.stdout;
        compareStreams({ ...fresh, stdout: freshOutput }, { ...clean, stdout: cleanOutput }, `${action} control oracle`);
        record({ kind: 'delay', action, args: controlArgs, trial: trial + 1, factor: 1,
          injectedSeconds: fresh.seconds, fresh: readReceipt(fresh), delayed: readReceipt(delayed), clean: readReceipt(clean) });
        const injectedSeconds = 2 * fresh.seconds;
        const doubled = delayedRead(sharedArm, injectedSeconds);
        assert(doubled.seconds >= injectedSeconds, `UNKNOWN: ${action} timer did not see twice the fresh delay`);
        compareStreams(clean, doubled, `${action} double-delay output`);
        record({ kind: 'delay', action, args: controlArgs, trial: trial + 1, factor: 2,
          injectedSeconds, fresh: readReceipt(fresh), delayed: readReceipt(doubled), clean: readReceipt(clean) });
        doubleDelay.push([fresh.seconds, doubled.seconds]);
      }
    }
    const control = `${action} delay control`;
    const controlP95 = readP95(control, observedControl.map(([fresh, delayed]) => delayed / fresh));
    expectCheckFailure(() => assertReadBudget([[control, controlP95]]), 'READ_BUDGET', { check: 'harness.read-budget' });
    console.log(`c-r6 ${control}: ${JSON.stringify(observedControl)} s [fresh, delayed shared]; p95=${controlP95.toFixed(3)}`);
    if (observation) {
      // The equal-time and double-delay controls are scored the way the check scores a case.
      const equalMedianRatio = ratioOfMedians(pairs.slice(0, 5).map(([fresh]) => [fresh, fresh]));
      assertReadBudget([[equalTime, equalMedianRatio]]);
      const doubleDelayP95 = ratioOfMedians(doubleDelay);
      expectCheckFailure(() => assertReadBudget([[`${action} double-delay control`, doubleDelayP95]]),
        'READ_BUDGET', { check: 'harness.read-budget' });
      controls.set(action, { args: controlArgs, equalP95, equalMedianRatio, delayP95: controlP95, doubleDelayP95 });
    }
    const p95 = readP95(action, ratios);
    results.push([action, p95]);
    const metric = observation ? 'pooled diagnostic p95' : 'p95 ratio';
    console.log(`c-r6 ${action}: ${ratios.length} paired runs; ${metric}=${p95.toFixed(3)} (limit 1.5); delay control rejected`);
  }
  if (!observation) return assertReadBudget(results);
  const pooled = new Map();
  for (const { args, pairs } of scoredCases) {
    const action = pooledAction(args);
    if (!pooled.has(action)) pooled.set(action, []);
    pooled.get(action).push(...pairs.map(([fresh, shared]) => shared / fresh));
  }
  const nativePooled = [...pooled].map(([action, ratios]) => ({ action, p95: readP95(action, ratios) }));
  const actions = scoreReadTiming(scoredCases).map(result => ({ ...result, controls: controls.get(result.action) }));
  const event = actions.every(({ p95 }) => p95 <= 1.5) ? 'complete' : 'failed';
  const report = { stage: 'read-timing', event, fixture: observation.fixture, limit: 1.5, caseCount: cases.length,
    pairCount: 5 * cases.length, rawSha256: digest(readFileSync(raw)), actions, nativePooled };
  writeFileSync(join(observation.scratch, 'r6-timing.result.json'), `${JSON.stringify(report)}\n`, { flag: 'wx' });
  console.log(`c-r6 read-timing ${event}: ${report.caseCount} cases, ${report.pairCount} pairs; ${actions.map(
    ({ action, p95 }) => `${action}=${p95.toFixed(3)}`).join(', ')}`);
  assertReadBudget(actions.map(({ action, p95 }) => [action, p95]));
}

function compareCli(cli, scratch, arms, samples, members = []) {
  const cases = [
    [['files', '--format', 'flat'], (stdout) => {
      assert(stdout.includes(samples[0].file), `UNKNOWN: files did not list ${samples[0].file}`);
    }],
    [['cycles', '--json']],
    ...members.map(({ name, file, line }) => [['query', name, '--json'], stdout => {
      const hits = JSON.parse(stdout.toString());
      assert(hits.some(({ node }) => node.name === name && node.filePath === file && node.startLine === line &&
        node.id.startsWith(`field:listed:${line}:${name}@`)), `UNKNOWN: query did not return listed member ${name} at ${file}:${line}`);
    }]),
    ...samples.flatMap(({ symbol, file, affected, locations }) => [
      [['query', symbol]],
      [['query', symbol, '--json'], (stdout) => {
        const hits = JSON.parse(stdout.toString());
        assert(hits.some(({ node }) => node.name === symbol && node.filePath === file), `UNKNOWN: query missed ${symbol} in ${file}`);
      }],
      [['explore', symbol]],
      [['context', symbol]],
      [['node', symbol, '--file', file]],
      [['node', '--file', file, '--limit', '20']],
      [['callers', symbol, '--file', file]],
      [['callees', symbol, '--file', file]],
      [['impact', symbol, '--file', file]],
      [['implementations', symbol, '--file', file]],
      [['affected', file, '--json'], affected && ((stdout) => {
        assert(JSON.parse(stdout.toString()).affectedTests.includes(affected), `UNKNOWN: affected did not find ${affected}`);
      })],
      ...(locations ? [[['impact', symbol, '--json'],
        (stdout) => checkAmbiguousImpact(stdout, symbol, locations), true]] : []),
    ]),
  ];
  const equalBytes = (a, b, label, index) => compareStreams(a, b, `${label}; byte streams saved under ${scratch}`, (...results) => {
    for (const [i, result] of results.entries()) {
      writeFileSync(join(scratch, `read-${index}-${i}.stdout`), result.stdout);
      writeFileSync(join(scratch, `read-${index}-${i}.stderr`), result.stderr);
      writeFileSync(join(scratch, `read-${index}-${i}.status`), `${result.status}\n`);
    }
  });
  for (const [i, [args, checkHit, ambiguityControl]] of cases.entries()) {
    const label = args.join(' ');
    const first = runRead(cli, args, arms[0]);
    assert(first.stdout.length > 0, `UNKNOWN: no stdout from ${label}`);
    if (checkHit) checkHit(first.stdout);
    if (i === 0) {
      const stdout = { ...first, stdout: Buffer.concat([first.stdout, Buffer.from('\n')]) };
      const stderr = { ...first, stderr: Buffer.concat([first.stderr, Buffer.from('\n')]) };
      const exit = { ...first, status: first.status === 0 ? 1 : 0 };
      expectCheckFailure(() => equalBytes(first, stdout, 'CLI byte comparator control', 'control'),
        'BYTE_MISMATCH', { check: 'rows.cli-bytes' });
      expectCheckFailure(() => equalBytes(first, stderr, 'CLI stderr comparator control', 'stderr-control'),
        'BYTE_MISMATCH', { check: 'rows.cli-bytes' });
      expectCheckFailure(() => equalBytes(first, exit, 'CLI exit comparator control', 'exit-control'),
        'BYTE_MISMATCH', { check: 'rows.cli-bytes' });
    }
    if (ambiguityControl) {
      const changed = JSON.parse(first.stdout.toString());
      changed.definitions.pop();
      const missing = { ...first, stdout: Buffer.from(`${JSON.stringify(changed, null, 2)}\n`) };
      expectCheckFailure(() => checkHit(missing.stdout), 'MISSING_DEFINITION', { check: 'harness.ambiguous-definitions' });
      expectCheckFailure(() => equalBytes(first, missing, 'Ambiguous stdout control', 'ambiguous-control'),
        'BYTE_MISMATCH', { check: 'rows.cli-bytes' });
      console.log('Ambiguous stdout control: missing definition rejected');
    }
    if (arms.length === 3) {
      equalBytes(first, run(cli, args, arms[1], { permitFailure: true }), `fresh oracles disagree: ${label}`, i);
    }
    equalBytes(first, run(cli, args, arms.at(-1), { permitFailure: true }), `shared differs from fresh: ${label}`, i);
  }
  console.log(`Read parity: ${cases.length} cases; stdout, stderr and exit matched fresh`);
  return [['status', '--json'], ...cases.map(([args]) => args)];
}


const entry = process.argv[1];
if (entry && existsSync(entry) && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  try {
    await runHarness({ run, isolatedEnv, configure, fixture, allocated, parsePaths, readStatus, selectedSamples,
      checkPointPlans, compareCli, timeReads, branch });
  } catch (error) {
    console.error(error.stack ?? error);
    if (isCheckFailure(error)) {
      console.error(`Harness check failure: ${JSON.stringify({ code: error.code, check: error.check, detail: error.detail })}`);
      process.exitCode = 1;
    } else {
      process.exitCode = 2;
    }
  }
}
