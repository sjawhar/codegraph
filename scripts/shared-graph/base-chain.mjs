import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expectParses } from './acceptance.mjs';
import { publishedBase, updateArgs, updateWriteBytes } from './base-controls.mjs';
import { expectCheckFailure } from './check-failure.mjs';
import { same } from './controls.mjs';
import { compareFilePopulations, indexedFiles } from './fixtures.mjs';
import { checkOrigins, compareRows } from './rows.mjs';

const chainLength = 8;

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

export function runUpdateChain(ctx, { index, selectedSamples, compareCli, readStatus, stableStatus, options }) {
  const { cli, scratch, checkout, repo, from, to, git, scenario, configure } = ctx;
  const commits = updateCommits(git, from, to);
  let parent = ctx.buildBase(from, 'update-chain');
  const store = parent.store;
  const repoDir = parent.repoDir;
  const steps = [];
  let droppedUpdateDetected = false;
  let rejectedUnchangedParse = false;
  for (const [i, commit] of commits.entries()) {
    const label = `chain-${i + 1}`;
    const stepScratch = join(scratch, label);
    mkdirSync(stepScratch);
    ctx.setRevision(commit);
    const builder = ctx.arm(`${label}-builder`, store);
    configure(builder.env, store, repo, checkout);
    const update = index(updateArgs(repo, parent.manifest.generation), builder, `${label}-update`, false);
    const writeBytes = updateWriteBytes(update);
    const candidate = publishedBase(update, repoDir, commit, parent.manifest.generation);
    assert(!steps.some(step => step.generation === candidate.manifest.generation), 'update reused an earlier generation');

    const fresh = ctx.arm(`${label}-fresh`);
    const indexed = ctx.init(fresh, `${label}-fresh`);
    assert(indexed.paths.length > 0, 'UNKNOWN: fresh chain oracle did not parse any files');
    const expected = openPopulationSource(`${label} fresh index`, () =>
      new DatabaseSync(join(checkout, fresh.env.CODEGRAPH_DIR, 'codegraph.db'), { readOnly: true }));
    const actual = new DatabaseSync(candidate.database, { readOnly: true });
    const reader = ctx.arm(`${label}-reader`, store);
    try {
      const parentFiles = parent.manifest.files;
      const targetFiles = [...indexedFiles(expected)];
      const delta = compareFilePopulations(parentFiles, targetFiles);
      const traced = indexed.paths.map(path => relative(checkout, path));
      const expectedParses = traced.filter(path => delta.get(path) === 'A' || delta.get(path) === 'M').sort();
      let unchangedPath;
      if (!rejectedUnchangedParse) {
        const parentPaths = new Set(parentFiles.map(({ path }) => path));
        unchangedPath = traced.find(path => parentPaths.has(path) && !delta.has(path));
      }
      const parserObservation = {
        commit, parent: parent.manifest.generation, generation: candidate.manifest.generation,
        parentFiles: parentFiles.map(({ path, contentHash, size }) => ({ path, contentHash, size })),
        targetFiles, expectedParses, unchangedParserControl: unchangedPath ?? null,
      };
      writeFileSync(join(stepScratch, 'parser-observation.json'), `${JSON.stringify(parserObservation, null, 2)}\n`, { mode: 0o600 });
      expectParses(checkout, update.paths, expectedParses, label);
      if (unchangedPath) {
        const control = `${label} unchanged parser control`;
        const extraParse = [...update.paths, join(checkout, unchangedPath)];
        assert.deepEqual(extraParse.map(path => relative(checkout, path)).sort(), [...expectedParses, unchangedPath].sort());
        expectCheckFailure(() => expectParses(checkout, extraParse, expectedParses, control),
          'PARSED_FILES', { check: 'acceptance.parse-trace' });
        rejectedUnchangedParse = true;
        console.log(`c-r11 ${label}: extra unchanged parser entry rejected`);
      }
      if (!droppedUpdateDetected && delta.size) {
        const stale = new DatabaseSync(parent.database, { readOnly: true });
        try {
          const failure = expectCheckFailure(() => compareRows(expected, stale, 'main', 'dropped update', { only: ['files'] }),
            'ROW_MISMATCH', { check: 'rows.payload' });
          assert.equal(failure.detail.table, 'files');
          droppedUpdateDetected = true;
          console.log(`c-r2 ${label}: the previous generation without this update failed the comparison`);
        } finally { stale.close(); }
      }
      const counts = compareRows(expected, actual, 'main', label);
      checkOrigins(actual, 'main', label);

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
  }
  assert(droppedUpdateDetected, 'UNKNOWN: no chain update had indexed differences to drop');
  assert(rejectedUnchangedParse, 'UNKNOWN: no unchanged indexed file appeared in a fresh chain parser trace');
  assert(steps.some(step => step.changedSample), 'UNKNOWN: no read sample came from a changed file');
  writeFileSync(join(scratch, 'base-update-chain.json'), `${JSON.stringify(steps, null, 2)}\n`);
  console.log(`c-r2 chain: all ${steps.length} updated generations matched fresh rows and release CLI output`);
}
