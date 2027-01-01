import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { defineCheck, expectCheckFailure } from './check-failure.mjs';
import { comparePhaseSnapshots, compareRows, compareStreams } from './rows.mjs';

const faultPreload = fileURLToPath(new URL('./faults.cjs', import.meta.url));
const initArgs = ['init', '--yes', '--local-only'];
const installedRefusal = defineCheck('controls.installed-input-refusal', 'STALE_READ');
const resolverRaceRejection = defineCheck('controls.resolver-race-rejection', 'STALE_READ');
export const same = (a, b) => a.status === b.status && a.stdout.equals(b.stdout) && a.stderr.equals(b.stderr);
const queries = symbol => ['query', symbol, '--json'];
const hit = (result, symbol, path) => result.status === 0 && JSON.parse(result.stdout).some(({ node }) => node.name === symbol && (!path || node.filePath === path));

export function checkCliControls(ctx, oracle, second, arms, zero, differences, samples) {
  const { cli, run } = ctx;
  const fileArgs = ['files', '--format', 'flat'];
  const unmasked = run(cli, fileArgs, zero);
  const masked = run(cli, fileArgs, arms[0]);
  assert(masked.stdout.length && unmasked.stdout.length, 'UNKNOWN: mask control did not list files on both arms');
  expectCheckFailure(() => compareStreams(masked, unmasked, 'c-r2 base without masks'), 'BYTE_MISMATCH', { check: 'rows.cli-bytes' });
  const selected = oracle.prepare(`SELECT e.id, n.name AS symbol, n.file_path AS path, src.name AS caller FROM edges e
    JOIN nodes n ON n.id=e.target JOIN nodes src ON src.id=e.source
    WHERE n.name=? AND n.file_path=? AND e.kind='calls' AND src.id<>n.id ORDER BY e.id`).all(samples[0].symbol, samples[0].file);
  assert(selected.length, 'UNKNOWN: fixed CLI sample has no caller to remove');
  const { symbol, path, caller } = selected[0];
  const args = ['callers', symbol, '--file', path];
  const correct = run(cli, args, arms[0]);
  assert(correct.stdout.includes(caller), 'UNKNOWN: callers output did not show the fault target');
  second.prepare(`CREATE TEMP TABLE excluded_edges AS SELECT * FROM edges
    WHERE target IN (SELECT id FROM nodes WHERE name=? AND file_path=?) AND kind='calls'`).run(symbol, path);
  try {
    assert(second.prepare('DELETE FROM edges WHERE id IN (SELECT id FROM excluded_edges)').run().changes > 0);
    const failure = expectCheckFailure(() => compareRows(oracle, second, 'main', 'dropped caller edges', { only: ['edges'] }),
      'ROW_MISMATCH', { check: 'rows.payload' });
    assert.equal(failure.detail.table, 'edges');
    const missing = run(cli, args, arms[1], { permitFailure: true });
    assert.equal(missing.status, 0, 'caller control did not execute a read');
    expectCheckFailure(() => compareStreams(correct, missing, 'c-r2 removed caller'), 'BYTE_MISMATCH', { check: 'rows.cli-bytes' });
  } finally {
    const fields = second.prepare('PRAGMA main.table_info(edges)').all().map(({ name }) => name).filter(name => name !== 'id');
    const cols = fields.map(name => `"${name.replaceAll('"', '""')}"`).join(',');
    second.exec(`INSERT INTO edges (${cols}) SELECT ${cols} FROM excluded_edges ORDER BY id DESC; DROP TABLE excluded_edges`);
  }
  compareStreams(correct, run(cli, args, arms[1]), 'c-r2 restored calls with reversed insertion order changed output');
  if (ctx.fixture === 'full') {
    for (const sample of ctx.scenario.samples) {
      if (sample.role === 'changed') assert(differences.has(sample.file), `UNKNOWN: changed sample ${sample.file} is unchanged`);
      if (sample.role === 'unchanged') assert(!differences.has(sample.file), `UNKNOWN: unchanged sample ${sample.file} differs`);
      if (sample.role === 'caller') {
        assert(oracle.prepare(`SELECT 1 FROM edges e JOIN nodes s ON e.source=s.id JOIN nodes t ON e.target=t.id
          WHERE e.kind='calls' AND s.name=? AND s.file_path=? AND t.file_path<>s.file_path`).get(sample.symbol, sample.file),
        `UNKNOWN: ${sample.symbol} is not a cross-file caller`);
      }
      if (sample.role === 'third-file') {
        assert(oracle.prepare(`SELECT 1 FROM edges e JOIN nodes s ON e.source=s.id JOIN nodes t ON e.target=t.id
          WHERE s.name=? AND s.file_path=? AND json_valid(e.metadata)
            AND json_extract(e.metadata,'$.synthesizedBy') IS NOT NULL
            AND json_extract(e.metadata,'$.registeredAt') LIKE ? || ':%'
            AND s.file_path<>? AND t.file_path<>?`).get(sample.symbol, sample.file, sample.registration, sample.registration, sample.registration),
        `UNKNOWN: ${sample.symbol} does not witness the named third-file registration`);
      }
    }
  }
  console.log('c-r2 raw CLI controls: unmasked A and missing caller rejected; reordered calls preserved bytes');
}

