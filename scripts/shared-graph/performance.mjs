import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { applyEdits, editableFiles, fileDifferences } from './fixtures.mjs';
import { runWithDelay } from './timed-control.mjs';

const init = ['init', '--yes', '--local-only'];
const preload = fileURLToPath(new URL('./stock-profile.cjs', import.meta.url));

function median(samples) {
  assert.equal(samples.length, 5, 'UNKNOWN: c-r9 requires five trials');
  assert(samples.every(value => Number.isFinite(value) && value > 0), 'UNKNOWN: invalid sync timing');
  return samples.toSorted((a, b) => a - b)[2];
}

export function syncBudget(stock, shared) {
  const stockMedian = median(stock);
  const sharedMedian = median(shared);
  assert(sharedMedian <= stockMedian, `c-r9: shared median ${sharedMedian}s exceeds stock ${stockMedian}s`);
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
  const phases = text.trimEnd().split('\n').map(line => JSON.parse(line));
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

export function runPerformance(ctx) {
  const { run, cli, stockCli, checkout, scratch, scenario, from, setRevision, arm, buildBase, readShared,
    measureFirst, requireReuse, syncGeneration } = ctx;
  const stockVersion = run(stockCli, ['--version'], arm('stock-version')).stdout.toString().trim();
  assert.match(stockVersion, /^(?:codegraph(?: version)?\s+)?v?1\.6\.7$/i, 'stock timing requires unmodified upstream 1.6.7');
  const latest = buildBase(from, 'newest');
  const cases = [];
  if (syncGeneration !== 'old-pinned') cases.push(['newest', latest]);
  if (!syncGeneration) cases.push(['main-15m', () => buildBase(scenario.delta, 'delta')]);
  if (!measureFirst && syncGeneration !== 'newest') cases.push(['old-pinned', () => buildBase(scenario.old, 'old')]);

  const summaries = [];
  const record = summary => {
    const record = { repo: ctx.repo, base: from, ...summary };
    summaries.push(record);
    console.log(`performance decision ${JSON.stringify(record)}`);
    if (measureFirst) writeFileSync(join(scratch, 'measure-first-summary.json'), JSON.stringify(summaries));
  };
  const thresholds = [];
  for (const [kind, seed] of cases) {
    const base = typeof seed === 'function' ? seed() : seed;
    const start = base.manifest.commit;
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
      ctx.publishNewest(base, latest);
      assert.equal(readFileSync(join(base.repoDir, 'newest'), 'utf8').trim(), latest.manifest.generation);
    }
    const latestFiles = new Map(latest.manifest.files.map(({ path, contentHash }) => [path, contentHash]));
    const unchanged = new Set(base.manifest.files.filter(({ path, contentHash }) => latestFiles.get(path) === contentHash).map(({ path }) => path));
    if (kind === 'old-pinned') {
      const different = base.manifest.files.filter(({ path, contentHash }) => latestFiles.get(path) !== contentHash).length;
      assert(different > 0 || latestFiles.size > unchanged.size, 'UNKNOWN: newest would not add differences to old-pinned checkout');
    }
    const paths = kind === 'main-15m' ? [] : editableFiles(base.manifest, checkout, unchanged);
    const checkMode = (count) => {
      const status = readShared(shared);
      assert.equal(status.generation, originalGeneration, `${kind} sync rebased onto another generation`);
      assert.equal(status.differences, count, `${kind} sync indexed the wrong number of differences`);
      return status;
    };
    const reset = () => {
      setRevision(start);
      run(cli, ['sync'], shared);
      run(stockCli, ['sync'], stock);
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
    for (const n of measureFirst ? [1, 30] : [1, 10, 30]) {
      const edited = paths.slice(0, n);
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
      const times = { stock: [], shared: [] };
      for (let trial = 0; trial < 5; trial++) {
        applyEdits(checkout, edited, `trial-${trial}`);
        for (const name of trial % 2 ? ['stock', 'shared'] : ['shared', 'stock']) {
          const result = name === 'shared' ? run(cli, ['sync'], shared) : run(stockCli, ['sync'], stock);
          times[name].push(result.seconds);
        }
        checkMode(n);
        checkStock(edited);
        reset();
      }
      console.log(`c-r9 ${kind} ${n}: ${JSON.stringify(times)}`);
      const delaySeconds = median(times.stock);
      const control = { stock: [], shared: [] };
      for (let trial = 0; trial < 5; trial++) {
        applyEdits(checkout, edited, `trial-${trial}`);
        for (const name of trial % 2 ? ['stock', 'shared'] : ['shared', 'stock']) {
          const result = name === 'shared'
            ? runWithDelay(run, cli, ['sync'], shared, delaySeconds)
            : run(stockCli, ['sync'], stock);
          control[name].push(result.seconds);
        }
        const status = checkMode(n);
        checkStock(edited);
        const overlays = readdirSync(status.indexPath).filter(name => /^overlay-.+\.db$/.test(name));
        assert.equal(overlays.length, 1, 'UNKNOWN: delayed sync did not leave exactly one overlay');
        const connection = ctx.DatabaseConnection.openShared(join(status.indexPath, overlays[0]), base.database);
        const expected = new DatabaseSync(stockDb, { readOnly: true });
        try {
          const actual = connection.getDb();
          assert.deepEqual(fileDifferences(base.manifest.files, actual, 'temp'), new Map(edited.map(path => [path, 'M'])),
            `delayed sync indexed the wrong paths for ${kind}`);
          const stockHash = expected.prepare('SELECT content_hash FROM files WHERE path=?');
          const sharedHash = actual.prepare('SELECT content_hash FROM temp.files WHERE path=?');
          for (const path of edited) {
            assert.equal(sharedHash.get(path)?.content_hash, stockHash.get(path).content_hash, `delayed sync indexed different bytes for ${path}`);
          }
        } finally {
          expected.close();
          connection.close();
        }
        reset();
      }
      console.log(`c-r9 ${kind} ${n} measured delay control: ${JSON.stringify({ delaySeconds, ...control })}`);
      assert.throws(() => syncBudget(control.stock, control.shared), { message: /^c-r9: shared median/ });
      console.log(`c-r9 ${kind} ${n}: measured added-stock-median control rejected`);
      thresholds.push([kind, n, times]);
    }
  }
  console.log(`performance summary ${JSON.stringify(summaries)}`);
  if (measureFirst) return;
  const failures = [];
  for (const [kind, n, times] of thresholds) {
    try {
      console.log(`c-r9 ${kind} ${n}: ${JSON.stringify(syncBudget(times.stock, times.shared))}`);
    } catch (error) {
      failures.push(`${kind} ${n}: ${error.message}`);
    }
  }
  assert(!failures.length, failures.join('\n'));
}
