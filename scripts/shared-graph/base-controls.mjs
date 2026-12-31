import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { expectParses } from './acceptance.mjs';
import { defineCheck, expectCheckFailure } from './check-failure.mjs';
import { database, faultEnvironment, runFault, same } from './controls.mjs';
import { hasObservedManifestFiles } from './fixtures.mjs';

const day = 24 * 60 * 60 * 1000;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const newest = (repoDir) => readFileSync(join(repoDir, 'newest'), 'utf8').trim();
const publishedSymbol = defineCheck('base-controls.published-symbol', 'MISSING_DEFINITION');
const retainedCall = defineCheck('base-controls.retained-call', 'ROW_MISMATCH');
const publicationSymbol = 'fixturePublished';
const publicationPath = 'src/publication.ts';
const gcArgs = (repo) => ['base', 'gc', '--repo', repo];
const query = (symbol) => ['query', symbol, '--json'];
export const updateArgs = (repo, parent) => ['base', 'update', '--repo', repo, '--parent', parent];

export function publishedBase(result, repoDir, commit, parent) {
  const output = result.stdout.toString().trimEnd();
  assert(output && !output.includes('\n'), 'expected exactly one manifest JSON line from the builder');
  const manifest = JSON.parse(output);
  assert.equal(manifest.commit, commit, 'builder used the wrong commit');
  assert.equal(manifest.parent, parent, 'builder used the wrong parent');
  assert.match(manifest.generation, uuid);
  assert.notEqual(manifest.generation, parent);
  assert.equal(newest(repoDir), manifest.generation);
  const base = installedBase(repoDir, manifest.generation);
  assert.deepEqual(base.manifest, manifest, 'builder returned a different manifest from what it installed');
  return base;
}

function installedBase(repoDir, generation) {
  const dir = join(repoDir, 'bases', generation);
  const file = join(dir, 'codegraph.db');
  const manifest = json(join(dir, 'manifest.json'));
  assert.equal(manifest.generation, generation);
  assert(hasObservedManifestFiles(manifest, file), 'UNKNOWN: installed base has no verified file population');
  assert.deepEqual(readdirSync(dir).sort(), ['codegraph.db', 'lease', 'manifest.json'], 'published base has incomplete contents or journal sidecars');
  assert.equal(statSync(file).mode & 0o777, 0o400);
  const lease = statSync(join(dir, 'lease'));
  assert(lease.isFile() && lease.size === 0, 'published lease is not an empty file');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  } finally { db.close(); }
  return { dir, database: file, manifest };
}

export function updateWriteBytes(result) {
  const records = result.stderr.toString().split('\n').filter(line => line.startsWith('{"write_bytes":'));
  assert.equal(records.length, 1, 'UNKNOWN: missing or duplicate update write_bytes record');
  const { write_bytes: bytes } = JSON.parse(records[0]);
  assert(bytes === null || (Number.isSafeInteger(bytes) && bytes >= 0), 'invalid update write_bytes');
  return bytes;
}

function checkGenerations(repoDir, generation, ...others) {
  assert.equal(newest(repoDir), generation);
  const entries = readdirSync(join(repoDir, 'bases')).filter(name => !name.startsWith('.building-'));
  assert.deepEqual(entries.sort(), [generation, ...others].sort());
}

function pidPaths(pid) {
  const descriptors = `/proc/${pid}/fd`;
  return readdirSync(descriptors).flatMap(fd => {
    try { return [readlinkSync(join(descriptors, fd))]; }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  });
}

function flockStatus(ctx, target, lease) {
  assert(statSync(lease).isFile(), 'UNKNOWN: exclusive flock would create a replacement lease');
  return ctx.run('flock', ['-xn', '-E', '73', lease, 'true'], target, { permitFailure: true }).status;
}

function registrations(repoDir) {
  const dir = join(repoDir, 'overlays');
  return readdirSync(dir).filter(name => name.endsWith('.json')).map(name => json(join(dir, name)));
}

function registrationFile(repoDir, checkout) {
  return join(repoDir, 'overlays', `${createHash('sha256').update(checkout).digest('hex')}.json`);
}

