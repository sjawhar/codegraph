import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expectParses } from './acceptance.mjs';
import { publishedBase, updateArgs, updateWriteBytes } from './base-controls.mjs';
import { same } from './controls.mjs';
import { compareFilePopulations, indexedFiles } from './fixtures.mjs';
import { checkEdgeControl, checkOrigins, compareRows } from './rows.mjs';

const chainLength = 8;
const rawFactsPreload = fileURLToPath(new URL('./raw-file-facts.cjs', import.meta.url));

function openPopulationSource(label, open) {
  try {
    return open();
  } catch (cause) {
    throw new Error(`UNKNOWN: could not open ${label}: ${cause.message}`, { cause });
  }
}

export function updateCommits(git, from, to) {
  const history = git('rev-list', '--first-parent', '--reverse', `${from}..${to}`).split('\n').filter(Boolean);
  assert(history.length >= chainLength, 'UNKNOWN: pinned span has fewer than eight first-parent commits');
  assert.equal(git('rev-parse', `${history[0]}^1`), from, 'first pin is outside the last pin’s first-parent history');
  assert.equal(history.at(-1), to);
  return Array.from({ length: chainLength }, (_, step) => history[Math.ceil((step + 1) * history.length / chainLength) - 1]);
}

export function classifyUpdateParses(before, target, traced) {
  const differences = compareFilePopulations(before, target);
  const prior = new Map(before.map(file => [file.path, file.rawFacts]));
  const current = new Map(target.map(file => [file.path, file.rawFacts]));
  assert([...prior.values(), ...current.values()].every(digest => /^[a-f0-9]{64}$/.test(digest)),
    'UNKNOWN: missing fresh raw extraction census');
  assert(new Set(traced).size === traced.length, 'UNKNOWN: fresh index repeated a parser entry');
  const retainedExtractionChanges = [];
  const expectedParses = [];
  for (const file of traced) {
    assert(current.has(file), `UNKNOWN: fresh parser entry ${file} has no indexed file row`);
    if (differences.get(file) === 'A' || differences.get(file) === 'M') expectedParses.push(file);
    else if (prior.get(file) !== current.get(file)) {
      retainedExtractionChanges.push(file);
      expectedParses.push(file);
    }
  }
  return { differences, expectedParses: expectedParses.sort(), retainedExtractionChanges: retainedExtractionChanges.sort() };
}

function freshChainOracle(ctx, label) {
  const arm = ctx.arm(label);
  const rawPath = join(ctx.scratch, `${label}.raw-files.json`);
  const indexed = ctx.init({
    ...arm,
    env: {
      ...arm.env, NODE_OPTIONS: `--require ${JSON.stringify(rawFactsPreload)}`,
      CODEGRAPH_HARNESS_RAW_FILE_FACTS: JSON.stringify({ dist: ctx.dist, output: rawPath }),
    },
  }, label);
  assert(indexed.paths.length > 0, 'UNKNOWN: fresh chain oracle did not parse any files');
  const rawFiles = openPopulationSource(`${label} raw extraction census`, () => JSON.parse(readFileSync(rawPath, 'utf8')));
  const db = openPopulationSource(`${label} fresh index`, () =>
    new DatabaseSync(join(ctx.checkout, arm.env.CODEGRAPH_DIR, 'codegraph.db')));
  try {
    const files = rawFiles.map(({ path, contentHash, size }) => ({ path, contentHash, size }));
    assert.deepEqual(files, [...indexedFiles(db)].map(row => ({ ...row })), `${label}: raw extraction file population differs from the fresh index`);
  } catch (error) {
    db.close();
    throw error;
  }
  return { arm, db, indexed, rawFiles, rawPath };
}

function changedSymbol(oracle, differences) {
  const byFile = oracle.prepare(`SELECT n.name AS symbol, n.file_path AS file FROM nodes n
    WHERE n.file_path = ? AND n.kind IN ('function', 'method', 'class')
      AND n.name GLOB '[a-zA-Z]*' AND n.name NOT GLOB '*[^a-zA-Z0-9_]*'
      AND NOT EXISTS (SELECT 1 FROM nodes other WHERE other.name = n.name AND other.id <> n.id)
    ORDER BY length(n.name) DESC, n.name LIMIT 1`);
  for (const [file, kind] of differences) {
    if (kind === 'D') continue;
    const sample = byFile.get(file);
    if (sample) return sample;
  }
  return null;
}

