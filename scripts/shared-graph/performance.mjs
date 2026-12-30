import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants, cpSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { defineCheck, expectCheckFailure, isCheckFailure } from './check-failure.mjs';
import { applyMergeEdit, editSizes, editsPerSize, indexedEdit, trialsPerEdit } from './edit-sample.mjs';
import { applyEdits, editableFiles, fileDifferences } from './fixtures.mjs';
import { compareRows } from './rows.mjs';
import { runWithDelay } from './timed-control.mjs';

const init = ['init', '--yes', '--local-only'];
const preload = fileURLToPath(new URL('./stock-profile.cjs', import.meta.url));
const syncTiming = defineCheck('performance.sync-budget', 'SYNC_BUDGET');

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

function collectProfile(run, scratch, label, cli, arm, shared, traceWitnesses = false) {
  const trace = join(scratch, `${label}.phases.jsonl`);
  const io = join(scratch, `${label}.io`);
  writeFileSync(trace, '', { flag: 'wx' });
  const env = { ...arm.env, CODEGRAPH_TRACE_SHARED_PHASES: trace };
  if (traceWitnesses) env.CODEGRAPH_TRACE_REFERENCE_WITNESS = '1';
  if (!shared) Object.assign(env, { NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, CODEGRAPH_SYNTH_TIMINGS: 'all' });
  // Linux folds waited children's I/O into the shell's counters. Read after the
  // wait, while the PID still exists; nothing else in this shell writes files.
  const result = run('sh', ['-c', 'output=$1; shift; "$@"; rc=$?; cat /proc/$$/io > "$output"; exit "$rc"',
    'measure-codegraph', io, cli, 'sync'], { ...arm, env });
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

function measureEditSample(ctx, selectedEdits, kind, base, latest, shared, stock, checkMode, record) {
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
      const newestCount = kind === 'old-pinned' ? indexedEdit(compareSnapshot, checkout, latest.manifest).size : expected.size;
      return { edit, paths, expected, newestCount };
    } finally {
      setRevision(start);
    }
  });
  writeFileSync(join(scratch, `${kind}-edit-differences.json`), JSON.stringify(preflight.map(
    ({ edit, paths, expected, newestCount }) => ({ number: edit.number, paths, differences: [...expected], newestCount })),
  ), { flag: 'wx', mode: 0o600 });
  const witness = kind === 'old-pinned' ? preflight.find(({ expected, newestCount }) => newestCount > expected.size) : undefined;
  if (kind === 'old-pinned') assert(witness, 'UNKNOWN: the newest base gives none of the old-pinned edits more indexed differences');

  const measure = (delaySeconds) => {
    const timings = [];
    for (const [index, { edit, paths, expected }] of preflight.entries()) {
      const label = `${kind} PR ${edit.number}`;
      const fresh = arm(`performance-${kind}-oracle`);
      const samples = { stock: [], shared: [] };
      let oracle;
      try {
        for (let trial = 0; trial < trialsPerEdit; trial++) {
          reset();
          assert.deepEqual(applyMergeEdit(ctx, edit, start), paths);
          const inputs = git('status', '--porcelain=v1', '-z', '--untracked-files=all');
          for (const name of (index * trialsPerEdit + trial) % 2 ? ['stock', 'shared'] : ['shared', 'stock']) {
            const program = name === 'shared' ? cli : stockCli;
            const result = name === 'shared' && delaySeconds !== undefined
              ? runWithDelay(run, program, ['sync'], targets[name], delaySeconds) : run(program, ['sync'], targets[name]);
            samples[name].push(result.seconds);
          }
          assert.equal(git('status', '--porcelain=v1', '-z', '--untracked-files=all'), inputs, `${label}: sync modified the input paths`);
          const status = checkMode(expected.size);
          const overlays = readdirSync(status.indexPath).filter(name => /^overlay-.+\.db$/.test(name));
          assert.equal(overlays.length, 1, `${label}: sync did not leave exactly one overlay`);
          if (!oracle && delaySeconds === undefined) {
            run(cli, init, fresh);
            oracle = readFull(fresh);
            assert.deepEqual(fileDifferences(base.manifest.files, oracle), expected, `${label}: fresh index disagrees with discovery`);
            if (witness?.edit === edit) {
              const newestCount = fileDifferences(latest.manifest.files, oracle).size;
              assert.equal(newestCount, witness.newestCount, `${label}: fresh index disagrees with newest-base discovery`);
              assert(newestCount > expected.size, `${label}: fresh index did not prove more differences against the newest base`);
              record({ kind, ageWitness: { number: edit.number, oldCount: expected.size, newestCount } });
              const sample = oracle.prepare(`SELECT name AS symbol, file_path AS file FROM nodes
                WHERE kind IN ('function', 'method') AND name GLOB '[a-zA-Z]*'
                ORDER BY file_path, start_line, id LIMIT 1`).get();
              assert(sample, `UNKNOWN: ${label} fresh index has no callable symbol for read parity`);
              compareCli(cli, scratch, [fresh, shared], [sample]);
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
      record({ kind, number: edit.number, size: edit.paths.length, differenceCount: expected.size, delaySeconds, ...samples });
    }
    reset();
    return timings;
  };
  const measured = measure();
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
    const checkStock = (wanted) => {
      const db = new DatabaseSync(stockDb, { readOnly: true });
      try {
        const actual = fileDifferences(base.manifest.files, db);
        if (wanted) assert.deepEqual([...actual.keys()].sort(), [...wanted].sort(), `stock indexed the wrong edits for ${kind}`);
        return actual;
      } finally {
        db.close();
      }
    };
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
    const checkMode = (count) => {
      const status = readShared(shared);
      assert.equal(status.generation, originalGeneration, `${kind} sync rebased onto another generation`);
      assert.equal(status.differences, count, `${kind} sync indexed the wrong number of differences`);
      return status;
    };
    const checkIndexedEdits = (edited, sourceHashes, oracle) => {
      const status = checkMode(edited.length);
      const overlays = readdirSync(status.indexPath).filter(name => /^overlay-.+\.db$/.test(name));
      assert.equal(overlays.length, 1, 'UNKNOWN: sync did not leave exactly one overlay');
      const expected = new DatabaseSync(stockDb, { readOnly: true });
      try {
        const connection = ctx.DatabaseConnection.openShared(join(status.indexPath, overlays[0]), base.database);
        try {
          const actual = connection.getDb();
          const differences = new Map(edited.map(path => [path, 'M']));
          assert.deepEqual(fileDifferences(base.manifest.files, expected), differences, `stock indexed the wrong edits for ${kind}`);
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
      } finally {
        expected.close();
      }
    };
    const syncBoth = () => {
      run(cli, ['sync'], shared);
      run(stockCli, ['sync'], stock);
    };
    const reset = () => {
      setRevision(start);
      syncBoth();
      checkStock([]);
      checkMode(0);
    };
    checkStock([]);
    checkMode(0);
    if (kind === 'main-15m') {
      setRevision(from);
      const overlay = collectProfile(run, scratch, `${kind}-shared`, cli, shared, true);
      const baseline = collectProfile(run, scratch, `${kind}-stock`, stockCli, stock, false);
      const changed = checkStock();
      assert(changed.size > 0, 'UNKNOWN: 15-minute main delta has no indexed differences');
      checkMode(changed.size);
      writeFileSync(join(scratch, `${kind}-differences.json`), JSON.stringify([...changed].sort()));
      record({ kind, from: start, to: from, changed: changed.size, sharedSeconds: overlay.wallSeconds,
        stockSeconds: baseline.wallSeconds, overThirtyMinutes: overlay.wallSeconds > 1800 });
      continue;
    }
    if (selectedEdits) {
      thresholds.push(measureEditSample(ctx, selectedEdits, kind, base, latest, shared, stock, checkMode, record));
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
        const overlay = collectProfile(run, scratch, `${kind}-${n}-shared`, cli, shared, true, requireReuse && n === 1);
        const referenceReuse = requireReuse && n === 1
          ? assertObservedReuse(overlay.phases, `${kind}-${n}-shared`) : undefined;
        if (referenceReuse) console.log(`reference reuse ${JSON.stringify(referenceReuse)}`);
        const baseline = collectProfile(run, scratch, `${kind}-${n}-stock`, stockCli, stock, false);
        checkMode(n);
        checkStock(edited);
        record({ kind: `${n}-file`, edited, sharedSeconds: overlay.wallSeconds, stockSeconds: baseline.wallSeconds,
          referenceReuse, slowerThanStock: overlay.wallSeconds > baseline.wallSeconds });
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
      const establishedFresh = priorCount ? arm(`performance-${kind}-established-oracle`) : undefined;
      const establishedFreshPath = establishedFresh && join(checkout, establishedFresh.env.CODEGRAPH_DIR);
      if (priorCount) {
        applyEdits(checkout, prior, 'already indexed');
        for (const path of prior) priorHashes.set(path, hashSource(path));
        syncBoth();
        checkIndexedEdits(prior, priorHashes);
        restoreEstablished = saveIndexes(scratch, `${kind}-established`, [shared, stock].map(target => join(checkout, target.env.CODEGRAPH_DIR)));
      }
      const timeTrials = (delaySeconds) => {
        const samples = { stock: [], shared: [] };
        const syncShared = delaySeconds === undefined
          ? () => run(cli, ['sync'], shared)
          : () => runWithDelay(run, cli, ['sync'], shared, delaySeconds);
        for (let trial = 0; trial < 5; trial++) {
          if (restoreEstablished) {
            writeFileSync(trialFile, originalBytes);
            restoreEstablished();
            checkIndexedEdits(prior, priorHashes);
          }
          applyEdits(checkout, edited, restoreEstablished ? 'established trial' : `trial-${trial}`);
          const sourceHashes = new Map(priorHashes);
          for (const path of edited) sourceHashes.set(path, hashSource(path));
          for (const name of trial % 2 ? ['stock', 'shared'] : ['shared', 'stock']) {
            const result = name === 'shared' ? syncShared() : run(stockCli, ['sync'], stock);
            samples[name].push(result.seconds);
          }
          if (establishedFreshPath && !establishedOracle) {
            run(cli, init, establishedFresh);
            establishedOracle = new DatabaseSync(join(establishedFreshPath, 'codegraph.db'), { readOnly: true });
          }
          checkIndexedEdits([...prior, ...edited], sourceHashes, establishedOracle);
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
  if (measureFirst) return;
  const failures = [];
  for (const [label, times, count] of thresholds) {
    try {
      console.log(`c-r9 ${label}: ${JSON.stringify(syncBudget(times.stock, times.shared, count))}`);
    } catch (error) {
      if (!isCheckFailure(error, 'SYNC_BUDGET') || error.check !== syncTiming.check) throw error;
      failures.push({ label, message: error.message });
    }
  }
  syncTiming.assert(failures.length === 0, { subject: failures.map(({ label }) => label).join('\n') },
    failures.map(({ label, message }) => `${label}: ${message}`).join('\n'));
}
