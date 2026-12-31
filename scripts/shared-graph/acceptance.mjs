import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, rmSync, writeFileSync,
  writeSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { defineCheck, expectCheckFailure } from './check-failure.mjs';
import { applyEdits, editableFiles, freshFileDifferenceCensus, transplantPullRequest } from './fixtures.mjs';
import { compareRows } from './rows.mjs';
import { assertEffectiveStatusDifferences } from './status.mjs';

const MiB = 1024 * 1024;
const allocation = defineCheck('acceptance.allocation-budget', 'ALLOCATION_BUDGET');
const parseTrace = defineCheck('acceptance.parse-trace', 'PARSED_FILES');
const olderOverlay = defineCheck('acceptance.older-engine-overlay', 'ALLOCATION_BUDGET');

export function allocationBudget(bytes, base, differences) {
  assert(Number.isSafeInteger(differences) && differences >= 0 && differences <= 100, 'UNKNOWN: c-r1 invalid difference population');
  assert(Number.isSafeInteger(bytes) && bytes > 0 && Number.isSafeInteger(base) && base > 0, 'UNKNOWN: c-r1 missing allocation');
  const limit = differences ? base / 20 : 8 * MiB;
  allocation.assert(bytes <= limit, {}, `c-r1: ${bytes} allocated bytes exceed ${limit} at ${differences} differences`);
}