function checkMissingSample(ctx, fresh, reader, sample, scratch, i) {
  const { symbol, file } = sample;
  const cases = [
    ['query', symbol, '--json'], ['query', symbol], ['explore', symbol], ['context', symbol],
    ['node', '--file', file, '--limit', '20'], ['affected', file, '--json'],
    ...['node', 'callers', 'callees', 'impact', 'implementations'].map(action => [action, symbol, '--file', file]),
  ];
  for (const [j, args] of cases.entries()) {
    const expected = ctx.run(ctx.cli, args, fresh, { permitFailure: true });
    const actual = ctx.run(ctx.cli, args, reader, { permitFailure: true });
    if (j === 0) {
      assert.equal(expected.status, 0, 'UNKNOWN: fresh query failed for a missing fixed sample');
      assert(!JSON.parse(expected.stdout).some(({ node }) => node.name === symbol && node.filePath === file));
    }
    if (!same(expected, actual)) {
      for (const [arm, result] of [['fresh', expected], ['updated', actual]]) {
        writeFileSync(join(scratch, `absent-${i}-${j}-${arm}.stdout`), result.stdout);
        writeFileSync(join(scratch, `absent-${i}-${j}-${arm}.stderr`), result.stderr);
      }
    }
    assert(same(expected, actual), `chain ${args.join(' ')}: absent fixed sample differs from fresh; exits ${expected.status}/${actual.status}`);
  }
}

function checkRepositoryIdentity(ctx, parent, repositoryId) {
  const { cli, repo, checkout, configure, run, scratch } = ctx;
  const label = 'chain-wrong-repository-id';
  const builder = ctx.arm(label, parent.store);
  const otherId = repositoryId === 1 ? 2 : 1;
  configure(builder.env, parent.store, repo, checkout, otherId);
  const trace = join(scratch, `${label}.parse`);
  writeFileSync(trace, '', { flag: 'wx', mode: 0o600 });
  builder.env.CODEGRAPH_TRACE_PARSE = trace;
  const bases = join(parent.repoDir, 'bases');
  const generations = readdirSync(bases).sort();
  assert(generations.includes(parent.manifest.generation), 'UNKNOWN: repository ID control lacks the installed parent');
  const rejected = run(cli, updateArgs(repo, parent.manifest.generation), builder, { permitFailure: true });
  assert.equal(rejected.status, 1, 'wrong repository ID did not cause an update refusal');
  assert.match(rejected.stderr.toString(), /Parent base has a different GitHub repository ID/);
  assert(!rejected.stderr.includes('CODEGRAPH_TRACE_PARSE is incomplete'), 'UNKNOWN: wrong repository ID parser trace is incomplete');
  expectParses(builder.cwd, readFileSync(trace, 'utf8').split('\n').filter(Boolean), [], label);
  assert.equal(rejected.stdout.length, 0, 'wrong repository ID returned a published manifest');
  assert.deepEqual(readdirSync(bases).sort(), generations, 'wrong repository ID changed the installed generations');
  assert.equal(readFileSync(join(parent.repoDir, 'newest'), 'utf8').trim(), parent.manifest.generation);
  console.log('c-r11 chain-1: a different repository ID was refused before parsing or publication');
}

