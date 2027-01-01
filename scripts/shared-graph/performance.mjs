import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { defineCheck, isCheckFailure } from './check-failure.mjs';
import { applyMergeEdit, editSizes, editsPerSize, indexedEdit, trialsPerEdit } from './edit-sample.mjs';
import { applyEdits, editableFiles, fileDifferences, freshFileDifferenceCensus } from './fixtures.mjs';
import { compareRows } from './rows.mjs';
import { createRequire } from 'node:module';
import { assertEffectiveStatusDifferences } from './status.mjs';
import { withSyncMemory } from './sync-memory.mjs';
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
  return { raw };
}

export function assertObservedReuse(phases, label) {
  const counters = phases.filter(({ phase }) => phase === 'reference-replay');
  const [record] = counters;
  assert.equal(counters.length, 1, `UNKNOWN: ${label} reference replay counters missing or ambiguous`);
  const { reused, invalidated, resolved } = record;
  assert([reused, invalidated, resolved].every(value => Number.isSafeInteger(value) && value >= 0),
    `UNKNOWN: ${label} reference replay counters are malformed`);
  const hasPopulation = ['rawReferencePopulation', 'referenceBatchPopulation'].some(field => Object.hasOwn(record, field));
  if (!hasPopulation) {
    assert(reused > 0, `${label}: no reference outcomes were reused`);
    return { reused, invalidated, resolved };
  }
  const { rawReferencePopulation, referenceBatchPopulation } = record;
  assert([rawReferencePopulation, referenceBatchPopulation]
    .every(value => Number.isSafeInteger(value) && value >= 0) && referenceBatchPopulation > 0,
  `UNKNOWN: ${label} reference population counters are empty or malformed`);
  assert.equal(reused + resolved, referenceBatchPopulation, `UNKNOWN: ${label} reference replay population does not balance`);
  assert(reused > 0, `${label}: no reference outcomes were reused`);
  return { reused, invalidated, resolved, rawReferencePopulation, referenceBatchPopulation,
    reuseFraction: reused / referenceBatchPopulation };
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
    'measure-codegraph', io, cli, 'sync'], { ...arm, env }, { where: label });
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

// A shared graph is compared with a fresh index as published (rows.mjs): the
// search tables and the logical edge and reference order too, read through
// the CLI's own readers.
const requireBundle = createRequire(import.meta.url);
const publishedRows = ({ cli, dist }) => ({ published: true,
  readers: requireBundle(join(dist ?? join(cli, '..', '..', 'lib', 'dist'), 'db', 'queries.js')).QueryBuilder });

// Margin control (a-F12): delay each shared sync by the measured margin plus a
// tenth of the stock median. A timer that resolves the margin the verdict
// rests on then reads the shared arm as slower; one that cannot is UNKNOWN.
const marginDelay = (stockMedian, sharedMedian) => Math.max(0, stockMedian - sharedMedian) + 0.1 * stockMedian;
function assertMarginResolved(judge, label, delaySeconds) {
  try {
    judge();
  } catch (error) {
    if (isCheckFailure(error, 'SYNC_BUDGET') && error.check === syncTiming.check) return;
    throw error;
  }
  assert.fail(`UNKNOWN: c-r9 ${label}: each shared sync delayed by ${delaySeconds}s (the margin plus a tenth of the stock ` +
    'median) did not read as slower than stock; the timer does not resolve the margin');
}

export function measureAgeWitness(ctx, oldBase, newestBase, freshDatabasePath, freshArm) {
  const old = freshFileDifferenceCensus(ctx, oldBase, freshDatabasePath, freshArm);
  const newest = freshFileDifferenceCensus(ctx, newestBase, freshDatabasePath, freshArm);
  return { old, newest, qualifies: newest.effective.size > old.effective.size };
}

// Census mode (INFRA-6812 L9Probe2; scratch harness, never for landing). With CG_CENSUS=1 the
// c-r9 edit sample is not judged: each edit of this Job's shard (CG_CENSUS_SHARD=i/n, the edits whose
// sample index is i modulo n) is synced once on each arm, and one `census {json}` line per edit records
// the shared route and reason (codegraph's sync record), every keyed-route exit (codegraph's
// edit-shape census), the keyed selection counts (census-selection-probe.cjs), both arms' seconds,
// exit, signal and peak RSS, and whether each arm indexed the sample's edits. A sync that dies or
// exits nonzero is recorded and the census goes on to the next edit. No fresh index is built, so no
// parity verdict is made. Only counts, codegraph reason codes and dist sites are written.
const censusProbe = fileURLToPath(new URL('./census-selection-probe.cjs', import.meta.url));
const censusErrorProbe = fileURLToPath(new URL('./census-error-probe.cjs', import.meta.url));
const tail = (buffer, n = 2000) => buffer ? buffer.toString().slice(-n) : null;
const phaseLines = file => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean)
  .map(line => { try { const { phase, wallMs } = JSON.parse(line); return { phase, wallMs }; } catch { return { unreadable: line.slice(0, 200) }; } }) : null;