function hasHit(result, symbol, file) {
  assert.equal(result.status, 0);
  assert(JSON.parse(result.stdout).some(({ node }) => node.name === symbol && node.filePath === file),
    `UNKNOWN: ${symbol} is absent from ${file}`);
}

export function pausedBaseRead(ctx, reader, base, args, label, check) {
  const lease = join(base.dir, 'lease');
  const overlay = database(reader);
  assert.equal(flockStatus(ctx, reader, lease), 0, 'exclusive flock must succeed before the read');
  return runFault(ctx, reader, 'lease-before-open', args, {
    label, resume: true, parameters: { overlay, base: base.database },
    whilePaused({ pid, base: openedBase, overlay: openedOverlay }) {
      assert.equal(openedBase, base.database);
      assert.equal(openedOverlay, overlay);
      const open = pidPaths(pid);
      assert(open.includes(overlay), 'paused CLI has not opened the expected overlay');
      assert(open.includes(lease), 'paused CLI has no descriptor for the expected generation lease');
      assert(!open.includes(base.database), 'paused CLI opened the base before the barrier');
      assert.equal(flockStatus(ctx, reader, lease), 73, 'paused CLI did not lock its base');
      check?.(lease);
    },
  });
}

export async function runLeaseProbe(ctx) {
  const base = ctx.buildBase(ctx.from, 'lease-probe');
  const reader = ctx.arm('lease-probe', base.store);
  ctx.init(reader, 'lease-probe');
  const args = query('fixtureAnchor');
  const read = await pausedBaseRead(ctx, reader, base, args, 'lease-probe');
  hasHit(read, 'fixtureAnchor', 'src/core.ts');
  assert.equal(flockStatus(ctx, reader, join(base.dir, 'lease')), 0, 'read did not release the base lease');
  console.log('Lease preload: release CLI held the expected exclusive-conflicting lease before the first base open, then answered and released it');
}

async function checkCollector(ctx, reader, collector, oldest, recent, current, oracle) {
  const { cli, run, repo, scratch } = ctx;
  const { repoDir } = current;
  const oldId = oldest.manifest.generation, recentId = recent.manifest.generation, newId = current.manifest.generation;
  const oldRegistration = registrationFile(repoDir, reader.cwd);
  assert.equal(json(oldRegistration).generation, oldId);
  unlinkSync(oldRegistration);
  const recentRegistration = registrationFile(repoDir, recent.checkout);
  const entry = json(recentRegistration);
  assert.equal(entry.generation, recentId);
  assert.equal(entry.checkout, recent.checkout);
  assert(Date.now() - entry.lastCommand < 7 * day, 'recent registration is expired');
  checkGenerations(repoDir, newId, oldId, recentId);

  const lease = join(oldest.dir, 'lease');
  const recentLease = join(recent.dir, 'lease');
  const args = query('fixtureAnchor');
  const expected = run(cli, args, oracle);
  hasHit(expected, 'fixtureAnchor', 'src/core.ts');
  const backup = join(scratch, 'oldest-generation-backup');
  cpSync(oldest.dir, backup, { recursive: true, errorOnExist: true, force: false });
  const collect = (target = collector) => run(cli, gcArgs(repo), target);
  for (const bypassLease of [true, false]) {
    const label = bypassLease ? 'collector-lease-check-off' : 'collector-lease-check-on';
    const read = await pausedBaseRead(ctx, reader, oldest, args, label, (heldLease) => {
      assert.equal(flockStatus(ctx, collector, recentLease), 0, 'paused CLI locked the wrong base as well');
      assert(!registrations(repoDir).some(record => record.generation === oldId), 'old generation still has a registration');
      if (bypassLease) {
        const ready = join(scratch, `${label}-gc.ready`);
        collect({ ...collector, env: { ...collector.env, ...faultEnvironment('gc-ignore-lease', ready, undefined, { lease: heldLease }) } });
        assert.equal(json(ready).lease, heldLease, 'UNKNOWN: collector control did not bypass the expected lease');
        checkGenerations(repoDir, newId, recentId);
      } else {
        collect();
        checkGenerations(repoDir, newId, oldId, recentId);
      }
    });
    if (bypassLease) {
      assert.notEqual(read.status, 0, 'lease-check-off collector left the paused base readable');
      assert.equal(read.stdout.length, 0, 'lease-check-off read returned graph output');
      const stderr = read.stderr.toString();
      const baseUri = `${pathToFileURL(oldest.database).href}?`;
      assert(stderr.split('\n').some(line => line.includes(baseUri) && /\bSQLITE_CANTOPEN\b/.test(line)),
        `lease-check-off read did not report a failed SQLite open of ${baseUri}\n${stderr}`);
      cpSync(backup, oldest.dir, { recursive: true, errorOnExist: true, force: false });
      console.log('c-r5 control: bypassing the oldest lease let the collector remove it and the first SQLite open failed');
    } else {
      assert(same(expected, read), 'resumed read differed from the fresh oracle');
      assert.equal(flockStatus(ctx, collector, lease), 0, 'exclusive flock must succeed once the read exits');
    }
  }

  // A successful read refreshes its registration. Remove it to isolate lease expiry.
  assert.equal(json(oldRegistration).generation, oldId);
  unlinkSync(oldRegistration);
  collect();
  checkGenerations(repoDir, newId, recentId);
  writeFileSync(recentRegistration, JSON.stringify({ ...entry, lastCommand: Date.now() - 7 * day - 60_000 }));
  collect();
  checkGenerations(repoDir, newId);
  console.log('c-r5: the real collector preserved the live lease, recent registration and newest; collected the old base after close and the recent base after expiry');
}