export function runUpdateChain(ctx, { index, selectedSamples, compareCli, readStatus, stableStatus, options }) {
  const { cli, scratch, checkout, repo, repositoryId, from, to, git, scenario, configure } = ctx;
  const commits = updateCommits(git, from, to);
  let parent = ctx.buildBase(from, 'update-chain');
  const store = parent.store;
  const repoDir = parent.repoDir;
  const initial = freshChainOracle(ctx, 'chain-initial-fresh');
  initial.db.close();
  rmSync(join(checkout, initial.arm.env.CODEGRAPH_DIR), { recursive: true });
  let previousRawFiles = initial.rawFiles;
  let previousRawPath = initial.rawPath;
  const steps = [];
  let droppedUpdateDetected = false;
  let rejectedUnchangedParse = false;
  for (const [i, commit] of commits.entries()) {
    const label = `chain-${i + 1}`;
    const stepScratch = join(scratch, label);
    mkdirSync(stepScratch);
    ctx.setRevision(commit);
    if (i === 0 && repositoryId !== undefined) checkRepositoryIdentity(ctx, parent, repositoryId);
    const builder = ctx.arm(`${label}-builder`, store);
    configure(builder.env, store, repo, checkout, repositoryId);
    const update = index(updateArgs(repo, parent.manifest.generation), builder, `${label}-update`, false);
    const writeBytes = updateWriteBytes(update);
    const candidate = publishedBase(update, repoDir, commit, parent.manifest.generation);
    assert.equal(candidate.manifest.repo, repo);
    assert.equal(candidate.manifest.repositoryId, repositoryId, `${label}: update manifest has a different GitHub repository ID`);
    assert(!steps.some(step => step.generation === candidate.manifest.generation), 'update reused an earlier generation');

    const { arm: fresh, db: expected, indexed, rawFiles, rawPath } = freshChainOracle(ctx, `${label}-fresh`);
    const actual = new DatabaseSync(candidate.database, { readOnly: true });
    const reader = ctx.arm(`${label}-reader`, store);
    try {
      const traced = indexed.paths.map(path => relative(checkout, path));
      const { differences: delta, expectedParses, retainedExtractionChanges } = classifyUpdateParses(previousRawFiles, rawFiles, traced);
      const expectedPaths = new Set(expectedParses);
      const unchangedPath = rejectedUnchangedParse ? undefined : traced.find(path => !expectedPaths.has(path));
      const parserObservation = {
        commit, parent: parent.manifest.generation, generation: candidate.manifest.generation,
        parentFiles: previousRawFiles.map(({ path, contentHash, size }) => ({ path, contentHash, size })),
        targetFiles: rawFiles.map(({ path, contentHash, size }) => ({ path, contentHash, size })),
        rawFactsBefore: basename(previousRawPath), rawFactsAfter: basename(rawPath),
        retainedExtractionChanges, expectedParses, unchangedParserControl: unchangedPath ?? null,
      };
      writeFileSync(join(stepScratch, 'parser-observation.json'), `${JSON.stringify(parserObservation, null, 2)}\n`, { mode: 0o600 });
      const counts = compareRows(expected, actual, 'main', label);
      if (i === 0) {
        checkEdgeControl(actual, expected);
        console.log(`c-r2 ${label}: an omitted edge failed the fresh graph comparison`);
      }
      checkOrigins(actual, 'main', label);
      expectParses(checkout, update.paths, expectedParses, label);
      if (unchangedPath) {
        const control = `${label} unchanged parser control`;
        assert.throws(() => expectParses(checkout, [...update.paths, join(checkout, unchangedPath)], expectedParses, control),
          {
            code: 'ERR_ASSERTION',
            actual: [...expectedParses, unchangedPath].sort(),
            expected: expectedParses,
            operator: 'deepStrictEqual',
          });
        rejectedUnchangedParse = true;
        console.log(`c-r11 ${label}: extra unchanged parser entry rejected`);
      }
      if (!droppedUpdateDetected && delta.size) {
        const stale = new DatabaseSync(parent.database, { readOnly: true });
        try {
          assert.throws(() => compareRows(expected, stale, 'main', 'dropped update', { only: ['files'] }),
            { message: /^dropped update: files payload mismatch/ });
          droppedUpdateDetected = true;
          console.log(`c-r2 ${label}: the previous generation without this update failed the comparison`);
        } finally { stale.close(); }
      }

      const initialized = ctx.init(reader, `${label}-reader`);
      expectParses(checkout, initialized.paths, [], `${label} read arm`);
      const freshStatus = readStatus(cli, fresh, checkout, label).status;
      const readerStatus = ctx.readShared(reader);
      assert.equal(freshStatus.mode, undefined, 'fresh chain oracle used shared mode');
      assert.equal(readerStatus.generation, candidate.manifest.generation);
      assert.equal(readerStatus.differences, 0, 'read arm can hide a base discrepancy with an overlay');
      assert.deepEqual(stableStatus(readerStatus), stableStatus(freshStatus), `${label} logical status differs`);

      const present = [], absent = [];
      const definition = expected.prepare('SELECT 1 FROM nodes WHERE name = ? AND file_path = ? LIMIT 1');
      for (const sample of scenario.samples) {
        if (!definition.get(sample.symbol, sample.file)) absent.push(sample);
        else present.push(commit === to ? sample : { ...sample, affected: undefined });
      }
      assert(present.length, `UNKNOWN: no fixed read samples indexed at ${label}`);
      const changed = changedSymbol(expected, delta);
      if (changed && !present.some(({ symbol, file }) => symbol === changed.symbol && file === changed.file)) present.push(changed);
      const samples = selectedSamples(options, { samples: present }, expected);
      compareCli(cli, stepScratch, [fresh, reader], samples);
      absent.forEach((sample, index) => checkMissingSample(ctx, fresh, reader, sample, stepScratch, index));
      const record = { commit, generation: candidate.manifest.generation, parent: candidate.manifest.parent,
        rows: counts, parsed: update.paths.length, fixedSamples: scenario.samples.length, absentSamples: absent.length,
        changedSample: changed !== null, write_bytes: writeBytes };
      console.log(`c-r2 ${label}: ${JSON.stringify(record)}`);
      steps.push(record);
    } finally {
      actual.close();
      expected.close();
    }
    rmSync(join(checkout, fresh.env.CODEGRAPH_DIR), { recursive: true });
    rmSync(join(checkout, reader.env.CODEGRAPH_DIR), { recursive: true });
    parent = candidate;
    previousRawFiles = rawFiles;
    previousRawPath = rawPath;
  }
  assert(droppedUpdateDetected, 'UNKNOWN: no chain update had indexed differences to drop');
  assert(rejectedUnchangedParse, 'UNKNOWN: no unchanged indexed file appeared in a fresh chain parser trace');
  assert(steps.some(step => step.changedSample), 'UNKNOWN: no read sample came from a changed file');
  writeFileSync(join(scratch, 'base-update-chain.json'), `${JSON.stringify(steps, null, 2)}\n`);
  console.log(`c-r2 chain: all ${steps.length} updated generations matched fresh rows and release CLI output`);
}