const firstLine = error => String(error?.message ?? error).split('\n')[0].slice(0, 600);
const jsonLines = dir => existsSync(dir) ? readdirSync(dir).sort().flatMap(name => readFileSync(join(dir, name), 'utf8')
  .split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return { unreadable: line.slice(0, 200) }; } })) : [];
const middle = values => {
  if (!values.length) return null;
  const ordered = values.toSorted((a, b) => a - b);
  const half = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[half] : (ordered[half - 1] + ordered[half]) / 2;
};

export function censusShard(edits, spec = process.env.CG_CENSUS_SHARD ?? '0/1') {
  const match = /^(\d+)\/(\d+)$/.exec(spec);
  assert(match && Number(match[1]) < Number(match[2]), `UNKNOWN: CG_CENSUS_SHARD ${spec} is not i/n with i < n`);
  const [i, n] = [Number(match[1]), Number(match[2])];
  return edits.map((edit, index) => ({ edit, index })).filter(({ index }) => index % n === i);
}

function measureEditCensus(ctx, selectedEdits, kind, base, shared, stock, reset, indexDir, record) {
  const { checkout, scratch, run, cli, stockCli, compareSnapshot, readShared } = ctx;
  const start = base.manifest.commit;
  const spec = process.env.CG_CENSUS_SHARD ?? '0/1';
  // L9F2: CG_CENSUS_EDITS=<number>,<number> keeps only those edits of the shard.
  const only = process.env.CG_CENSUS_EDITS ? new Set(process.env.CG_CENSUS_EDITS.split(',').map(Number)) : null;
  const picked = censusShard(selectedEdits, spec).filter(({ edit }) => !only || only.has(edit.number));
  assert(picked.length, `UNKNOWN: census shard ${spec} of ${kind} holds no edit`);
  const out = join(scratch, `census-${kind}-${spec.replace('/', 'of')}.jsonl`);
  writeFileSync(out, '', { flag: 'wx' });
  console.log(`census start ${JSON.stringify({ kind, shard: spec, edits: picked.map(({ edit, index }) => ({ index, number: edit.number, size: edit.paths.length })) })}`);
  const rows = [];
  for (const { edit, index } of picked) {
    const row = { kind, shard: spec, index, number: edit.number, size: edit.paths.length, startedAt: new Date().toISOString() };
    const tmp = mkdtempSync(join(tmpdir(), 'codegraph-census-'));
    try {
      reset();
      const paths = applyMergeEdit(ctx, edit, start);
      const expected = indexedEdit(compareSnapshot, checkout, base.manifest);
      row.differenceCount = expected.size;
      row.sampleMatches = isDeepStrictEqual(paths, edit.paths) && isDeepStrictEqual([...expected], edit.differences);
      const recordFile = join(tmp, 'sync-record.json');
      const exitsDir = join(tmp, 'exits');
      const probeDir = join(tmp, 'selection');
      const errorsDir = join(tmp, 'errors');
      const phasesFile = join(tmp, 'phases.jsonl');
      mkdirSync(exitsDir);
      mkdirSync(probeDir);
      mkdirSync(errorsDir);
      writeFileSync(phasesFile, '', { flag: 'wx' });
      const sharedTarget = { ...shared, env: { ...shared.env, CODEGRAPH_SYNC_RECORD: recordFile,
        CODEGRAPH_SYNC_RECORD_ID: `${kind}-${edit.number}`, CODEGRAPH_EDIT_SHAPE_CENSUS: exitsDir, CG_CENSUS_PROBE_DIR: probeDir,
        CG_CENSUS_ERROR_DIR: errorsDir, CODEGRAPH_TRACE_SHARED_PHASES: phasesFile,
        NODE_OPTIONS: [shared.env.NODE_OPTIONS, `--require ${JSON.stringify(censusProbe)}`,
          `--require ${JSON.stringify(censusErrorProbe)}`].filter(Boolean).join(' ') } };
      ctx.syncMemory.drain();
      ctx.syncMemory.mark(`${kind} PR ${edit.number} census`);
      for (const name of index % 2 ? ['stock', 'shared'] : ['shared', 'stock']) {
        const started = performance.now();
        try {
          const result = name === 'shared'
            ? run(cli, ['sync'], sharedTarget, { permitFailure: true })
            : run(stockCli, ['sync'], stock, { permitFailure: true });
          Object.assign(row, { [`${name}Seconds`]: result.seconds, [`${name}Exit`]: result.status, [`${name}Signal`]: result.signal ?? null });
          if (name === 'shared') row.sharedStderrTail = tail(result.stderr);
        } catch (error) {
          Object.assign(row, { [`${name}Seconds`]: null, [`${name}ElapsedSeconds`]: (performance.now() - started) / 1000,
            [`${name}Error`]: firstLine(error) });
        }
      }
      row.peakRss = ctx.syncMemory.drain().map(({ arm, exit, signal, seconds, maxRssBytes, heapLimitBytes }) =>
        ({ arm, exit, signal, seconds, maxRssBytes, heapLimitBytes }));
      const text = existsSync(recordFile) ? readFileSync(recordFile, 'utf8').trim() : '';
      let syncRecord = null;
      try { syncRecord = text ? JSON.parse(text) : null; } catch { syncRecord = { unreadable: text.slice(0, 200) }; }
      row.syncRecord = syncRecord;
      row.route = syncRecord?.route ?? null;
      row.reason = syncRecord?.reason ?? null;
      // F2 (C2Tester): the keyed attempt was left with no reason code.
      row.noReason = !syncRecord || (row.reason === null && !['keyed', 'unchanged'].includes(row.route));
      row.exits = jsonLines(exitsDir).map(({ class: exitClass, reason, condition, site, sink, syncing }) =>
        ({ class: exitClass, reason, condition, site, sink, syncing }));
      row.selection = jsonLines(probeDir).filter(line => line.kind !== 'wrapped');
      row.selectionWrapped = jsonLines(probeDir).some(line => line.kind === 'wrapped');
      row.errors = jsonLines(errorsDir);
      row.phases = phaseLines(phasesFile);
      const checks = {};
      try {
        const stockDb = new DatabaseSync(join(indexDir(stock), 'codegraph.db'), { readOnly: true });
        try {
          checks.stock = isDeepStrictEqual(fileDifferences(base.manifest.files, stockDb), expected) ? 'PASS' : 'stock indexed the wrong edits';
        } finally { stockDb.close(); }
      } catch (error) { checks.stock = `UNKNOWN: ${firstLine(error)}`; }
      try {
        const status = readShared(shared);
        checks.generation = status.generation === base.manifest.generation ? 'PASS' : 'sync rebased onto another generation';
        const overlays = readdirSync(status.indexPath).filter(name => /^overlay-.+\.db$/.test(name));
        if (overlays.length !== 1) checks.shared = `UNKNOWN: ${overlays.length} overlays`;
        else {
          const attached = ctx.DatabaseConnection.openShared(join(status.indexPath, overlays[0]), base.database);
          try {
            checks.shared = isDeepStrictEqual(fileDifferences(base.manifest.files, attached.getDb(), 'temp'), expected)
              ? 'PASS' : 'shared indexed the wrong edits';
          } finally { attached.close(); }
        }
      } catch (error) { checks.shared = `UNKNOWN: ${firstLine(error)}`; }
      row.indexedEdits = checks;
      // L9F2: after a failed shared sync, sync the same checkout once more (no further edit) and read its status,
      // to see whether the state the failure left behind recovers, fails the same way, or takes another route.
      if (process.env.CG_CENSUS_RESYNC === '1' && row.sharedExit !== 0) {
        const again = { recordFile: join(tmp, 'sync-record-2.json'), errorsDir: join(tmp, 'errors-2'), phasesFile: join(tmp, 'phases-2.jsonl') };
        mkdirSync(again.errorsDir);
        writeFileSync(again.phasesFile, '', { flag: 'wx' });
        const resync = {};
        try {
          const result = run(cli, ['sync'], { ...sharedTarget, env: { ...sharedTarget.env, CODEGRAPH_SYNC_RECORD: again.recordFile,
            CODEGRAPH_SYNC_RECORD_ID: `${kind}-${edit.number}-resync`, CG_CENSUS_ERROR_DIR: again.errorsDir,
            CODEGRAPH_TRACE_SHARED_PHASES: again.phasesFile } }, { permitFailure: true });
          Object.assign(resync, { seconds: result.seconds, exit: result.status, signal: result.signal ?? null, stderrTail: tail(result.stderr) });
        } catch (error) { resync.error = firstLine(error); }
        ctx.syncMemory.drain();
        try { resync.syncRecord = JSON.parse(readFileSync(again.recordFile, 'utf8')); } catch (error) { resync.syncRecord = `UNKNOWN: ${firstLine(error)}`; }
        resync.errors = jsonLines(again.errorsDir);
        resync.phases = phaseLines(again.phasesFile);
        try { const status = readShared(shared); resync.status = { generation: status.generation, differences: status.differences }; }
        catch (error) { resync.status = `UNKNOWN: ${firstLine(error)}`; }
        row.resync = resync;
      }
    } catch (error) {
      row.error = firstLine(error);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    row.endedAt = new Date().toISOString();
    rows.push(row);
    appendFileSync(out, `${JSON.stringify(row)}\n`);
    console.log(`census ${JSON.stringify(row)}`);
  }
  reset();
  const timed = rows.filter(row => row.sharedSeconds > 0 && row.stockSeconds > 0);
  const summary = size => {
    const group = timed.filter(row => size === undefined || row.size === size);
    return { edits: group.length, sharedMedian: middle(group.map(row => row.sharedSeconds)), stockMedian: middle(group.map(row => row.stockSeconds)) };
  };
  record({ kind, census: true, shard: spec, edits: rows.length, timed: timed.length, all: summary(),
    bySize: Object.fromEntries([...new Set(rows.map(row => row.size))].sort((a, b) => a - b).map(size => [size, summary(size)])),
    routes: rows.reduce((counts, row) => ({ ...counts, [`${row.route}|${row.reason}`]: (counts[`${row.route}|${row.reason}`] ?? 0) + 1 }), {}) });
  return null;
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
  if (process.env.CG_CENSUS === '1') return measureEditCensus(ctx, selectedEdits, kind, base, shared, stock, reset, indexDir, record);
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
          ctx.syncMemory.mark(`${label} trial ${trial + 1}${delaySeconds === undefined ? '' : ' delay control'}`);
          for (const name of (index * trialsPerEdit + trial) % 2 ? ['stock', 'shared'] : ['shared', 'stock']) {
            const program = name === 'shared' ? cli : stockCli;
            const result = name === 'shared' && delaySeconds !== undefined
              ? runWithDelay(run, program, ['sync'], targets[name], delaySeconds) : run(program, ['sync'], targets[name]);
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
                compareRows(oracle, graph, 'temp', `${label}: shared vs fresh`, { ...rowOptions, ...publishedRows(ctx) });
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
  // Self-tests time a smaller sample; acceptance uses the pinned shape.
  const { sizes = editSizes, perSize = editsPerSize } = ctx.sampleShape ?? {};
  const count = sizes.length * perSize * trialsPerEdit;
  const stockMedian = median(combine(measured, 'stock'), count);
  const sharedMedian = median(combine(measured, 'shared'), count);
  const bySize = Object.fromEntries(sizes.map(size => {
    const group = measured.filter(edit => edit.size === size);
    const n = perSize * trialsPerEdit;
    return [size, { stockMedian: median(combine(group, 'stock'), n), sharedMedian: median(combine(group, 'shared'), n) }];
  }));
  record({ kind, trialsPerArm: count, stockMedian, sharedMedian, bySize });
  const delaySeconds = marginDelay(stockMedian, sharedMedian);
  const control = measure(delaySeconds);
  assertMarginResolved(() => syncBudget(combine(control, 'stock'), combine(control, 'shared'), count),
    `${kind} all edits`, delaySeconds);
  record({ kind, delaySeconds, controlRejected: true });
  return [`${kind} all edits`, { stock: combine(measured, 'stock'), shared: combine(measured, 'shared') }, count];
}

export function runPerformance(ctx) {
  ctx = withSyncMemory(ctx);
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
      const peakRss = ctx.syncMemory.drain();
      const result = { repo: ctx.repo, base: start, ...summary, ...(peakRss.length ? { peakRss } : {}) };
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
    // `withOracle(census, db)` runs while the fresh index is still open.
    const freshCensus = withOracle => {
      const oracle = arm(`performance-${kind}-status-oracle`);
      const dir = join(checkout, oracle.env.CODEGRAPH_DIR);
      try {
        run(cli, init, oracle);
        const census = freshFileDifferenceCensus(ctx, base, join(dir, 'codegraph.db'), oracle);
        if (withOracle) {
          const db = new DatabaseSync(join(dir, 'codegraph.db'), { readOnly: true });
          try { withOracle(census, db); } finally { db.close(); }
        }
        return census;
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
          compareRows(oracle, actual, 'temp', `${kind} ${edited.length} files: shared vs fresh`, { ...rowOptions, ...publishedRows(ctx) });
          compareRows(oracle, expected, 'main', `${kind} ${edited.length} files: stock vs fresh`, rowOptions);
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
      const overlay = collectProfile(run, scratch, `${kind}-shared`, cli, shared, true);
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
      const threshold = measureEditSample(ctx, selectedEdits, kind, base, latest, shared, stock, checkMode, record);
      if (threshold) thresholds.push(threshold);
      if (kind === 'old-pinned') continue;
    }
    const paths = editableFiles(base.manifest, checkout, unchanged);
    const editCounts = selectedEdits ? [] : (measureFirst ? [1, 30] : [1, 10, 30]).map(n => [n, 0]);
    if (!measureFirst && kind === 'newest' && process.env.CG_CENSUS !== '1') {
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
        const syncShared = delaySeconds === undefined
          ? () => run(cli, ['sync'], shared)
          : () => runWithDelay(run, cli, ['sync'], shared, delaySeconds);
        for (let trial = 0; trial < 5; trial++) {
          ctx.syncMemory.mark(`${label} trial ${trial + 1}${delaySeconds === undefined ? '' : ' delay control'}`);
          if (restoreEstablished) {
            writeFileSync(trialFile, originalBytes);
            restoreEstablished();
            checkIndexedEdits(prior, priorHashes, priorCensus);
          }
          applyEdits(checkout, edited, restoreEstablished ? 'established trial' : `trial-${trial}`);
          const sourceHashes = new Map(priorHashes);
          for (const path of edited) sourceHashes.set(path, hashSource(path));
          for (const name of trial % 2 ? ['stock', 'shared'] : ['shared', 'stock']) {
            const result = name === 'shared' ? syncShared() : run(stockCli, ['sync'], stock);
            samples[name].push(result.seconds);
          }
          // Established trials repeat the same bytes. Other trials repeat
          // only between the ordinary pair and its delayed control.
          const censusKey = restoreEstablished ? 0 : trial;
          const timed = [...prior, ...edited];
          let compared = false;
          if (!trialCensuses.has(censusKey)) {
            assert(delaySeconds === undefined, `UNKNOWN: ${label} has no ordinary fresh census for trial ${trial}`);
            let census;
            if (establishedFreshPath) {
              run(cli, init, establishedFresh);
              const file = join(establishedFreshPath, 'codegraph.db');
              census = freshFileDifferenceCensus(ctx, base, file, establishedFresh);
              establishedOracle = new DatabaseSync(file, { readOnly: true });
            } else {
              // Each ordinary trial's graph is compared with a fresh index of its tree.
              census = freshCensus((fresh, oracle) => {
                checkIndexedEdits(timed, sourceHashes, fresh, oracle);
                compared = true;
              });
            }
            trialCensuses.set(censusKey, census);
          }
          if (!compared) checkIndexedEdits(timed, sourceHashes, trialCensuses.get(censusKey), establishedOracle);
          if (!priorCount) reset();
        }
        ctx.syncMemory.mark(null);
        return samples;
      };
      try {
        const times = timeTrials();
        console.log(`c-r9 ${label}: ${JSON.stringify(times)}`);
        const delaySeconds = marginDelay(median(times.stock), median(times.shared));
        const control = timeTrials(delaySeconds);
        console.log(`c-r9 ${label} measured delay control: ${JSON.stringify({ delaySeconds, ...control })}`);
        assertMarginResolved(() => syncBudget(control.stock, control.shared), label, delaySeconds);
        console.log(`c-r9 ${label}: margin control rejected`);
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
  // A census judges nothing: say so, so that no one reads its exit as a c-r9 verdict.
  assert(process.env.CG_CENSUS !== '1', 'UNKNOWN: census mode (CG_CENSUS=1) makes no c-r9 verdict; read the census lines');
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