function checkPublishedSymbol(file, label) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    const definition = db.prepare('SELECT 1 FROM nodes WHERE name = ? AND file_path = ?').get(publicationSymbol, publicationPath);
    publishedSymbol.assert(definition, { subject: publicationSymbol, path: publicationPath },
      `${label}: missing ${publicationSymbol} in ${publicationPath}`);
  } finally { db.close(); }
}

function prepareUpdateArm(ctx, parent, label) {
  const parentId = parent.manifest.generation;
  const store = join(ctx.scratch, `${label}-store`);
  const repoDir = join(store, ctx.repo);
  const bases = join(repoDir, 'bases');
  const copiedParent = join(bases, parentId);
  const target = { ...ctx.arm(label, store), cwd: ctx.source };
  mkdirSync(bases, { recursive: true });
  cpSync(parent.dir, copiedParent, { recursive: true, errorOnExist: true, force: false });
  writeFileSync(join(repoDir, 'newest'), `${parentId}\n`, { flag: 'wx' });
  return { store, repoDir, parentDb: join(copiedParent, 'codegraph.db'), target, attempt: randomUUID() };
}

function readParentGraph(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    const witness = db.prepare(`SELECT n.id AS leaf, f.node_count AS nodes
      FROM nodes n JOIN files f ON f.path = n.file_path
      WHERE n.name = 'fixtureLeaf' AND f.path = 'src/core.ts'`).get();
    assert(witness?.leaf && witness.nodes > 0, 'UNKNOWN: parent is missing the retained fixture graph');
    return witness;
  } finally { db.close(); }
}

function checkRetainedCall(file, label, control = false) {
  const db = new DatabaseSync(file, { readOnly: true });
  const missing = `${label}: missing the retained fixtureAnchor call to fixtureLeaf in src/core.ts`;
  const detail = { table: 'edges', path: 'src/core.ts' };
  const call = () => db.prepare(`SELECT e.id FROM edges e
    JOIN main.nodes caller ON caller.id = e.source
    JOIN main.nodes callee ON callee.id = e.target
    WHERE e.kind = 'calls' AND caller.name = 'fixtureAnchor' AND callee.name = 'fixtureLeaf'
      AND caller.file_path = 'src/core.ts' AND callee.file_path = 'src/core.ts'`).get();
  try {
    const edge = call();
    retainedCall.assert(edge && Number.isSafeInteger(edge.id), detail, missing);
    if (control) {
      db.exec(`CREATE TEMP VIEW edges AS SELECT * FROM main.edges WHERE id <> ${edge.id}`);
      const failure = expectCheckFailure(() => retainedCall.assert(call(), detail, missing),
        'ROW_MISMATCH', { check: 'base-controls.retained-call' });
      assert.deepEqual(failure.detail, detail);
      console.log(`c-r2 ${label}: omitting the retained call failed the retry witness`);
    }
  } finally { db.close(); }
}