// c-r1 negative control: the unchanged index directory made 9 MiB larger must
// fail the 0-difference limit. Random bytes keep a compressing file system from
// hiding the plant; the plant is removed before the check goes on.
export function checkPlantedAllocation(stateDir, base, measure) {
  const before = measure(stateDir);
  const planted = join(stateDir, 'c-r1-planted-9MiB.bin');
  const fd = openSync(planted, 'wx');
  try {
    try {
      writeSync(fd, randomBytes(9 * MiB));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    const bytes = measure(stateDir);
    assert(Number.isSafeInteger(bytes) && bytes >= before + 9 * MiB,
      `UNKNOWN: c-r1 planted 9 MiB was not measured in ${stateDir}: ${before} then ${bytes} bytes`);
    expectCheckFailure(() => allocationBudget(bytes, base, 0), 'ALLOCATION_BUDGET', { check: 'acceptance.allocation-budget' });
    return bytes;
  } finally {
    rmSync(planted);
  }
}

export function expectParses(checkout, actual, expected, label) {
  const paths = [...expected].sort();
  const parsed = actual.map(path => path.slice(checkout.length + 1)).sort();
  parseTrace.assert(parsed.length === paths.length && parsed.every((path, i) => path === paths[i]),
    {}, `${label}: expected parser entries ${JSON.stringify(paths)}; got ${JSON.stringify(parsed)}`);
  parseTrace.assert(actual.every(path => path.startsWith(`${checkout}/`)), {}, `${label}: parser-entry path outside checkout`);
}

function editThirty(manifest, checkout) {
  const paths = editableFiles(manifest, checkout).slice(0, 30);
  applyEdits(checkout, paths.slice(0, 29));
  rmSync(join(checkout, paths[29]));
  return new Map(paths.map((file, i) => [file, i < 29 ? 'M' : 'D']));
}

export function checkInitWithSealedBase(ctx, base) {
  const { arm, checkout, init, measure, readShared, setRevision, scratch } = ctx;
  assert(measure, 'UNKNOWN: c-r3 requires a delegated I/O cgroup');
  const unchanged = arm('sealed-unchanged', base.store);
  const zero = init(unchanged, 'sealed-unchanged', true);
  const status = readShared(unchanged);
  assert.equal(status.generation, base.manifest.generation);
  assert.equal(status.differences, 0);
  const differences = editThirty(base.manifest, checkout);
  const target = arm('sealed-thirty', base.store);
  const changed = init(target, 'sealed-thirty', true);
  assert(changed.writes > 0n && changed.device === zero.device, 'UNKNOWN: the exercised 30-difference arm did not validate I/O accounting');
  assert.equal(readShared(target).differences, 30);
  const paths = [...differences].filter(([, type]) => type !== 'D').map(([path]) => path);
  expectCheckFailure(() => expectParses(checkout, changed.paths, [], 'changed trace control'),
    'PARSED_FILES', { check: 'acceptance.parse-trace' });
  expectParses(checkout, changed.paths, paths, '30 differences');
  expectParses(checkout, zero.paths, [], 'unchanged');
  assert(zero.seconds <= 60, 'c-r3: unchanged init exceeded 60 seconds');
  assert(zero.writes <= BigInt(64 * MiB), 'c-r3: unchanged init exceeded 64 MiB of writes');
  writeFileSync(join(scratch, 'sealed-thirty.differences.json'), JSON.stringify([...differences]));
  setRevision(base.manifest.commit);
}

export function checkAllocationAndParsing(ctx, base, zero) {
  const { arm, checkout, scenario, init, setRevision, fixture, allocated, readShared, scratch, measure } = ctx;
  const { manifest, database } = base;
  const size = allocated(database, zero);
  const verifyAllocation = (state, differenceCount, label) => {
    const bytes = allocated(state.indexPath, zero);
    allocationBudget(bytes, size, differenceCount);
    console.log(`c-r1 ${label}: differences=${differenceCount} localAllocated=${bytes} baseAllocated=${size}`);
  };
  const zeroInit = init(zero, 'unchanged', Boolean(measure));
  const zeroStatus = readShared(zero);
  assert.equal(zeroStatus.differences, 0);
  if (fixture === 'full') assert.equal(zeroStatus.generation, manifest.generation);
  if (measure) assert(zeroInit.writes <= BigInt(64 * MiB), 'c-r3: unchanged init exceeded 64 MiB of writes');
  const planted = arm('allocation-control');
  const full = init(planted, 'allocation-control', Boolean(measure));
  assert(full.paths.length > 0, 'UNKNOWN: standalone parser control parsed no files');
  expectCheckFailure(() => expectParses(checkout, full.paths, [], 'full-parse control'),
    'PARSED_FILES', { check: 'acceptance.parse-trace' });
  expectParses(checkout, zeroInit.paths, [], 'unchanged');
  assert(zeroInit.seconds <= 60, 'c-r3: unchanged init exceeded 60 seconds');
  if (fixture === 'full') {
    const controlBytes = allocated(join(checkout, planted.env.CODEGRAPH_DIR), planted);
    expectCheckFailure(() => allocationBudget(controlBytes, size, 0), 'ALLOCATION_BUDGET', { check: 'acceptance.allocation-budget' });
    expectCheckFailure(() => allocationBudget(size, size, 100), 'ALLOCATION_BUDGET', { check: 'acceptance.allocation-budget' });
    if (measure) assert(full.writes > 0n && full.device === zeroInit.device, 'UNKNOWN: fresh control did not validate writeback accounting');
    else console.log('UNKNOWN: c-r3 write bytes not measured in graph mode; run the sealed init check');
  }
  verifyAllocation(zeroStatus, 0, 'unchanged');
  const plantedBytes = checkPlantedAllocation(zeroStatus.indexPath, size, path => allocated(path, zero));
  console.log(`c-r1 planted control: unchanged directory at ${plantedBytes} allocated bytes rejected by the 8 MiB limit`);
  if (fixture !== 'full') return;

  ctx.stage?.('high-fan-in-census');
  const editable = editableFiles(manifest, checkout);
  const declared = new Set(manifest.files.map(({ path }) => path));
  assert(declared.has(scenario.highFanIn), `UNKNOWN: high-fan-in file ${scenario.highFanIn} is not indexed`);
  const baseDb = new DatabaseSync(database, { readOnly: true });
  try {
    const { n } = baseDb.prepare(`SELECT COUNT(DISTINCT src.file_path) AS n FROM nodes dst
      JOIN edges e ON e.target = dst.id AND e.kind = 'imports' JOIN nodes src ON src.id = e.source
      WHERE dst.file_path = ? AND src.file_path <> dst.file_path`).get(scenario.highFanIn);
    assert(n >= 10, `UNKNOWN: high-fan-in fixture ${scenario.highFanIn} has only ${n} indexed importer files`);
  } finally { baseDb.close(); }
  const fixtures = [
    ['thirty', () => editThirty(manifest, checkout)],
    ['hundred', () => {
      const paths = editable.slice(0, 100);
      applyEdits(checkout, paths);
      return new Map(paths.map(file => [file, 'M']));
    }],
    ['high-fan-in', () => {
      applyEdits(checkout, [scenario.highFanIn]);
      return new Map([[scenario.highFanIn, 'M']]);
    }],
    ...scenario.pullRequests.map(pr => [`pr-${pr.number}`, () => {
      transplantPullRequest(pr, checkout, ctx.git, ctx.blob);
      return null;
    }]),
  ];
  for (const [label, mutate] of fixtures) {
    ctx.stage?.(`fixture-${label}`);
    const candidate = arm(`accept-${label}`, base.store);
    const expected = mutate();
    const changed = init(candidate, label, label === 'thirty' && Boolean(measure));
    const status = readShared(candidate);
    const oracle = arm(`oracle-${label}`);
    const oracleDir = join(checkout, oracle.env.CODEGRAPH_DIR);
    try {
      const control = init(oracle, `oracle-${label}`, false);
      const census = freshFileDifferenceCensus(ctx, base, join(oracleDir, 'codegraph.db'), oracle);
      assert(census.effective.size > 0, `UNKNOWN: ${label} enumerated no effective indexed differences`);
      writeFileSync(join(scratch, `${label}.differences.json`), JSON.stringify([...census.effective].sort()));
      for (const [path, kind] of expected ?? []) {
        assert.equal(census.content.get(path), kind, `${label}: fresh index did not show the planned content edit to ${path}`);
      }
      assertEffectiveStatusDifferences(status, census, `${label} status`);
      if (label === 'thirty') {
        assert.deepEqual(census.effective, expected, '30-difference fixture must witness exactly the planned paths');
        const parseable = [...census.effective].filter(([, kind]) => kind !== 'D').map(([file]) => file);
        expectCheckFailure(() => expectParses(checkout, control.paths, parseable, 'parse-all-on-delta control'),
          'PARSED_FILES', { check: 'acceptance.parse-trace' });
        expectParses(checkout, changed.paths, parseable, '30 differences');
      }
      verifyAllocation(status, census.effective.size, label);
    } finally {
      rmSync(oracleDir, { recursive: true, force: true });
    }
    rmSync(status.indexPath, { recursive: true });
    setRevision(manifest.commit, { clean: true });
  }
}

const overlayName = engine => `overlay-${createHash('sha256').update(JSON.stringify(engine)).digest('hex')}.db`;

// The CLI names a checkout overlay by the hash of the base engine. An overlay of
// the previous overlay format is the same engine with the overlay version one lower.
export function olderEngineOverlayName(engine, currentName) {
  assert(engine !== null && typeof engine === 'object' && overlayName(engine) === currentName,
    'UNKNOWN: c-r1 cannot derive the overlay name from the base engine');
  assert(Number.isSafeInteger(engine.overlay) && engine.overlay > 1, 'UNKNOWN: c-r1 base engine has no older overlay format');
  return overlayName({ ...engine, overlay: engine.overlay - 1 });
}

export function assertOlderOverlayRemoved(stateDir, names) {
  const kept = names.filter(name => existsSync(join(stateDir, name)));
  olderOverlay.assert(kept.length === 0, { path: join(stateDir, kept[0] ?? '') },
    `c-r1: the first successful init kept the older engine overlay ${kept.join(', ')} in ${stateDir}`);
}

// c-r1: the first successful init deletes an overlay that an older engine left
// in the checkout state directory. The older overlay is planted under the name
// the previous overlay format would use, before that init starts.
export function checkOlderEngineOverlay(ctx, base) {
  const { arm, checkout, init, readShared } = ctx;
  const donor = arm('older-engine-donor', base.store);
  init(donor, 'older-engine-donor');
  const donorDir = join(checkout, donor.env.CODEGRAPH_DIR);
  const overlays = readdirSync(donorDir).filter(name => /^overlay-[0-9a-f]{64}\.db$/.test(name));
  assert.equal(overlays.length, 1, `UNKNOWN: c-r1 donor init left ${overlays.length} overlay databases, not one`);
  const [current] = overlays;
  const older = olderEngineOverlayName(base.manifest.engine, current);
  const target = arm('older-engine', base.store);
  const stateDir = join(checkout, target.env.CODEGRAPH_DIR);
  mkdirSync(stateDir);
  copyFileSync(join(donorDir, current), join(stateDir, older), constants.COPYFILE_EXCL);
  init(target, 'older-engine');
  const status = readShared(target);
  assert.equal(status.differences, 0, 'UNKNOWN: c-r1 older-engine arm is not at the base commit');
  assert.equal(status.generation, base.manifest.generation, 'UNKNOWN: c-r1 older-engine arm did not select the base');
  assert(existsSync(join(stateDir, current)), `UNKNOWN: c-r1 older-engine init did not write ${current}`);
  const planted = join(donorDir, older);
  copyFileSync(join(donorDir, current), planted, constants.COPYFILE_EXCL);
  try {
    expectCheckFailure(() => assertOlderOverlayRemoved(donorDir, [older]), 'ALLOCATION_BUDGET',
      { check: 'acceptance.older-engine-overlay' });
  } finally {
    rmSync(planted);
  }
  assertOlderOverlayRemoved(stateDir, [older]);
  console.log(`c-r1 older engine overlay: ${older} deleted by the first successful init; kept-overlay control rejected`);
  return { current, older };
}

export function historicalControl(ctx, expectedTo) {
  const { run, arm, setRevision, legacyCli, scratch, checkout, source, env, from } = ctx;
  const legacy = arm('legacy-164');
  const oracle = arm('legacy-164-fresh');
  assert.match(run(legacyCli, ['--version'], legacy).stdout.toString().trim(), /^(?:codegraph(?: version)?\s+)?v?1\.6\.4$/i);
  const donor = join(scratch, 'legacy-donor');
  run('git', ['worktree', 'add', '--detach', donor, from], { cwd: source, env });
  run(legacyCli, ['init', '--yes', '--local-only'], { ...legacy, cwd: donor });
  const oldState = join(donor, legacy.env.CODEGRAPH_DIR);
  assert(existsSync(join(oldState, 'codegraph.db')) && !existsSync(join(oldState, 'codegraph.db-wal')),
    'UNKNOWN: historical donor has no closed database');
  run('cp', ['-a', '--reflink=auto', '--', oldState, join(checkout, legacy.env.CODEGRAPH_DIR)], legacy);
  setRevision(expectedTo);
  run(legacyCli, ['sync'], legacy);
  run(legacyCli, ['init', '--yes', '--local-only'], oracle);
  const db = new DatabaseSync(join(checkout, oracle.env.CODEGRAPH_DIR, 'codegraph.db'), { readOnly: true });
  try {
    db.prepare('ATTACH DATABASE ? AS copied').run(join(checkout, legacy.env.CODEGRAPH_DIR, 'codegraph.db'));
    const fields = 'source,target,kind,line,col';
    const diff = (a, b) => db.prepare(`SELECT * FROM (SELECT ${fields} FROM ${a}.edges EXCEPT SELECT ${fields} FROM ${b}.edges)`).all();
    for (const [table, cols] of [['files', 'path,content_hash'], ['nodes', 'id']]) {
      for (const [a, b] of [['main', 'copied'], ['copied', 'main']]) {
        assert(!db.prepare(`SELECT ${cols} FROM ${a}.${table} EXCEPT SELECT ${cols} FROM ${b}.${table}`).get(),
          `historical fixture diverged in ${table} before edge comparison`);
      }
    }
    const missing = diff('main', 'copied');
    assert.equal(missing.length, 24, 'historical fixture must reproduce 24 fresh-only edges');
    assert.equal(diff('copied', 'main').length, 0);
    assert.equal(db.prepare('SELECT (SELECT count(*) FROM copied.unresolved_refs)-(SELECT count(*) FROM main.unresolved_refs) AS n').get().n, 24);
    const failure = expectCheckFailure(() => compareRows(db, db, 'copied', 'historical control', { only: ['edges'] }),
      'ROW_MISMATCH', { check: 'rows.payload' });
    assert.equal(failure.detail.table, 'edges');
    writeFileSync(join(scratch, 'historical-24-edges.json'), JSON.stringify(missing));
    console.log('c-r2 historical 1.6.4 control: 24 missing edges and 24 extra unresolved references rejected');
  } finally { db.close(); }
}