export function database(arm) {
  const dir = join(arm.cwd, arm.env.CODEGRAPH_DIR);
  const files = readdirSync(dir).filter(file => file.endsWith('.db'));
  assert.equal(files.length, 1, `UNKNOWN: no unique database in ${dir}`);
  return join(dir, files[0]);
}

function setFile(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function spawnCase(ctx, command, fixture, env, label) {
  const p = spawn(ctx.cli, command, { cwd: fixture.cwd, env: { ...fixture.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const stdout = [], stderr = [];
  p.stdout.on('data', data => stdout.push(data));
  p.stderr.on('data', data => stderr.push(data));
  let closed = false;
  const result = new Promise((resolve, reject) => {
    p.once('error', reject);
    p.once('close', (status, signal) => {
      closed = true;
      const output = { status, signal, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
      writeFileSync(join(ctx.scratch, `${label}.stdout`), output.stdout);
      writeFileSync(join(ctx.scratch, `${label}.stderr`), output.stderr);
      resolve(output);
    });
  });
  return { p, result, closed: () => closed };
}

async function reached(child, path, label) {
  const deadline = performance.now() + 120_000;
  while (!existsSync(path) && !child.closed() && performance.now() < deadline) await delay(10);
  assert(existsSync(path), `UNKNOWN: ${label} never reached its instrumentation point`);
}

function phaseDir(ctx, label) {
  const path = join(ctx.scratch, `${label}-phases`);
  mkdirSync(path);
  return path;
}

export async function runPublicControls(ctx) {
  const { scratch, cli, run, branch, configure, DatabaseConnection, fixture } = ctx;
  const root = join(scratch, 'public-controls');
  const store = join(scratch, 'public-store');
  const repo = 'example.invalid/codegraph/control-fixture';
  const arm = (label, shared = false) => {
    const target = { ...ctx.arm(label), cwd: root };
    if (shared) configure(target.env, store, repo, root);
    return target;
  };
  const builder = arm('public-builder', true);
  mkdirSync(root);
  const git = (...args) => run('git', ['-c', 'core.hooksPath=/dev/null', ...args], builder).stdout.toString().trim();
  git('init', '--initial-branch', branch);
  git('remote', 'add', 'origin', `https://${repo}.git`);
  setFile(root, '.gitignore', '.codegraph-*/\nforced/\nnode_modules/\n');
  setFile(root, 'codegraph.json', '{"include":["forced/"]}\n');
  const memberList = (owner, member) => `\nexport const ${owner} = {
    fixtureFiller: "This fixture literal exceeds the initializer signature budget and is indexed by member name.",
    ${member}: 1,
  };\n`;
  setFile(root, 'src/marker.ts', 'export function oldMarker() { return unknownFixtureRef(); }\n' +
    memberList('markerSettings', 'markerMember'));
  setFile(root, 'src/removed.ts', 'export function removedMarker() { return 1; }\n');
  setFile(root, 'src/gone.ts', 'export function goneMarker() { return 2; }\n');
  setFile(root, 'spare/excluded.ts', 'export function sparseMarker() { return 3; }\n');
  setFile(root, 'src/bus.ts', "import { EventEmitter } from 'events';\nexport const bus = new EventEmitter();\n");
  setFile(root, 'src/handler.ts', 'export function onSaved(doc: unknown) { return doc; }\n');
  setFile(root, 'src/wiring.ts', "import { bus } from './bus';\nimport { onSaved } from './handler';\nbus.on('saved', onSaved);\n");
  setFile(root, 'src/service.ts', "import { bus } from './bus';\nexport function save(doc: unknown) { bus.emit('saved', doc); return doc; }\n");
  setFile(root, 'src/one.ts', 'export function aliasTarget() { return 1; }\n');
  setFile(root, 'src/two.ts', 'export function aliasTarget() { return 2; }\n' +
    memberList('retainedSettings', 'retainedMember'));
  setFile(root, 'src/uses.ts', 'import { aliasTarget } from "@target";\nexport function callAlias() { return aliasTarget(); }\n');
  const alias = (target) => JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@target': [target] } } });
  setFile(root, 'tsconfig.json', alias('src/one'));
  if (fixture === 'full') {
    setFile(root, 'src/installed-import.ts', "import { parseFixtureToken } from 'fixture-tokenlib';\nexport function callFixtureToken() { return parseFixtureToken('test'); }\n");
    setFile(root, 'src/token.ts', 'export function parseFixtureToken(token: string) { return token; }\n');
    setFile(root, 'Cargo.toml', '[workspace]\nmembers = ["crates/*"]\nresolver = "2"\n');
    setFile(root, 'crates/demo/Cargo.toml', '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n');
    setFile(root, 'crates/demo/src/lib.rs', 'pub fn fixture_crate() -> usize { 1 }\n');
  }
  git('add', '--all');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Public control fixture');
  const commit = git('rev-parse', 'HEAD');
  run(cli, ['base', 'build', '--repo', repo], builder);
  const repoDir = join(store, repo);
  const generation = readFileSync(join(repoDir, 'newest'), 'utf8').trim();
  const baseDb = join(repoDir, 'bases', generation, 'codegraph.db');
  const shared = arm('public-control', true);
  run(cli, initArgs, shared);
  const read = (sql, ...args) => {
    const attached = DatabaseConnection.openShared(database(shared), baseDb);
    try { return attached.getDb().prepare(sql).all(...args); } finally { attached.close(); }
  };
  const revisions = () => read("SELECT id FROM nodes WHERE name IN ('save','onSaved') AND kind IN ('function','method') ORDER BY id").map(({ id }) => id);
  const synth = () => read(`SELECT e.source,e.target FROM edges e JOIN nodes s ON e.source=s.id JOIN nodes t ON e.target=t.id
     WHERE s.name='save' AND t.name='onSaved' AND json_valid(e.metadata)
     AND json_extract(e.metadata,'$.registeredAt') LIKE 'src/wiring.ts:%'`);
  const endpoints = revisions();
  assert.equal(endpoints.length, 2, 'UNKNOWN: public registration endpoints were not indexed');
  assert.equal(synth().length, 1, 'UNKNOWN: public registration does not synthesize an edge through the third file');
  assert(hit(run(cli, queries('oldMarker'), shared), 'oldMarker'));
  // Base resolver inputs are checked on an unchanged checkout.
  const refusal = fixture === 'full' ? arm('public-refusal-control', true) : null;
  if (refusal) checkInstalledInputRefusal(ctx, refusal, git, generation, commit);
  const marker = join(root, 'src/marker.ts');
  const stat = statSync(marker, { bigint: true });
  const stamp = join(scratch, 'same-stat-stamp');
  run('cp', ['-p', '--', marker, stamp], shared);
  const stock = ctx.stockCli && arm('public-stock-control');
  if (stock) run(ctx.stockCli, initArgs, stock);
  setFile(root, 'src/marker.ts', readFileSync(marker, 'utf8').replace('oldMarker', 'newMarker'));
  run('touch', ['-r', stamp, '--', marker], shared);
  const edited = statSync(marker, { bigint: true });
  assert.equal(edited.size, stat.size);
  assert.equal(edited.mtimeNs, stat.mtimeNs);
  assert(hit(run(cli, queries('oldMarker'), shared), 'oldMarker'), 'stale read control did not see the last graph');
  if (stock) {
    run(ctx.stockCli, ['sync'], stock);
    assert(hit(run(ctx.stockCli, queries('oldMarker'), stock), 'oldMarker'), 'stock same-stat control did not retain oldMarker');
  }
  const trace = fixture === 'full' ? phaseDir(ctx, 'registration-overlay') : null;
  const timedShared = trace ? { ...shared, env: { ...shared.env, CODEGRAPH_SHARED_PHASE_SNAPSHOTS: trace } } : shared;
  git('rm', 'src/removed.ts');
  rmSync(join(root, 'src/gone.ts'));
  setFile(root, 'forced/hidden.ts', 'export function forcedMarker() { return 3; }\n');
  setFile(root, 'src/new.ts', 'export function untrackedMarker() { return 4; }\n');
  setFile(root, 'src/wiring.ts', readFileSync(join(root, 'src/wiring.ts'), 'utf8').replace("'saved'", "'other'"));
  if (fixture === 'full') {
    const oldRead = DatabaseConnection.openShared(database(shared), baseDb);
    const oldMarker = () => oldRead.getDb().prepare("SELECT count(*) AS n FROM nodes WHERE name='oldMarker'").get().n;
    try {
      assert.equal(oldMarker(), 1, 'UNKNOWN: old reader did not pin the previous graph');
      await checkPublication(ctx, shared, 'overlay', ['sync'], {
        whilePaused: () => {
          assert(hit(run(cli, queries('oldMarker'), shared), 'oldMarker'), 'reader saw unpublished overlay');
        },
      });
      run(cli, ['sync'], timedShared);
      assert.equal(oldMarker(), 1, 'already-open reader changed graph after publication');
    } finally {
      oldRead.close();
    }
  } else run(cli, ['sync'], timedShared);
  assert.deepEqual(revisions(), endpoints, 'third-file control changed an endpoint ID');
  assert.equal(synth().length, 0, 'third-file registration left its obsolete edge visible');
  for (const name of ['newMarker', 'forcedMarker', 'untrackedMarker']) assert(hit(run(cli, queries(name), shared), name));
  for (const name of ['oldMarker', 'removedMarker', 'goneMarker']) assert(!hit(run(cli, queries(name), shared), name));
  const fresh = arm('public-control-fresh');
  const oracleTrace = trace && join(scratch, 'registration-fresh-phases');
  ctx.init(fresh, 'public-control-fresh', false, oracleTrace);
  if (trace) comparePhaseSnapshots(oracleTrace, trace);
  // By default the oracle is a fresh index of the checkout as it is when parity
  // is asked. project_metadata records git state as well as files: after
  // `git sparse-checkout set` and `disable`, indexed_sparse_checkout hashes the
  // patterns and switches git leaves behind, so an index built before those
  // steps answers for a checkout that no longer exists.
  let oracles = 0;
  const freshNow = () => {
    const target = arm(`public-control-fresh-${++oracles}`);
    run(cli, initArgs, target);
    return database(target);
  };
  function parity(label, oracleDb = freshNow(), overlayArm = shared, baseOnlySearch = false) {
    const a = new DatabaseSync(oracleDb, { readOnly: true });
    const b = DatabaseConnection.openShared(database(overlayArm), baseDb);
    try {
      const rows = compareRows(a, b.getDb(), 'temp', label, {
        published: true, requireSearchPopulation: baseOnlySearch ? 'verify-empty' : true, baseOnlySearch,
      });
      console.log(`c-r2 ${label}: ${JSON.stringify(rows)}`);
    } finally { b.close(); a.close(); }
  }
  parity('public visibility and same-stat edit', database(fresh));
  git('branch', '-m', 'renamed-public-control');
  run(cli, ['sync'], shared);
  parity('branch rename');
  git('sparse-checkout', 'set', '--cone', 'src');
  run(cli, ['sync'], shared);
  assert(!hit(run(cli, queries('sparseMarker'), shared), 'sparseMarker'), 'sparse exclusion left a symbol visible');
  parity('sparse exclusion');
  git('sparse-checkout', 'disable');
  run(cli, ['sync'], shared);
  parity('reverted sparse exclusion');

  if (fixture === 'full') {
    await resolverRace(ctx, shared, 'text', 'src/wiring.ts', () => {
      const wiring = readFileSync(join(root, 'src/wiring.ts'), 'utf8');
      setFile(root, 'src/wiring.ts', wiring.replace("'other'", "'saved'"));
      return () => setFile(root, 'src/wiring.ts', wiring);
    });
    await resolverRace(ctx, shared, 'exists', 'src/package.json', () => {
      setFile(root, 'src/package.json', '{"name":"temporary-probe"}');
      return () => rmSync(join(root, 'src/package.json'));
    });
    await resolverRace(ctx, shared, 'directory', 'crates', () => {
      const temp = join(root, 'crates', 'temporary-probe');
      setFile(root, 'crates/temporary-probe/Cargo.toml', '[package]\nname = "temporary_probe"\nversion = "0.1.0"\n');
      return () => rmSync(temp, { recursive: true });
    });
  }
  setFile(root, 'tsconfig.json', alias('src/two'));
  const aliasDestination = () => read(`SELECT t.file_path AS path FROM edges e
     JOIN nodes s ON s.id=e.source JOIN nodes t ON t.id=e.target
     WHERE s.name='callAlias' AND t.name='aliasTarget' AND e.kind='calls'`).map(row => row.path);
  run(cli, ['sync'], shared);
  assert.deepEqual(aliasDestination(), ['src/two.ts'], 'config-only retargeting did not change the target');
  const configOracle = arm('public-config-fresh');
  run(cli, initArgs, configOracle);
  parity('config-only retargeting', database(configOracle));
  setFile(root, 'tsconfig.json', alias('src/one'));
  setFile(root, 'src/competitor.ts', 'export function unknownFixtureRef() { return 5; }\n');
  if (fixture === 'full') {
    await interruptDirtyOverlay(ctx, shared, baseDb);
  } else run(cli, ['sync'], shared);
  const competitor = arm('public-competitor-fresh');
  run(cli, initArgs, competitor);
  parity('added name competitor', database(competitor));
  rmSync(join(root, 'src/competitor.ts'));
  run(cli, ['sync'], shared);
  assert.deepEqual(aliasDestination(), ['src/one.ts'], 'config-only revert did not restore the target');
  parity('reverted name competitor');

  const clone = join(scratch, 'independent-control-clone');
  run('git', ['clone', '--no-local', '--', root, clone], builder);
  run('git', ['remote', 'set-url', 'origin', `https://${repo}.git`], { ...builder, cwd: clone });
  const cloneArm = { ...arm('independent-control', true), cwd: clone };
  run(cli, initArgs, cloneArm);
  const linked = join(scratch, 'linked-control-worktree');
  git('worktree', 'add', '--detach', linked, commit);
  const linkedArm = { ...arm('linked-control', true), cwd: linked };
  run(cli, initArgs, linkedArm);
  compareStreams(run(cli, queries('oldMarker'), cloneArm), run(cli, queries('oldMarker'), linkedArm), 'clone and worktree queries differ');
  const withoutBase = join(scratch, 'missing-base-commit-clone');
  const shallow = { ...arm('shallow-control', true), cwd: withoutBase };
  const donor = { ...linkedArm, cwd: linked };
  setFile(linked, 'src/new-commit.ts', 'export function shallowMarker() { return 6; }\n');
  run('git', ['add', 'src/new-commit.ts'], donor);
  run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-m', 'Public shallow child fixture'], donor);
  run('git', ['init', withoutBase], builder);
  run('git', ['fetch', '--depth=1', `file://${linked}`, 'HEAD'], shallow);
  run('git', ['checkout', '--detach', 'FETCH_HEAD'], shallow);
  run('git', ['remote', 'add', 'origin', `https://${repo}.git`], shallow);
  const objectCheck = () => run('git', ['cat-file', '-e', `${commit}^{commit}`], shallow, { permitFailure: true }).status;
  assert.notEqual(objectCheck(), 0, 'UNKNOWN: shallow clone already holds the base commit');
  run(cli, initArgs, shallow);
  assert.notEqual(objectCheck(), 0, 'shared init fetched the base commit into the shallow clone');
  assert(hit(run(cli, queries('oldMarker'), shallow), 'oldMarker'));
  assert(hit(run(cli, queries('shallowMarker'), shallow), 'shallowMarker'));
  const nested = join(root, 'nested');
  run('git', ['clone', '--no-local', '--', root, nested], builder);
  run('git', ['remote', 'set-url', 'origin', `https://${repo}.git`], { ...builder, cwd: nested });
  const absent = run(cli, queries('newMarker'), { ...shared, cwd: nested }, { permitFailure: true });
  assert(!hit(absent, 'newMarker'), 'unindexed nested clone borrowed parent overlay');
  console.log('c-r2 public discovery, same-stat, config, competitor, synthesis and root-isolation controls passed');
  if (fixture === 'full') {
    const generationDir = dirname(baseDb);
    const absentDir = `${generationDir}.offline`;
    renameSync(generationDir, absentDir);
    try {
      const afterLoss = run(cli, queries('newMarker'), shared, { permitFailure: true });
      assert.notEqual(afterLoss.status, 0, 'orphaned overlay continued to answer without its generation');
    } finally { renameSync(absentDir, generationDir); }
    assert(hit(run(cli, queries('newMarker'), shared), 'newMarker'), 'restored generation did not recover the overlay');
    // The branch-rename control changed the local default ref. The builder
    // can still resolve the original fixture commit through its remote ref.
    git('update-ref', `refs/remotes/origin/${branch}`, commit);
    const rebuiltBase = await runLifecycleControls(ctx, builder, store, repo);
    assert(rebuiltBase, 'UNKNOWN: lifecycle controls produced no independent base');
    // The lifecycle retry built the original tree again in a separate store.
    parity('installed resolver input refusal recovery', rebuiltBase, refusal, true);
    console.log('c-r2 installed resolver input: persisted refusal cleared on a clean sync and rows matched fresh');
  }
}

function checkInstalledInputRefusal(ctx, target, git, generation, commit) {
  const { cli, run } = ctx;
  const installed = 'node_modules/fixture-tokenlib';
  const path = 'src/installed-import.ts';
  run(cli, initArgs, target);
  const query = queries('oldMarker');
  assert(hit(run(cli, query, target), 'oldMarker', 'src/marker.ts'), 'UNKNOWN: refusal control could not read the initial overlay');

  setFile(target.cwd, `${installed}/package.json`, '{"name":"fixture-tokenlib","version":"1.0.0","main":"index.js"}\n');
  setFile(target.cwd, `${installed}/index.js`, 'exports.parseFixtureToken = token => token;\n');
  assert.equal(git('status', '--porcelain=v1', '--untracked-files=all'), '', 'Git reported the installed resolver input as a checkout change');

  const refuse = (args) => {
    const { status, stdout, stderr } = run(cli, args, target, { permitFailure: true });
    const output = `${stdout}${stderr}`;
    installedRefusal.assert(status === 1, { path }, `expected ${args[0]} to refuse the installed resolver input: ${output}`);
    return stdout;
  };
  const assertReadRefuses = () => {
    installedRefusal.assert(refuse(query).length === 0, { path }, 'refused query returned graph output');
  };
  const overlay = database(target);
  const reader = new DatabaseSync(overlay, { readOnly: true });
  const marker = `${overlay}.refusal`;
  let reason;
  try {
    // A real read transaction prevents the writer from storing the refusal in SQLite.
    reader.exec('BEGIN');
    assert.equal(reader.prepare("SELECT value FROM project_metadata WHERE key='shared_differences'").get()?.value, '0');
    refuse(['sync']);
    assertReadRefuses();
    const persisted = JSON.parse(run(cli, ['status', '--json'], target).stdout);
    installedRefusal.assert(persisted.state === 'needs-rebase' && persisted.initialized === false, { path },
      'installed resolver input did not leave the checkout in needs-rebase');
    reason = persisted.refusal;
    installedRefusal.assert(reason === `input derived ${path}`, { path },
      `refusal did not name the installed resolver input: ${reason}`);
  } finally {
    reader.close();
  }
  // The marker must carry the observed concrete reason, even after the input is restored.
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), { generation, head: commit, reason });

  rmSync(join(target.cwd, installed), { recursive: true });
  assertReadRefuses();
  const persisted = JSON.parse(run(cli, ['status', '--json'], target).stdout);
  assert.equal(persisted.state, 'needs-rebase');
  assert.equal(persisted.initialized, false);
  assert.equal(persisted.refusal, reason);

  run(cli, ['sync'], target);
  const recovered = JSON.parse(run(cli, ['status', '--json'], target).stdout);
  assert.equal(recovered.state, 'ready', 'sync did not recover from the persisted refusal');
  assert.equal(recovered.mode, 'shared');
  assert.equal(recovered.initialized, true);
  assert.equal(recovered.generation, generation);
  assert.equal(recovered.differences, 0);
  assert.equal(recovered.refusal, undefined);
  assert(!existsSync(marker), 'successful sync left the refusal marker on disk');
  assert(hit(run(cli, query, target), 'oldMarker', 'src/marker.ts'), 'recovered checkout could not read the overlay');
}

async function interruptDirtyOverlay(ctx, target, baseDb) {
  const { cli, run, DatabaseConnection } = ctx;
  const previous = DatabaseConnection.openShared(database(target), baseDb);
  const pendingName = 'unknownFixtureRef';
  const pendingPath = 'src/competitor.ts';
  const previousNodes = previous.getDb().prepare(`SELECT name FROM nodes
    WHERE (name='newMarker' AND file_path='src/marker.ts') OR (name=? AND file_path=?) ORDER BY name`);
  const assertPreviousReader = (when) => {
    assert.deepEqual(previousNodes.all(pendingName, pendingPath).map(({ name }) => name), ['newMarker'],
      `previous reader changed graph ${when}`);
  };
  const assertFreshReader = (when) => {
    assert(hit(run(cli, queries('newMarker'), target), 'newMarker', 'src/marker.ts'), `fresh reader lost the dirty overlay ${when}`);
    assert(!hit(run(cli, queries(pendingName), target), pendingName, pendingPath), `fresh reader saw the unpublished edit ${when}`);
  };
  try {
    assertPreviousReader('before the dirty sync');
    await checkPublication(ctx, target, 'overlay', ['sync'], {
      label: 'dirty-overlay',
      whilePaused: () => {
        assertPreviousReader('while the dirty sync was paused');
        assertFreshReader('while the dirty sync was paused');
      },
    });
    assertPreviousReader('after the dirty writer was killed');
    assertFreshReader('after the dirty writer was killed');
    run(cli, ['sync'], target);
    assertPreviousReader('after the dirty sync retry published');
    assert(hit(run(cli, queries(pendingName), target), pendingName, pendingPath), 'fresh reader missed the edit after the dirty sync retry');
  } finally {
    previous.close();
  }
}

export function faultEnvironment(kind, ready, release, parameters) {
  return {
    NODE_OPTIONS: `--require ${JSON.stringify(faultPreload)}`,
    CODEGRAPH_HARNESS_FAULT: JSON.stringify({ kind, ready, release, ...parameters }),
  };
}

export async function runFault(ctx, target, kind, args, { label = kind, whilePaused, resume = false, parameters } = {}) {
  const ready = join(ctx.scratch, `${label}.ready`);
  const release = join(ctx.scratch, `${label}.release`);
  const child = spawnCase(ctx, args, target, faultEnvironment(kind, ready, release, parameters), label);
  try {
    await reached(child, ready, label);
    const receipt = JSON.parse(readFileSync(ready, 'utf8'));
    if (kind === 'checkpoint') {
      const result = await child.result;
      assert.equal(receipt.busy, 1);
      assert.notEqual(result.status, 0, 'busy WAL checkpoint published a base');
      return result;
    }
    assert.equal(receipt.pid, child.p.pid, `UNKNOWN: ${label} paused a process other than the release CLI`);
    assert(!child.closed(), `UNKNOWN: ${label} CLI exited before the pause could be checked`);
    whilePaused?.(receipt);
    if (resume) writeFileSync(release, '', { flag: 'wx' });
    else child.p.kill('SIGKILL');
    const result = await child.result;
    if (!resume) assert.equal(result.signal, 'SIGKILL', `${label} did not kill the paused CLI`);
    return result;
  } finally {
    if (!child.closed()) child.p.kill('SIGKILL');
    await child.result;
  }
}

async function checkPublication(ctx, target, kind, args, options) {
  await runFault(ctx, target, kind, args, options);
  const label = options?.label ?? kind;
  console.log(`c-r2 ${label}: ${kind === 'checkpoint' ? 'busy checkpoint refused' : 'writer stopped before publication'}`);
}

async function resolverRace(ctx, target, kind, path, mutate) {
  const before = join(ctx.scratch, `race-${kind}.before`), after = join(ctx.scratch, `race-${kind}.after`);
  const resume = join(ctx.scratch, `race-${kind}.resume`), finish = join(ctx.scratch, `race-${kind}.finish`);
  const trigger = join(target.cwd, 'src', 'race-trigger.ts');
  writeFileSync(trigger, 'export function raceTrigger() { return 1; }\n', { flag: 'wx' });
  let restore;
  const child = spawnCase(ctx, ['sync'], target, {
    CODEGRAPH_SHARED_READ_BARRIER: JSON.stringify({ kind, path, before, after, resume, finish }),
  }, `race-${kind}`);
  try {
    await reached(child, before, `resolver ${kind} probe`);
    restore = mutate();
    writeFileSync(resume, '');
    await reached(child, after, `resolver ${kind} observation`);
    restore();
    restore = undefined;
    writeFileSync(finish, '');
  } catch (error) {
    if (restore) restore();
    if (!child.closed()) child.p.kill('SIGKILL');
    await child.result;
    throw error;
  }
  const result = await child.result;
  const detail = kind === 'directory' ? 'derived .' : `${kind === 'exists' ? 'kind' : 'readText'} ${path}`;
  const changedPath = kind === 'directory' ? '.' : path;
  const output = `${result.stdout}${result.stderr}`;
  resolverRaceRejection.assert(result.status !== 0 && (output.includes(`Resolver input changed during replay: ${changedPath}`) ||
    output.includes(`needs-rebase: input ${detail}`)), { path },
    `c-r2 resolver ${kind} did not report rejection of the changed observation: ${output}`);
  rmSync(trigger);
  ctx.run(ctx.cli, ['sync'], target);
}

async function runLifecycleControls(ctx, builder, store, repo) {
  const { cli, run } = ctx;
  let rebuiltBase;
  for (const kind of ['base-db', 'base-pointer', 'checkpoint']) {
    const stagedStore = `${store}-${kind}`;
    const target = { ...builder, env: { ...builder.env, CODEGRAPH_SHARED_DIR: stagedStore } };
    await checkPublication(ctx, target, kind, ['base', 'build', '--repo', repo]);
    const repoDir = join(stagedStore, repo);
    const newest = join(repoDir, 'newest');
    assert(!existsSync(newest), `${kind} published a partial base`);
    run(cli, ['base', 'build', '--repo', repo], target);
    assert(existsSync(newest), `${kind} could not recover the builder`);
    const generation = readFileSync(newest, 'utf8').trim();
    rebuiltBase = join(repoDir, 'bases', generation, 'codegraph.db');
  }
  const deferred = [
    { control: 'shared watcher overflow', slice: 'T4b' },
  ];
  writeFileSync(join(ctx.scratch, 'deferred-controls.json'), JSON.stringify(deferred, null, 2) + '\n');
  console.log(`c-r2 deferred controls: ${JSON.stringify(deferred)}`);
  return rebuiltBase;
}