function checkEarlyReach(kind, repoDir, source, parentDb, parentGraph, { pid, stage, ...reached }) {
  const bases = join(repoDir, 'bases');
  const stages = readdirSync(bases).filter(name => /^\.building-[a-zA-Z0-9]{6}$/.test(name));
  assert.equal(stages.length, 1, `UNKNOWN: ${kind} has no unique private stage`);
  assert.equal(stage, join(bases, stages[0]), `UNKNOWN: ${kind} reached a different stage`);
  const expected = {
    'update-snapshot': { file: 'src/publication.ts', bytes: statSync(join(source, 'src/publication.ts')).size },
    'update-extraction-reuse': { file: 'src/core.ts', nodes: parentGraph.nodes, parent: parentDb },
    'update-resolution': { file: 'src/core.ts', reference: 'fixtureLeaf', target: parentGraph.leaf },
  };
  assert.deepEqual(reached, { phase: kind, ...expected[kind] }, `UNKNOWN: ${kind} receipt did not show the fixture work`);
  console.log(`c-r2 reached ${kind}: ${JSON.stringify({ pid, stage, ...reached })}`);
}

async function checkBusyUpdate(ctx, parent) {
  const label = 'update-checkpoint-busy';
  const parentId = parent.manifest.generation;
  const { repoDir, parentDb, target, attempt } = prepareUpdateArm(ctx, parent, label);
  const before = readParentGraph(parentDb);
  const args = [...updateArgs(ctx.repo, parentId), '--generation', attempt];
  const result = await runFault(ctx, target, 'checkpoint', args, { label, parameters: { repoDir } });
  assert.equal(result.status, 1, 'busy checkpoint did not return the update failure status');
  assert.equal(result.stdout.length, 0, 'busy checkpoint returned a published manifest');
  assert.match(result.stderr.toString(), /Base update failed: Could not seal base in rollback-journal mode/);
  const receipt = json(join(ctx.scratch, `${label}.ready`));
  assert.equal(receipt.busy, 1);
  const stage = dirname(receipt.file);
  assert.match(basename(stage), /^\.building-[a-zA-Z0-9]{6}$/);
  assert.equal(receipt.file, join(repoDir, 'bases', basename(stage), 'codegraph.db'));
  checkGenerations(repoDir, parentId);
  assert.deepEqual(readParentGraph(parentDb), before);
  console.log(`c-r2 ${label}: ${JSON.stringify(receipt)}; refused update; ${attempt} was not published; parent ${parentId} remained readable`);
}

