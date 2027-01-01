import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants, cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { defineCheck, expectCheckFailure, isCheckFailure } from './check-failure.mjs';
import { applyMergeEdit, editSizes, editsPerSize, indexedEdit, trialsPerEdit } from './edit-sample.mjs';
import { applyEdits, editableFiles, fileDifferences, freshFileDifferenceCensus } from './fixtures.mjs';
import { compareRows } from './rows.mjs';
import { assertEffectiveStatusDifferences } from './status.mjs';
import { runWithDelay } from './timed-control.mjs';
import { syncRecordLedger } from './timed-run-gate.mjs';

const init = ['init', '--yes', '--local-only'];
const preload = fileURLToPath(new URL('./stock-profile.cjs', import.meta.url));
const syncTiming = defineCheck('performance.sync-budget', 'SYNC_BUDGET');
// Ruling 191a: a timed shared sync is judged by the record it wrote, not by its time alone.
const syncRecords = defineCheck('performance.sync-record', 'SYNC_BUDGET');
const withEnv = (target, env) => ({ ...target, env: { ...target.env, ...env } });

function median(samples, count = trialsPerEdit) {
  assert(Number.isSafeInteger(count) && count > 0, 'UNKNOWN: c-r9 sync timing requires a positive sample count');
  assert.equal(samples.length, count, 'UNKNOWN: c-r9 timing sample count differs');
  assert(samples.every(value => Number.isFinite(value) && value > 0), 'UNKNOWN: invalid sync timing');
  const ordered = samples.toSorted((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
}

export function syncBudget(stock, shared, count = trialsPerEdit) {
  const stockMedian = median(stock, count);
  const sharedMedian = median(shared, count);
  syncTiming.assert(sharedMedian <= stockMedian, {}, `c-r9: shared median ${sharedMedian}s exceeds stock ${stockMedian}s`);
  return { stockMedian, sharedMedian };
}

export function observeBaseReferenceCapacity(db) {
  const hasTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
  assert(hasTable.get('raw_reference_file_counts'), 'UNKNOWN: sealed raw reference population is not available');
  const raw = db.prepare('SELECT sum(population) AS n FROM raw_reference_file_counts').get().n;
  assert(Number.isSafeInteger(raw) && raw > 0, 'UNKNOWN: sealed raw reference population is empty or invalid');
  if (!hasTable.get('reference_group')) return { raw, groups: null, groupReferences: null };
  const { groups, groupReferences } = db.prepare(
    'SELECT count(*) AS groups, coalesce(sum(population), 0) AS groupReferences FROM reference_group').get();
  assert(Number.isSafeInteger(groupReferences) && groupReferences >= 0, 'UNKNOWN: invalid sealed group population');
  assert(groupReferences <= raw, 'sealed group population exceeds raw reference population');
  return { raw, groups, groupReferences };
}

export function assertObservedReuse(phases, label) {
  const counters = phases.filter(({ phase }) => phase === 'reference-replay');
  const [record] = counters;
  assert.equal(counters.length, 1, `UNKNOWN: ${label} reference replay counters missing or ambiguous`);
  const { reused, invalidated, resolved } = record;
  assert([reused, invalidated, resolved].every(value => Number.isSafeInteger(value) && value >= 0),
    `UNKNOWN: ${label} reference replay counters are malformed`);
  const hasGroups = ['rawReferencePopulation', 'referenceBatchPopulation', 'groupReferencesAdmitted']
    .some(field => Object.hasOwn(record, field));
  if (!hasGroups) {
    assert(reused > 0, `${label}: no reference outcomes were reused`);
    return { reused, invalidated, resolved };
  }
  const { rawReferencePopulation, referenceBatchPopulation, groupReferencesAdmitted } = record;
  assert([rawReferencePopulation, referenceBatchPopulation, groupReferencesAdmitted]
    .every(value => Number.isSafeInteger(value) && value >= 0) && referenceBatchPopulation > 0,
  `UNKNOWN: ${label} group reference counters are empty or malformed`);
  const totalReuse = reused + groupReferencesAdmitted;
  assert.equal(totalReuse + resolved, referenceBatchPopulation, `UNKNOWN: ${label} reference replay population does not balance`);
  assert(totalReuse > 0, `${label}: no reference outcomes were reused`);
  return { reused, invalidated, resolved, rawReferencePopulation, referenceBatchPopulation, groupReferencesAdmitted,
    reuseFraction: totalReuse / referenceBatchPopulation };
}

/**
 * Run one command under a shell that reads the process tree's I/O counters
 * once the command exits. Linux folds waited children's I/O into the shell's
 * counters; the shell reads them after the wait, while its PID still exists,
 * and nothing else in it writes files. The shell does not exec the command,
 * so it writes the command's own pid to `<io>.pid`, and the result's `pid`
 * is that pid: a sync record binds to the command, not to the shell.
 */
export function measuredSync(run, io, program, args, options, flags) {
  const pidFile = `${io}.pid`;
  const result = run('sh', ['-c',
    'output=$1; pids=$2; shift 2; "$@" & child=$!; echo "$child" > "$pids"; wait "$child"; rc=$?; cat /proc/$$/io > "$output"; exit "$rc"',
    'measure-codegraph', io, pidFile, program, ...args], options, flags);
  return { ...result, pid: Number(readFileSync(pidFile, 'utf8').trim()) };
}

// `records`: the run's ledger for a shared profile, whose sync is judged by
// its own record like a timed sync (ruling 191a; plan 4.2, S4); false for stock.
function collectProfile(run, scratch, label, cli, arm, records, traceWitnesses = false) {
  const shared = Boolean(records);
  const trace = join(scratch, `${label}.phases.jsonl`);
  const io = join(scratch, `${label}.io`);
  writeFileSync(trace, '', { flag: 'wx' });
  const env = { ...arm.env, CODEGRAPH_TRACE_SHARED_PHASES: trace };
  if (traceWitnesses) env.CODEGRAPH_TRACE_REFERENCE_WITNESS = '1';
  if (!shared) Object.assign(env, { NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, CODEGRAPH_SYNTH_TIMINGS: 'all' });
  const measure = recordEnv => measuredSync(run, io, cli, ['sync'], { ...arm, env: { ...env, ...recordEnv } });
  const result = shared ? records.sync(`${label} profile`, true, measure) : measure({});
  if (traceWitnesses) {
    for (const line of result.stderr.toString().split('\n')) {
      if (line.startsWith('[reference-witness] ')) console.log(`${label} ${line}`);
    }
  }
  const writeBytes = Number(/^write_bytes: (\d+)$/m.exec(readFileSync(io, 'utf8'))?.[1]);
  const text = readFileSync(trace, 'utf8');
  assert(text && text.endsWith('\n'), `UNKNOWN: ${label} produced no complete phase trace`);
  const phases = text.trimEnd().split('\n').map(line => JSON.parse(line)).filter(({ event }) => event !== 'start');
  assert(phases.every(({ phase, wallMs, cpuMicros }) => typeof phase === 'string' &&
    Number.isFinite(wallMs) && wallMs >= 0 && Number.isFinite(cpuMicros) && cpuMicros >= 0), `${label}: malformed phase timings`);
  for (const name of shared ? ['hashing', 'parse', 'resolve-and-link', 'publication'] : ['hashing', 'stock-total']) {
    assert(phases.some(({ phase }) => phase === name), `UNKNOWN: ${label} did not measure ${name}`);
  }
  const peak = (field) => {
    const values = phases.flatMap(record => record[field] === undefined ? [] : [record[field]]);
    assert(values.length && values.every(value => Number.isSafeInteger(value) && value >= 0), `UNKNOWN: ${label} did not measure ${field}`);
    return Math.max(...values);
  };
  assert(Number.isSafeInteger(writeBytes) && writeBytes > 0, `UNKNOWN: ${label} has no process-tree write_bytes`);
  const metrics = { label, wallSeconds: result.seconds, writeBytes, peakStagingBytes: peak('peakStagingBytes'),
    peakWalBytes: peak('peakWalBytes'), phases };
  console.log(`performance ${JSON.stringify(metrics)}`);
  return metrics;
}

function saveIndexes(scratch, label, dirs) {
  const copies = dirs.map((dir, index) => {
    const copy = join(scratch, `${label}-reset-${index}`);
    cpSync(dir, copy, { recursive: true, mode: constants.COPYFILE_FICLONE });
    return { dir, copy };
  });
  return () => {
    for (const { dir, copy } of copies) {
      rmSync(dir, { recursive: true });
      cpSync(copy, dir, { recursive: true, mode: constants.COPYFILE_FICLONE });
    }
  };
}

export function measureAgeWitness(ctx, oldBase, newestBase, freshDatabasePath, freshArm) {
  const old = freshFileDifferenceCensus(ctx, oldBase, freshDatabasePath, freshArm);
  const newest = freshFileDifferenceCensus(ctx, newestBase, freshDatabasePath, freshArm);
  return { old, newest, qualifies: newest.effective.size > old.effective.size };
}

function measureEditSample(ctx, selectedEdits, kind, base, latest, shared, stock, checkMode, record, records) {
  const { checkout, scratch, run, cli, stockCli, arm, setRevision, compareSnapshot, compareCli, git } = ctx;
  const start = base.manifest.commit;
  const targets = { shared, stock };
  const indexDir = target => join(checkout, target.env.CODEGRAPH_DIR);
  const readFull = target => new DatabaseSync(join(indexDir(target), 'codegraph.db'), { readOnly: true });
  const restore = saveIndexes(scratch, kind, Object.values(targets).map(indexDir));
  const reset = () => {
    setRevision(start);
    restore();
  };
  const preflight = selectedEdits.map(edit => {
    try {
      const paths = applyMergeEdit(ctx, edit, start);
      const expected = indexedEdit(compareSnapshot, checkout, base.manifest);
      assert(expected.size, `UNKNOWN: ${kind} PR ${edit.number} has no indexed differences`);
      assert.deepEqual(paths, edit.paths, `c-r9 ${kind} PR ${edit.number}: checkout file count differs from the sample`);
      assert.deepEqual([...expected], edit.differences, `c-r9 ${kind} PR ${edit.number}: indexed differences differ from the sample`);
      return { edit, paths, expected };
    } finally {
      setRevision(start);
    }
  });
  writeFileSync(join(scratch, `${kind}-edit-differences.json`), JSON.stringify(preflight.map(
    ({ edit, paths, expected }) => ({ number: edit.number, paths, differences: [...expected] })),
  ), { flag: 'wx', mode: 0o600 });
  const ageComparisons = [];
  let witnessedAge = false;

  const censuses = new Map();
  const measure = (delaySeconds) => {
    const timings = [];
    for (const [index, { edit, paths, expected }] of preflight.entries()) {
      const label = `${kind} PR ${edit.number}`;
      const fresh = arm(`performance-${kind}-oracle`);
      const freshDatabasePath = join(indexDir(fresh), 'codegraph.db');
      const samples = { stock: [], shared: [] };
      let oracle;
      try {
        for (let trial = 0; trial < trialsPerEdit; trial++) {
          reset();
          assert.deepEqual(applyMergeEdit(ctx, edit, start), paths);
          const inputs = git('status', '--porcelain=v1', '-z', '--untracked-files=all');
          for (const name of (index * trialsPerEdit + trial) % 2 ? ['stock', 'shared'] : ['shared', 'stock']) {
            const result = name === 'stock' ? run(stockCli, ['sync'], stock)
              : records.sync(`${label} trial ${trial + 1}${delaySeconds === undefined ? '' : ' delayed'}`, true, env =>
                delaySeconds === undefined ? run(cli, ['sync'], withEnv(shared, env))
                  : runWithDelay(run, cli, ['sync'], withEnv(shared, env), delaySeconds));
            samples[name].push(result.seconds);
          }
          assert.equal(git('status', '--porcelain=v1', '-z', '--untracked-files=all'), inputs, `${label}: sync modified the input paths`);
          let age;
          if (!oracle && delaySeconds === undefined) {
            run(cli, init, fresh);
            if (kind === 'old-pinned' && !witnessedAge) {
              age = measureAgeWitness(ctx, base, latest, freshDatabasePath, fresh);
            }
            const census = age?.old ?? freshFileDifferenceCensus(ctx, base, freshDatabasePath, fresh);
            oracle = readFull(fresh);
            assert.deepEqual(census.content, expected, `${label}: fresh index disagrees with discovery`);
            censuses.set(edit, census);
          }
          // The delayed run repeats the same Git transplant. Reuse the
          // ordinary run's fresh census after the timed commands finish.
          const census = censuses.get(edit);
          assert(census, `UNKNOWN: ${label} has no ordinary fresh census`);
          const status = checkMode(census);
          const overlays = readdirSync(status.indexPath).filter(name => /^overlay-.+\.db$/.test(name));
          assert.equal(overlays.length, 1, `${label}: sync did not leave exactly one overlay`);
          if (age) {
            const ageWitness = { number: edit.number, oldCount: age.old.effective.size, newestCount: age.newest.effective.size };
            ageComparisons.push({ ...ageWitness, oldContentCount: age.old.content.size,
              newestContentCount: age.newest.content.size, qualifies: age.qualifies });
            if (age.qualifies) {
              const sample = oracle.prepare(`SELECT name AS symbol, file_path AS file FROM nodes
                WHERE kind IN ('function', 'method') AND name GLOB '[a-zA-Z]*'
                ORDER BY file_path, start_line, id LIMIT 1`).get();
              assert(sample, `UNKNOWN: ${label} fresh index has no callable symbol for read parity`);
              compareCli(cli, scratch, [fresh, shared], [sample]);
              witnessedAge = true;
              record({ kind, ageWitness });
            }
          }
          const stockDb = readFull(stock);
          try {
            const attached = ctx.DatabaseConnection.openShared(join(status.indexPath, overlays[0]), base.database);
            try {
              const graph = attached.getDb();
              assert.deepEqual(fileDifferences(base.manifest.files, stockDb), expected, `${label}: stock indexed the wrong edits`);
              assert.deepEqual(fileDifferences(base.manifest.files, graph, 'temp'), expected, `${label}: shared indexed the wrong edits`);
              if (oracle) {
                const rowOptions = { zero: ['unresolved_refs'] };
                compareRows(oracle, graph, 'temp', `${label}: shared vs fresh`, rowOptions);
                compareRows(oracle, stockDb, 'main', `${label}: stock vs fresh`, rowOptions);
              }
            } finally {
              attached.close();
            }
          } finally {
            stockDb.close();
          }
        }
      } finally {
        oracle?.close();
        rmSync(indexDir(fresh), { recursive: true, force: true });
      }
      timings.push({ size: edit.paths.length, number: edit.number, ...samples });
      record({ kind, number: edit.number, size: edit.paths.length, differenceCount: expected.size,
        effectiveDifferenceCount: censuses.get(edit).effective.size, delaySeconds, ...samples });
    }
    reset();
    return timings;
  };
  const measured = measure();
  if (kind === 'old-pinned') {
    writeFileSync(join(scratch, `${kind}-age-comparisons.json`), JSON.stringify(ageComparisons), { flag: 'wx', mode: 0o600 });
    assert(witnessedAge, 'UNKNOWN: the newest base gives none of the old-pinned edits more effective indexed differences');
  }
  const combine = (timings, name) => timings.flatMap(edit => edit[name]);
  const count = editSizes.length * editsPerSize * trialsPerEdit;
  const stockMedian = median(combine(measured, 'stock'), count);
  const sharedMedian = median(combine(measured, 'shared'), count);
  const bySize = Object.fromEntries(editSizes.map(size => {
    const group = measured.filter(edit => edit.size === size);
    const n = editsPerSize * trialsPerEdit;
    return [size, { stockMedian: median(combine(group, 'stock'), n), sharedMedian: median(combine(group, 'shared'), n) }];
  }));
  record({ kind, trialsPerArm: count, stockMedian, sharedMedian, bySize });
  const control = measure(stockMedian);
  expectCheckFailure(() => syncBudget(combine(control, 'stock'), combine(control, 'shared'), count),
    'SYNC_BUDGET', { check: 'performance.sync-budget' });
  record({ kind, delaySeconds: stockMedian, controlRejected: true });
  return [`${kind} all edits`, { stock: combine(measured, 'stock'), shared: combine(measured, 'shared') }, count];
}

/**
 * The run's verdict from its sync records (`timed-run-gate.mjs`): a FAIL is a
 * check failure, an UNKNOWN fails the run as unknown.
 */
function assertSyncRecords({ state, failures, unknowns }) {
  syncRecords.assert(!failures.length, { subject: failures.join('\n') },
    `ruling 191a: timed shared syncs left the keyed route or did whole-population work\n${failures.join('\n')}`);
  assert.equal(state, 'PASS', `UNKNOWN: ruling 191a: timed shared syncs without a bound, complete record\n${unknowns.join('\n')}`);
}

export function runPerformance(ctx) {
  const { run, cli, stockCli, checkout, scratch, scenario, from, setRevision, arm, buildBase, readShared,
    measureFirst, requireReuse, selectedEdits: editsByGeneration, syncGeneration } = ctx;
  const stockVersion = run(stockCli, ['--version'], arm('stock-version')).stdout.toString().trim();
  assert.match(stockVersion, /^(?:codegraph(?: version)?\s+)?v?1\.6\.7$/i, 'stock timing requires unmodified upstream 1.6.7');
  const latest = buildBase(from, 'newest');
  const cases = [];
  if (syncGeneration !== 'old-pinned') cases.push(['newest', latest]);
  if (!syncGeneration) cases.push(['main-15m', () => buildBase(scenario.delta, 'delta')]);
  if (!measureFirst && syncGeneration !== 'newest') cases.push(['old-pinned', () => buildBase(scenario.old, 'old')]);

  const summaries = [];
  const thresholds = [];
  // Every timed shared sync and every shared profile writes its own record here.
  const records = syncRecordLedger(mkdtempSync(join(scratch, 'sync-records-')));
  for (const [kind, seed] of cases) {
    const base = typeof seed === 'function' ? seed() : seed;
    const start = base.manifest.commit;
    const selectedEdits = editsByGeneration?.[kind];
    const record = summary => {
      const result = { repo: ctx.repo, base: start, ...summary };
      summaries.push(result);
      console.log(`performance decision ${JSON.stringify(result)}`);
      if (measureFirst) writeFileSync(join(scratch, 'measure-first-summary.json'), JSON.stringify(summaries));
    };
    setRevision(start);
    const shared = arm(`performance-${kind}-shared`, base.store);
    const stock = arm(`performance-${kind}-stock`);
    run(cli, init, shared);
    run(stockCli, init, stock);
    const stockDb = join(checkout, stock.env.CODEGRAPH_DIR, 'codegraph.db');
    const readStock = check => {
      const db = new DatabaseSync(stockDb, { readOnly: true });
      try { return check(db); } finally { db.close(); }
    };
    const checkStock = wanted => readStock(db => {
      const actual = fileDifferences(base.manifest.files, db);
      if (wanted) assert.deepEqual([...actual.keys()].sort(), [...wanted].sort(), `stock indexed the wrong edits for ${kind}`);
      return actual;
    });
    const originalGeneration = base.manifest.generation;
    if (kind === 'old-pinned') {
      if (selectedEdits) {
        const commitTime = commit => Number(ctx.git('show', '-s', '--format=%ct', commit));
        const separationSeconds = commitTime(from) - commitTime(start);
        assert(Number.isSafeInteger(separationSeconds) && separationSeconds >= 86400, 'old-pinned base is less than 24 hours older');
        record({ kind, oldBase: start, separationSeconds });
      }
      ctx.publishNewest(base, latest);
      assert.equal(readFileSync(join(base.repoDir, 'newest'), 'utf8').trim(), latest.manifest.generation);
      const witness = { ...arm('performance-old-pinned-newest', base.store), cwd: join(scratch, 'newest-checkout') };
      run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.sparseCheckout=false',
        'worktree', 'add', '--detach', witness.cwd, latest.manifest.commit], { cwd: ctx.source, env: witness.env });
      run(cli, init, witness);
      const status = readShared(witness);
      assert.equal(status.store, base.store, 'newer checkout opened a different store');
      assert.equal(status.generation, latest.manifest.generation, 'newer checkout did not open the published generation');
      assert.equal(status.differences, 0, 'newer checkout differs from its base');
    }
    const latestFiles = new Map(latest.manifest.files.map(({ path, contentHash }) => [path, contentHash]));
    const unchanged = new Set(base.manifest.files.filter(({ path, contentHash }) => latestFiles.get(path) === contentHash).map(({ path }) => path));
    if (kind === 'old-pinned' && !selectedEdits) {
      const different = base.manifest.files.filter(({ path, contentHash }) => latestFiles.get(path) !== contentHash).length;
      assert(different > 0 || latestFiles.size > unchanged.size, 'UNKNOWN: newest would not add differences to old-pinned checkout');
    }
    const freshCensus = () => {
      const oracle = arm(`performance-${kind}-status-oracle`);
      const dir = join(checkout, oracle.env.CODEGRAPH_DIR);
      try {
        run(cli, init, oracle);
        return freshFileDifferenceCensus(ctx, base, join(dir, 'codegraph.db'), oracle);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const readMode = () => {
      const status = readShared(shared);
      assert.equal(status.generation, originalGeneration, `${kind} sync rebased onto another generation`);
      return status;
    };
    const checkMode = census => {
      const status = readMode();
      assertEffectiveStatusDifferences(status, census, `${kind} sync status`);
      return status;
    };
    const checkIndexedEdits = (edited, sourceHashes, census, oracle) => readStock(expected => {
      const differences = new Map(edited.map(path => [path, 'M']));
      const stockContent = fileDifferences(base.manifest.files, expected);
      assert.deepEqual(stockContent, differences, `stock indexed the wrong edits for ${kind}`);
      assert.deepEqual(census.content, differences, `fresh indexed the wrong edits for ${kind}`);
      const status = checkMode(census);
      const overlays = readdirSync(status.indexPath).filter(name => /^overlay-.+\.db$/.test(name));
      assert.equal(overlays.length, 1, 'UNKNOWN: sync did not leave exactly one overlay');
      const connection = ctx.DatabaseConnection.openShared(join(status.indexPath, overlays[0]), base.database);
      try {
        const actual = connection.getDb();
        assert.deepEqual(fileDifferences(base.manifest.files, actual, 'temp'), differences, `shared indexed the wrong edits for ${kind}`);
        const stockHash = expected.prepare('SELECT content_hash FROM files WHERE path=?');
        const sharedHash = actual.prepare('SELECT content_hash FROM temp.files WHERE path=?');
        for (const path of edited) {
          const hash = stockHash.get(path).content_hash;
          assert.equal(hash, sourceHashes.get(path), `stock indexed different bytes for ${path}`);
          assert.equal(sharedHash.get(path)?.content_hash, hash, `shared indexed different bytes for ${path}`);
        }
        if (oracle) {
          const rowOptions = { zero: ['unresolved_refs'] };
          compareRows(oracle, actual, 'temp', `${kind}: established shared vs fresh`, rowOptions);
          compareRows(oracle, expected, 'main', `${kind}: established stock vs fresh`, rowOptions);
        }
      } finally {
        connection.close();
      }
    });
    const syncBoth = () => {
      run(cli, ['sync'], shared);
      run(stockCli, ['sync'], stock);
    };
    const reset = () => {
      setRevision(start);
      syncBoth();
      checkStock([]);
      assert.equal(readMode().differences, 0, `${kind} sync did not restore the clean checkout`);
    };
    checkStock([]);
    assert.equal(readMode().differences, 0, `${kind} sync did not start at the clean checkout`);
    if (kind === 'main-15m') {
      setRevision(from);
      const overlay = collectProfile(run, scratch, `${kind}-shared`, cli, shared, records);
      const baseline = collectProfile(run, scratch, `${kind}-stock`, stockCli, stock, false);
      const changed = checkStock();
      const census = freshCensus();
      assert(census.effective.size, 'UNKNOWN: 15-minute fresh checkout has no effective indexed differences');
      writeFileSync(join(scratch, `${kind}-differences.json`), JSON.stringify([...changed].sort()));
      writeFileSync(join(scratch, `${kind}-effective-differences.json`), JSON.stringify([...census.effective].sort()));
      checkMode(census);
      record({ kind, from: start, to: from, changed: changed.size, effectiveDifferenceCount: census.effective.size,
        sharedSeconds: overlay.wallSeconds, stockSeconds: baseline.wallSeconds, overThirtyMinutes: overlay.wallSeconds > 1800 });
      continue;
    }
    if (selectedEdits) {
      thresholds.push(measureEditSample(ctx, selectedEdits, kind, base, latest, shared, stock, checkMode, record, records));
      if (kind === 'old-pinned') continue;
    }
    const paths = editableFiles(base.manifest, checkout, unchanged);
    const editCounts = selectedEdits ? [] : (measureFirst ? [1, 30] : [1, 10, 30]).map(n => [n, 0]);
    if (!measureFirst && kind === 'newest') {
      assert(paths.length >= 101, 'UNKNOWN: 1-file edit over 100 differences requires 101 editable indexed paths');
      editCounts.push([1, 100]);
    }
    for (const [n, priorCount] of editCounts) {
      const edited = paths.slice(priorCount, priorCount + n);
      if (measureFirst) {
        applyEdits(checkout, edited, 'profile');
        const overlay = collectProfile(run, scratch, `${kind}-${n}-shared`, cli, shared, records, requireReuse && n === 1);
        const referenceReuse = requireReuse && n === 1
          ? assertObservedReuse(overlay.phases, `${kind}-${n}-shared`) : undefined;
        if (referenceReuse) console.log(`reference reuse ${JSON.stringify(referenceReuse)}`);
        const baseline = collectProfile(run, scratch, `${kind}-${n}-stock`, stockCli, stock, false);
        checkStock(edited);
        const census = freshCensus();
        checkMode(census);
        record({ kind: `${n}-file`, edited, sharedSeconds: overlay.wallSeconds, stockSeconds: baseline.wallSeconds,
          effectiveDifferenceCount: census.effective.size, referenceReuse, slowerThanStock: overlay.wallSeconds > baseline.wallSeconds });
        reset();
        continue;
      }
      const label = priorCount ? `${kind} ${n} file over ${priorCount} differences` : `${kind} ${n}`;
      const prior = paths.slice(0, priorCount);
      const hashSource = path => createHash('sha256').update(readFileSync(join(checkout, path), 'utf8')).digest('hex');
      const priorHashes = new Map();
      const trialFile = join(checkout, edited[0]);
      const originalBytes = priorCount ? readFileSync(trialFile) : null;
      let restoreEstablished;
      let establishedOracle;
      const trialCensuses = new Map();
      let priorCensus;
      const establishedFresh = priorCount ? arm(`performance-${kind}-established-oracle`) : undefined;
      const establishedFreshPath = establishedFresh && join(checkout, establishedFresh.env.CODEGRAPH_DIR);
      if (priorCount) {
        applyEdits(checkout, prior, 'already indexed');
        for (const path of prior) priorHashes.set(path, hashSource(path));
        syncBoth();
        priorCensus = freshCensus();
        checkIndexedEdits(prior, priorHashes, priorCensus);
        restoreEstablished = saveIndexes(scratch, `${kind}-established`, [shared, stock].map(target => join(checkout, target.env.CODEGRAPH_DIR)));
      }
      const timeTrials = (delaySeconds) => {
        const samples = { stock: [], shared: [] };
        const syncShared = trial => records.sync(`${label} trial ${trial + 1}${delaySeconds === undefined ? '' : ' delayed'}`, true,
          env => delaySeconds === undefined ? run(cli, ['sync'], withEnv(shared, env))
            : runWithDelay(run, cli, ['sync'], withEnv(shared, env), delaySeconds));
        for (let trial = 0; trial < 5; trial++) {
          if (restoreEstablished) {
            writeFileSync(trialFile, originalBytes);
            restoreEstablished();
            checkIndexedEdits(prior, priorHashes, priorCensus);
          }
          applyEdits(checkout, edited, restoreEstablished ? 'established trial' : `trial-${trial}`);
          const sourceHashes = new Map(priorHashes);
          for (const path of edited) sourceHashes.set(path, hashSource(path));
          for (const name of trial % 2 ? ['stock', 'shared'] : ['shared', 'stock']) {
            const result = name === 'shared' ? syncShared(trial) : run(stockCli, ['sync'], stock);
            samples[name].push(result.seconds);
          }
          // Established trials repeat the same bytes. Other trials repeat
          // only between the ordinary pair and its delayed control.
          const censusKey = restoreEstablished ? 0 : trial;
          if (!trialCensuses.has(censusKey)) {
            assert(delaySeconds === undefined, `UNKNOWN: ${label} has no ordinary fresh census for trial ${trial}`);
            let census;
            if (establishedFreshPath) {
              run(cli, init, establishedFresh);
              const file = join(establishedFreshPath, 'codegraph.db');
              census = freshFileDifferenceCensus(ctx, base, file, establishedFresh);
              establishedOracle = new DatabaseSync(file, { readOnly: true });
            } else {
              census = freshCensus();
            }
            trialCensuses.set(censusKey, census);
          }
          checkIndexedEdits([...prior, ...edited], sourceHashes, trialCensuses.get(censusKey), establishedOracle);
          if (!priorCount) reset();
        }
        return samples;
      };
      try {
        const times = timeTrials();
        console.log(`c-r9 ${label}: ${JSON.stringify(times)}`);
        const delaySeconds = median(times.stock);
        const control = timeTrials(delaySeconds);
        console.log(`c-r9 ${label} measured delay control: ${JSON.stringify({ delaySeconds, ...control })}`);
        expectCheckFailure(() => syncBudget(control.stock, control.shared),
          'SYNC_BUDGET', { check: 'performance.sync-budget' });
        console.log(`c-r9 ${label}: measured added-stock-median control rejected`);
        if (priorCount) reset();
        thresholds.push([label, times]);
      } finally {
        establishedOracle?.close();
        if (establishedFreshPath) rmSync(establishedFreshPath, { recursive: true, force: true });
      }
    }
  }
  console.log(`performance summary ${JSON.stringify(summaries)}`);
  const recorded = records.verdict();
  for (const { label, state, route, reason, visited, population, ratio, failures, unknowns } of recorded.syncs) {
    console.log(`sync record ${JSON.stringify({ label, state, route, reason, visited, population, ratio, failures, unknowns })}`);
  }
  if (measureFirst) {
    assertSyncRecords(recorded);
    return;
  }
  const failures = [];
  for (const [label, times, count] of thresholds) {
    try {
      console.log(`c-r9 ${label}: ${JSON.stringify(syncBudget(times.stock, times.shared, count))}`);
    } catch (error) {
      if (!isCheckFailure(error, 'SYNC_BUDGET') || error.check !== syncTiming.check) throw error;
      failures.push({ label, message: error.message });
    }
  }
  // A timed sample off the keyed route, or doing whole-population work, is not a sample of R9's sync.
  assertSyncRecords(recorded);
  syncTiming.assert(failures.length === 0, { subject: failures.map(({ label }) => label).join('\n') },
    failures.map(({ label, message }) => `${label}: ${message}`).join('\n'));
}