async function checkInterruptedUpdates(ctx, parent, targetCommit) {
  const { cli, run, repo, source, dist } = ctx;
  const parentId = parent.manifest.generation;
  for (const [kind, generationVisible, pointerVisible, early] of [
    ['update-snapshot', false, false, true],
    ['update-extraction-reuse', false, false, true],
    ['update-resolution', false, false, true],
    ['update-stage-db', false, false],
    ['update-checkpoint', false, false],
    ['update-db-fsync', false, false],
    ['update-manifest', false, false],
    ['update-lease', false, false],
    ['update-generation', false, false],
    ['update-generation-installed', true, false],
    ['update-pointer', true, false],
    ['update-pointer-installed', true, true],
  ]) {
    const { store, repoDir, parentDb, target, attempt } = prepareUpdateArm(ctx, parent, kind);
    const before = early && readParentGraph(parentDb);
    const args = updateArgs(repo, parentId);
    const checkStore = () => {
      const pointer = pointerVisible ? attempt : parentId;
      const others = generationVisible ? [pointerVisible ? parentId : attempt] : [];
      checkGenerations(repoDir, pointer, ...others);
      assert.equal(installedBase(repoDir, parentId).manifest.commit, parent.manifest.commit);
      if (early) assert.deepEqual(readParentGraph(parentDb), before);
      if (generationVisible) {
        const { manifest, database: file } = installedBase(repoDir, attempt);
        assert.equal(manifest.commit, targetCommit);
        assert.equal(manifest.parent, parentId);
        checkPublishedSymbol(file, 'visible generation');
        checkRetainedCall(file, 'visible generation');
      }
    };
    await runFault(ctx, target, kind, [...args, '--generation', attempt], {
      parameters: { repoDir, dist },
      whilePaused(receipt) {
        checkStore();
        if (early) checkEarlyReach(kind, repoDir, source, parentDb, before, receipt);
      },
    });
    checkStore();
    const result = run(cli, args, target);
    const bytes = updateWriteBytes(result);
    const retry = publishedBase(result, repoDir, targetCommit, parentId);
    assert.notEqual(retry.manifest.generation, attempt, 'retry reused the killed builder’s generation');
    const control = `${kind} parent control`;
    const failure = expectCheckFailure(() => checkPublishedSymbol(parentDb, control),
      'MISSING_DEFINITION', { check: 'base-controls.published-symbol' });
    assert.deepEqual(failure.detail, { subject: publicationSymbol, path: publicationPath });
    checkPublishedSymbol(retry.database, `${kind} retry base`);
    checkRetainedCall(retry.database, `${kind} retry base`, kind === 'update-snapshot');
    const reader = { ...ctx.arm(`${kind}-read`, store), cwd: source };
    const initialized = ctx.init(reader, `${kind}-read`);
    expectParses(source, initialized.paths, [], `${kind} read arm`);
    const status = ctx.readShared(reader);
    assert.equal(status.generation, retry.manifest.generation);
    assert.equal(status.differences, 0, `${kind} read arm can hide a base discrepancy with an overlay`);
    hasHit(run(cli, query(publicationSymbol), reader), publicationSymbol, publicationPath);
    console.log(`c-r2 retry symbol control ${kind}: parent rejected for missing symbol, retry base supplied it before reader init`);
    console.log(`c-r2 ${kind}: SIGKILL; store remained readable; retry published ${retry.manifest.generation}; write_bytes=${bytes ?? 'UNKNOWN'}`);
  }
}

export async function runBaseControls(ctx) {
  const { scratch, source, checkout, from, cli, run, repo, configure } = ctx;
  const store = join(scratch, 'collector-store');
  const repoDir = join(store, repo);
  const builder = { ...ctx.arm('collector-builder', store), cwd: source };
  const collector = ctx.arm('collector-without-source');
  configure(collector.env, store, repo);
  collector.env.CODEGRAPH_SHARED_DIR = store;
  const git = (...args) => run('git', ['-c', 'core.hooksPath=/dev/null', ...args], builder).stdout.toString().trim();
  const build = (commit) => ({ repoDir, ...publishedBase(run(cli, ['base', 'build', '--repo', repo, '--commit', commit], builder), repoDir, commit, null) });
  function addSource(file, text) {
    writeFileSync(join(source, file), `${text}\n`, { flag: 'wx' });
    git('add', '--', file);
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', `Add ${file}`);
    return git('rev-parse', 'HEAD');
  }

  const mid = addSource('src/middle.ts', 'export const fixtureMiddle = 1;');
  const oldest = build(from);
  const reader = ctx.arm('collector-oldest', store);
  const oracle = ctx.arm('collector-oldest-fresh');
  ctx.init(oracle, 'collector-oldest-fresh');
  ctx.init(reader, 'collector-oldest');
  assert.equal(reader.cwd, checkout);

  const recent = build(mid);
  recent.checkout = join(scratch, 'collector-recent-checkout');
  git('worktree', 'add', '--detach', recent.checkout, mid);
  ctx.init({ ...ctx.arm('collector-recent', store), cwd: recent.checkout }, 'collector-recent');

  const current = build(addSource('src/newest.ts', 'export const fixtureNewest = 2;'));
  await checkCollector(ctx, reader, collector, oldest, recent, current, oracle);
  const tip = addSource(publicationPath, `export function ${publicationSymbol}() { return 3; }`);
  await checkInterruptedUpdates(ctx, current, tip);
  await checkBusyUpdate(ctx, current);
}
