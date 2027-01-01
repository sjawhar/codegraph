import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import {
  appendFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CheckFailure, isCheckFailure } from './check-failure.mjs';
import { Fixture, REPO, Unknown } from './repair-fixture.mjs';
import { assertRunFinished } from './sync-memory.mjs';

const initArgs = ['init', '--yes', '--local-only'];
const statusArgs = ['status', '--json'];
const gitStatusArgs = ['status', '--porcelain=v1', '--untracked-files=all'];
const inputPreload = fileURLToPath(new URL('./input-control-preload.cjs', import.meta.url));
const faultsPreload = fileURLToPath(new URL('./faults.cjs', import.meta.url));

export class InputFixture extends Fixture {
  constructor(scratch, name, files, cli) {
    super(scratch, name, files, { cli });
    this.name = name;
    this.repoDir = join(this.store, REPO);
    this.baseSource = join(this.repoDir, 'source');
    this.evidence = {};
  }

  operation(cwd, label, args, { extra, program = this.cli } = {}) {
    const result = spawnSync(program, args, { cwd, env: this.env(cwd, extra), timeout: 120_000 });
    const stdout = join(this.root, `${label}.stdout`);
    const stderr = join(this.root, `${label}.stderr`);
    const exit = join(this.root, `${label}.exit.json`);
    writeFileSync(stdout, result.stdout ?? Buffer.alloc(0));
    writeFileSync(stderr, result.stderr ?? Buffer.alloc(0));
    writeFileSync(exit, JSON.stringify({ status: result.status, signal: result.signal, error: result.error?.code }) + '\n');
    this.streams.push({ label, program, args, cwd, status: result.status, stdout, stderr, exit });
    // A shared sync or init that dies is FAIL SYNC_ABORTED (C26), not UNKNOWN.
    if (program === this.cli) {
      assertRunFinished(args, { cwd, env: this.env(cwd, extra) }, result, { at: label, arm: basename(cwd), fixture: this });
    }
    this.see(!result.error && result.signal === null && Number.isInteger(result.status),
      `${label} did not complete (${result.error?.code ?? result.signal ?? result.status})`);
    return result;
  }

  see(condition, message) {
    if (!condition) throw new Unknown(message, this);
  }

  fail(code, check, path, message) {
    const error = new CheckFailure(code, { subject: this.name, path }, message, { check: `inputs.${this.name}-${check}` });
    error.fixture = this;
    throw error;
  }

  json(result, label) {
    this.see(result.status === 0, `${label} exited ${result.status}`);
    try {
      return JSON.parse(result.stdout.toString());
    } catch {
      throw new Unknown(`${label} did not return JSON`, this);
    }
  }

  worktree(path) {
    mkdirSync(dirname(path), { recursive: true });
    this.git(this.source, ['worktree', 'add', '-q', '--detach', path, 'HEAD']);
    return path;
  }

  ignore(...paths) {
    const exclude = this.git(this.source, ['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude']).trimEnd();
    appendFileSync(exclude, paths.map((path) => `\n/${path}\n`).join(''));
  }

  clean(cwd, ...paths) {
    const status = this.git(cwd, gitStatusArgs);
    this.see(status === '', `${cwd} has another Git change: ${status.trimEnd()}`);
    for (const path of paths) {
      this.see(this.git(cwd, ['check-ignore', '--', path]) === `${path}\n`, `${path} was not ignored in ${cwd}`);
    }
  }

  manifestWitnesses() {
    try {
      const manifest = JSON.parse(readFileSync(this.manifestPath, 'utf8'));
      this.see(Number.isSafeInteger(manifest.engine?.resolutionInputs) && manifest.engine.resolutionInputs > 0 &&
        Array.isArray(manifest.resolutionInputs) && manifest.resolutionInputs.length > 0,
      'the base manifest did not contain a populated input witness set');
      return manifest.resolutionInputs;
    } catch (error) {
      if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
      throw new Unknown('the published manifest could not be read', this);
    }
  }

  witness(witnesses, operation) {
    this.see(Array.isArray(witnesses), `missing witnesses for ${JSON.stringify(operation)}`);
    const matches = witnesses.filter((witness) => isDeepStrictEqual(witness?.op, operation));
    this.see(matches.length === 1 && typeof matches[0].digest === 'string' && /^[a-f0-9]{64}$/.test(matches[0].digest),
      `expected one input digest for ${JSON.stringify(operation)}, found ${matches.length}`);
    return matches[0];
  }

  build(options) {
    const result = this.operation(this.source, 'base-build', ['base', 'build', '--repo', REPO], options);
    this.see(result.status === 0, `base build exited ${result.status}`);
    const newest = join(this.repoDir, 'newest');
    this.see(statSync(newest, { throwIfNoEntry: false })?.isFile(), 'base build did not produce a newest pointer');
    this.generation = readFileSync(newest, 'utf8').trim();
    this.see(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(this.generation), 'base build did not publish a generation');
    this.manifestPath = join(this.repoDir, 'bases', this.generation, 'manifest.json');
    this.evidence.manifest = this.manifestPath;
  }

  attach(options) {
    const result = this.operation(this.checkout, 'shared-init', initArgs, options);
    this.see(result.status === 0, `shared init exited ${result.status}`);
    const status = this.sharedStatus('shared-status-before');
    this.see(status.state === 'ready' && status.initialized === true && status.differences === 0,
      'shared init did not attach the unchanged base');
  }

  sharedStatus(label) {
    const status = this.json(this.operation(this.checkout, label, statusArgs), label);
    this.see(status?.mode === 'shared' && status.repo === REPO && status.generation === this.generation,
      `${label} did not observe the built shared generation`);
    return status;
  }

  initFresh(cwd, label, extra = {}) {
    const standalone = { XDG_CONFIG_HOME: this.freshXdg, CODEGRAPH_SHARED_CONFIG: '', ...extra };
    const result = this.operation(cwd, `${label}-init`, initArgs, { extra: standalone });
    this.see(result.status === 0, `${label} init exited ${result.status}`);
    const status = this.json(this.operation(cwd, `${label}-status`, statusArgs, { extra: standalone }), `${label}-status`);
    this.see(status?.initialized === true && status.mode !== 'shared' && status.fileCount > 0,
      `${label} did not observe a populated standalone index`);
  }

  call(cwd, label, { symbol, file }) {
    return this.operation(cwd, label, ['callees', symbol, ...(file === undefined ? [] : ['--file', file]), '--json'], {
      extra: cwd === this.checkout ? undefined : { XDG_CONFIG_HOME: this.freshXdg, CODEGRAPH_SHARED_CONFIG: '' },
    });
  }

  calls(result, label, { symbol, file, definitionFiles = [file], kind }) {
    const answer = this.json(result, label);
    this.see(answer?.symbol === symbol && answer.file === file && answer.filteredOut === false &&
      answer.truncated === false && Array.isArray(answer.targets) && answer.targets.length === definitionFiles.length &&
      Array.isArray(answer.definitions) && answer.definitions.length === definitionFiles.length &&
      Array.isArray(answer.callees) && answer.callees.length === answer.total,
    `${label} did not observe a complete call answer for ${symbol}`);
    const endpoints = [];
    for (const [index, target] of answer.targets.entries()) {
      const definition = answer.definitions[index];
      this.see(target?.name === symbol && target.filePath === definitionFiles[index] &&
        (kind === undefined || target.kind === kind) && typeof target.id === 'string' &&
        isDeepStrictEqual(definition?.definition, target) && Array.isArray(definition.callees) && Array.isArray(definition.edges) &&
        definition.truncated === false && definition.total === definition.callees.length &&
        definition.callees.every((row) => typeof row?.id === 'string' && typeof row.name === 'string' && typeof row.filePath === 'string' &&
          definition.edges.some((edge) => edge?.target === row.id)) &&
        definition.edges.every((edge) => edge?.source === target.id && edge.kind === 'calls' &&
          definition.callees.some((row) => row.id === edge.target)),
      `${label} did not observe call edges from ${symbol} in ${definitionFiles[index]}`);
      endpoints.push(...definition.callees.map(({ name, filePath }) => [name, filePath]));
    }
    this.see(isDeepStrictEqual(answer.callees.map((row) => [row?.name, row?.filePath]), endpoints),
      `${label} call endpoints differed between the summary and their definitions`);
    return endpoints;
  }

  expectedCalls(cwd, label, probe, expected) {
    const result = this.call(cwd, label, probe);
    const targets = this.calls(result, label, probe);
    this.evidence[label] = targets;
    this.see(isDeepStrictEqual(targets, expected), `${label} found ${JSON.stringify(targets)}; expected ${JSON.stringify(expected)}`);
    return result;
  }

  sameRead(expected, actual, path, label) {
    if (!sameBytes(expected, actual)) {
      this.fail('BYTE_MISMATCH', 'read-parity', path, `${label} differed in stdout, stderr or exit status`);
    }
  }

  // Each probe carries `fresh`, its read of a fresh index of the changed tree.
  // A shared read that answers must equal it, and must not answer while the
  // checkout needs a rebase. Returns 'tracked' when the shared checkout synced
  // the change and every read equals the fresh one (no read was stale, so the
  // refusal requirement does not apply), and 'refused' for a full refusal.
  refuse(path, probes, expectedReasons, prefix = 'shared') {
    this.see(probes.every((probe) => probe.fresh), `${prefix} refusal has no fresh read of the changed tree to compare`);
    const sync = this.operation(this.checkout, `${prefix}-sync`, ['sync']);
    const reads = probes.map((probe) => this.call(this.checkout, `${prefix}-after-${probe.label ?? probe.symbol}`, probe));
    const status = this.sharedStatus(`${prefix}-status-after`);
    this.evidence[`${prefix}-refusal`] = status.refusal;
    const served = reads.filter((read) => read.status === 0);
    if (served.length > 0 && status.state !== 'ready') {
      this.fail('STALE_READ', 'refusal', path, `a shared read answered while the checkout was ${status.state}`);
    }
    if (reads.some((read, index) => read.status === 0 && !sameBytes(probes[index].fresh, read))) {
      this.fail('STALE_READ', 'refusal', path, 'a shared read after the off-model input change differs from a fresh index of it');
    }
    if (sync.status === 0 || status.state === 'ready') {
      this.see(sync.status === 0 && status.state === 'ready' && status.initialized === true && served.length === reads.length,
        `${prefix} neither refused the input change nor served every read (sync exit ${sync.status}, ` +
        `${String(status.state)}, ${served.length} of ${reads.length} reads answered)`);
      this.evidence[`${prefix}-outcome`] = 'tracked';
      return 'tracked';
    }
    this.see(status.state === 'needs-rebase' && status.initialized === false && expectedReasons.includes(status.refusal),
      `${prefix} did not report a refusal for the intended input (${String(status.state)} ${String(status.refusal)})`);
    const rejected = (result, action) => result.status === 1 && result.stdout.length === 0 &&
      result.stderr.toString().trimEnd() === `✗ ${action}: needs-rebase: ${status.refusal}`;
    this.see(rejected(sync, 'Failed to sync') && reads.every((read) => rejected(read, 'callees failed')),
      `${prefix} did not preserve the same needs-rebase refusal in sync and all reads`);
    this.evidence[`${prefix}-outcome`] = 'refused';
    return 'refused';
  }

  order(cwd, label, order) {
    const directory = join(realpathSync(cwd), 'src');
    const receipt = join(this.root, `${label}.order.jsonl`);
    this.evidence[`${label}-order`] = receipt;
    const extra = {
      NODE_OPTIONS: `--require ${JSON.stringify(inputPreload)}`,
      CODEGRAPH_INPUT_CONTROL_ORDER: JSON.stringify({ directory, order, receipt }),
    };
    const verify = () => {
      const records = jsonLines(this, receipt);
      this.see(records.length > 0 && records.every((row) => row.directory === directory &&
        Number.isSafeInteger(row.pid) && Number.isSafeInteger(row.threadId) && isDeepStrictEqual(row.names, order)),
      `${label} did not record the requested project listing order`);
    };
    return { extra, verify };
  }

  sampleDerived(cwd, label, sealed, extra) {
    const bundle = join(dirname(realpathSync(this.cli)), '..');
    const reader = join(bundle, 'lib', 'dist', 'resolution', 'input-reader.js');
    this.see(statSync(reader, { throwIfNoEntry: false })?.isFile(), 'the archive did not contain its v4 input reader');
    const observe = String.raw`
const { createInputReader, replayInput } = require(process.argv[1]);
const sealed = JSON.parse(process.argv[2]);
const records = [];
const answer = createInputReader(process.cwd(), (record) => records.push(record))
  .derived(sealed.op.name, sealed.op.path, sealed.op);
console.log(JSON.stringify({ answer: answer instanceof Map ? [...answer] : answer, records,
  replaySealed: replayInput(process.cwd(), sealed) }));`;
    const result = this.operation(cwd, label, ['-e', observe, reader, JSON.stringify(sealed)], {
      extra, program: join(bundle, 'node'),
    });
    return this.json(result, label);
  }
}

const sameBytes = (expected, actual) => expected.status === actual.status &&
  expected.stdout.equals(actual.stdout) && expected.stderr.equals(actual.stderr);

function supportedUntracked(scratch, cli) {
  const file = 'untracked.ts';
  const probe = { symbol: 'entry', file: 'main.ts' };
  const fixture = new InputFixture(scratch, 'supported-untracked', {
    'main.ts': "import { ready } from './untracked';\nexport function entry() { return ready(); }\n",
  }, cli);
  fixture.build();
  fixture.attach();
  fixture.expectedCalls(fixture.checkout, 'shared-before', probe, []);
  for (const cwd of [fixture.checkout, fixture.fresh]) {
    writeFileSync(join(cwd, file), 'export function ready() { return 3; }\n');
    fixture.see(fixture.git(cwd, gitStatusArgs) === `?? ${file}\n`, `${file} was not the only Git change in ${cwd}`);
  }
  const expected = [['ready', file]];
  fixture.initFresh(fixture.fresh, 'fresh-after');
  const fresh = fixture.expectedCalls(fixture.fresh, 'fresh-after', probe, expected);
  const sync = fixture.operation(fixture.checkout, 'shared-sync', ['sync']);
  const shared = fixture.call(fixture.checkout, 'shared-after', probe);
  const status = fixture.sharedStatus('shared-status-after');
  if ((sync.status === 1 || shared.status === 1) && status.state === 'needs-rebase' && status.initialized === false) {
    fixture.fail('FALSE_REFUSAL', 'sync', file, 'the shared checkout refused the supported untracked source addition');
  }
  fixture.see(sync.status === 0 && shared.status === 0 && status.state === 'ready' && status.initialized === true,
    'the supported untracked sync and read did not complete on the shared index');
  const targets = fixture.calls(shared, 'shared-after', probe);
  fixture.evidence['shared-after'] = targets;
  if (!isDeepStrictEqual(targets, expected)) {
    fixture.fail('STALE_READ', 'target', file, 'the shared call did not reach the untracked function present in the fresh graph');
  }
  fixture.see(status.differences === 1, 'shared status did not account for the one supported addition');
  fixture.sameRead(fresh, shared, file, 'fresh and shared callees after the addition');
  return fixture;
}

function packageLocation(scratch, cli) {
  const packageName = 'react-hook-form';
  const probe = { symbol: 'entry', file: 'main.ts' };
  const fixture = new InputFixture(scratch, 'package-location', {
    [probe.file]: "import { useForm } from 'react-hook-form';\nexport function entry() { return useForm(); }\n",
    'decoy.ts': 'export function useForm() { return 42; }\n',
  }, cli);
  const linkPath = `node_modules/${packageName}`;
  fixture.ignore('node_modules/');
  const packageFiles = {
    'package.json': JSON.stringify({ name: packageName, version: '1.0.0', types: 'index.d.ts' }),
    'index.d.ts': 'export declare function useForm(): number;\n',
  };
  const sibling = join(fixture.root, 'sibling', packageName);
  const registry = join(fixture.root, 'registry', linkPath);
  for (const target of [sibling, registry]) putFiles(target, packageFiles);

  function retarget(cwd, target) {
    mkdirSync(join(cwd, 'node_modules'), { recursive: true });
    const staged = join(cwd, 'node_modules', '.retarget');
    symlinkSync(target, staged, 'dir');
    const link = join(cwd, linkPath);
    renameSync(staged, link);
    fixture.clean(cwd, linkPath);
    const entries = readdirSync(link).sort();
    fixture.see(realpathSync(link) === target && isDeepStrictEqual(readdirSync(dirname(link)), [packageName]) &&
      isDeepStrictEqual(entries, Object.keys(packageFiles).sort()), `${cwd} did not expose only the intended package entries`);
    return entries.map((entry) => [entry, readFileSync(join(link, entry))]);
  }

  const freshBefore = fixture.worktree(join(fixture.root, 'fresh-before'));
  const before = retarget(fixture.checkout, sibling);
  fixture.see(isDeepStrictEqual(retarget(freshBefore, sibling), before), 'the fresh sibling package listing or bytes differed');
  fixture.build();
  fixture.attach();
  fixture.initFresh(freshBefore, 'fresh-before');
  const expectedBefore = [['useForm', 'decoy.ts']];
  const original = fixture.expectedCalls(freshBefore, 'fresh-before', probe, expectedBefore);
  const sharedBefore = fixture.expectedCalls(fixture.checkout, 'shared-before', probe, expectedBefore);
  fixture.sameRead(original, sharedBefore, probe.file, 'fresh and shared callees with the sibling link');

  const after = retarget(fixture.checkout, registry);
  fixture.see(isDeepStrictEqual(before, after) && isDeepStrictEqual(retarget(fixture.fresh, registry), after),
    'the registry retarget changed a visible entry or file byte');
  fixture.evidence.retarget = { before: sibling, after: registry, entries: after.map(([entry]) => entry), equalBytes: true };
  fixture.initFresh(fixture.fresh, 'fresh-after');
  const fresh = fixture.expectedCalls(fixture.fresh, 'fresh-after', probe, []);
  fixture.refuse(linkPath, [{ ...probe, fresh }], [`input derived ${probe.file}`]);

  const operation = { op: 'derived', name: 'package-location', path: probe.file, profile: 'resolver', packageName };
  const sealed = fixture.witness(fixture.manifestWitnesses(), operation);
  retarget(fixture.checkout, sibling);
  const siblingObservation = fixture.sampleDerived(fixture.checkout, 'sibling-input', sealed);
  retarget(fixture.checkout, registry);
  const registryObservation = fixture.sampleDerived(fixture.checkout, 'registry-input', sealed);
  const registryWitness = fixture.witness(registryObservation?.records ?? [], operation);
  const siblingWitness = fixture.witness(siblingObservation?.records ?? [], operation);
  fixture.evidence.witnesses = { sealed, sibling: siblingObservation, registry: registryObservation };
  fixture.see(siblingObservation.answer === null && registryObservation.answer === packageName && siblingObservation.replaySealed === true,
    'the archive reader did not identify the two package locations and replay the sealed sibling digest');
  if (siblingWitness.digest !== sealed.digest || registryWitness.digest === sealed.digest || registryObservation.replaySealed !== false) {
    fixture.fail('STALE_READ', 'digest', linkPath, 'the package-location digest did not distinguish the registry copy from the sibling link');
  }
  return fixture;
}

function putFiles(root, files) {
  for (const [file, body] of Object.entries(files)) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
}

function workspaceExportsOrder(scratch, cli) {
  const member = 'members/pkg/package.json';
  const probe = { symbol: 'runChoice', file: 'src/main.ts' };
  const files = {
    'package.json': '{"name":"project-inputs","workspaces":["members/*"]}\n',
    [probe.file]: "import { choose } from 'pkg/x/a.js';\nexport function runChoice() { return choose(); }\n",
    'members/pkg/wide/a.js': 'export function choose() { return 1; }\n',
    'members/pkg/narrow/a.js': 'export function choose() { return 2; }\n',
  };
  // Keep member metadata outside the independent framework discovery sample.
  for (let index = 0; index < 24; index++) {
    const app = `app${String(index).padStart(2, '0')}`;
    files[`${app}/package.json`] = '{}\n';
    files[`${app}/entry.ts`] = `export const fixture${index} = ${index};\n`;
  }
  const fixture = new InputFixture(scratch, 'workspace-exports-order', files, cli);
  const exports = [['./x/*', './wide/*'], ['./x/*.js', './narrow/*.js']];
  const manifest = (entries) => JSON.stringify({ name: 'pkg', exports: Object.fromEntries(entries) }) + '\n';
  const before = manifest(exports);
  const after = manifest([...exports].reverse());
  fixture.see(before !== after && isDeepStrictEqual(JSON.parse(before), JSON.parse(after)),
    'the workspace manifests did not differ only in export declaration order');
  fixture.ignore(member);
  const base = fixture.worktree(fixture.baseSource);
  for (const cwd of [base, fixture.checkout, fixture.fresh]) {
    putFiles(cwd, { [member]: before });
    fixture.clean(cwd, member);
  }
  fixture.build();
  fixture.attach();
  fixture.initFresh(fixture.fresh, 'fresh-before');
  const wide = [['choose', 'members/pkg/wide/a.js']];
  const original = fixture.expectedCalls(fixture.fresh, 'fresh-before', probe, wide);
  const shared = fixture.expectedCalls(fixture.checkout, 'shared-before', probe, wide);
  fixture.sameRead(original, shared, member, 'fresh and shared callees with the original export order');

  const freshAfter = fixture.worktree(join(fixture.root, 'fresh-after'));
  for (const cwd of [fixture.checkout, fixture.fresh, freshAfter]) {
    putFiles(cwd, { [member]: after });
    fixture.clean(cwd, member);
  }
  fixture.initFresh(freshAfter, 'fresh-after');
  const narrow = [['choose', 'members/pkg/narrow/a.js']];
  const fresh = fixture.expectedCalls(freshAfter, 'fresh-after', probe, narrow);
  fixture.refuse(member, [{ ...probe, fresh }], ['input derived .']);
  const witnesses = fixture.manifestWitnesses();
  fixture.evidence.workspaceWitness = fixture.witness(witnesses,
    { op: 'derived', name: 'workspace-fingerprint', path: '.', profile: 'resolver' });
  fixture.see(!witnesses.some((witness) => witness.op?.op === 'readText' && witness.op.path === member),
    'a raw text witness could independently refuse the export-order change');

  const sync = fixture.operation(fixture.fresh, 'standalone-sync', ['sync']);
  fixture.see(sync.status === 0, `standalone export-order sync exited ${sync.status}`);
  const updated = fixture.call(fixture.fresh, 'standalone-after', probe);
  const targets = fixture.calls(updated, 'standalone-after', probe);
  fixture.evidence['standalone-after'] = targets;
  if (!isDeepStrictEqual(targets, narrow)) {
    fixture.fail('STANDALONE_DIFF', 'target', member, 'standalone sync retained the old export-order target');
  }
  fixture.sameRead(fresh, updated, member, 'fresh and standalone synced callees with the reordered exports');
  return fixture;
}

function cargoPackage(name, dependencies = '') {
  return `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n${dependencies}`;
}

function cargoChange(scratch, cli, name, files, input, before, after, expectedBefore, expectedAfter) {
  const probe = { symbol: 'use_workspace', file: 'app/src/lib.rs' };
  const fixture = new InputFixture(scratch, name, files, cli);
  fixture.ignore(input);
  if (before !== undefined) {
    const base = fixture.worktree(fixture.baseSource);
    for (const cwd of [base, fixture.checkout, fixture.fresh]) {
      putFiles(cwd, { [input]: before });
      fixture.clean(cwd, input);
    }
  }
  const freshAfter = fixture.worktree(join(fixture.root, 'fresh-after'));
  fixture.build();
  fixture.attach();
  fixture.initFresh(fixture.fresh, 'fresh-before');
  const fresh = fixture.expectedCalls(fixture.fresh, 'fresh-before', probe, expectedBefore);
  const shared = fixture.expectedCalls(fixture.checkout, 'shared-before', probe, expectedBefore);
  fixture.sameRead(fresh, shared, input, 'fresh and shared callees before the Cargo change');
  for (const cwd of [fixture.checkout, freshAfter]) {
    putFiles(cwd, { [input]: after });
    fixture.clean(cwd, input);
  }
  fixture.initFresh(freshAfter, 'fresh-after');
  const freshChanged = fixture.expectedCalls(freshAfter, 'fresh-after', probe, expectedAfter);
  fixture.refuse(input, [{ ...probe, fresh: freshChanged }], ['input derived .']);
  const operation = { op: 'derived', name: 'cargo-aliases', path: '.', profile: 'resolver' };
  const sealed = fixture.witness(fixture.manifestWitnesses(), operation);
  const original = fixture.sampleDerived(fixture.baseSource, 'cargo-input-before', sealed);
  const changed = fixture.sampleDerived(fixture.checkout, 'cargo-input-after', sealed);
  const originalWitness = fixture.witness(original?.records, operation);
  const changedWitness = fixture.witness(changed?.records, operation);
  fixture.evidence.cargoWitnesses = { sealed, original, changed };
  const selected = (observation) => observation?.answer?.find(([alias]) => alias === 'glob_tools')?.[1];
  const member = (targets) => targets[0]?.[1].slice(0, -'/src/lib.rs'.length);
  fixture.see(selected(original) === member(expectedBefore) && selected(changed) === member(expectedAfter),
    'the packaged Cargo evaluator did not select the named workspace members');
  if (originalWitness.digest !== sealed.digest || changedWitness.digest === sealed.digest ||
      original.replaySealed !== true || changed.replaySealed !== false) {
    fixture.fail('STALE_READ', 'digest', input, 'the Cargo alias digest did not distinguish the observed workspace selection');
  }
  return fixture;
}

const cargoApp = {
  'app/Cargo.toml': cargoPackage('app', '[dependencies]\nglob-tools = "0.1.0"\n'),
  'app/src/lib.rs': 'pub fn use_workspace() -> i32 { glob_tools::workspace_value() }\n',
};

function cargoMemberAdded(scratch, cli) {
  return cargoChange(scratch, cli, 'cargo-member-added', {
    ...cargoApp,
    'Cargo.toml': '[workspace]\nmembers = ["*"]\nresolver = "2"\n',
    'provider/src/lib.rs': 'pub fn workspace_value() -> i32 { 1 }\n',
  }, 'provider/Cargo.toml', undefined, cargoPackage('glob-tools'), [], [['workspace_value', 'provider/src/lib.rs']]);
}

function cargoAliasOrder(scratch, cli) {
  const workspace = (members) => `[workspace]\nmembers = ${JSON.stringify(members)}\nresolver = "2"\n`;
  return cargoChange(scratch, cli, 'cargo-alias-order', {
    ...cargoApp,
    'one/Cargo.toml': cargoPackage('glob-tools'),
    'one/src/lib.rs': 'pub fn workspace_value() -> i32 { 1 }\n',
    'two/Cargo.toml': cargoPackage('glob-tools'),
    'two/src/lib.rs': 'pub fn workspace_value() -> i32 { 2 }\n',
  }, 'Cargo.toml', workspace(['app', 'one', 'two']), workspace(['app', 'two', 'one']),
  [['workspace_value', 'two/src/lib.rs']], [['workspace_value', 'one/src/lib.rs']]);
}

function vbprojIgnored(scratch, cli) {
  const main = 'app/Main.vb';
  const projects = {
    'app/App.vbproj': '<Project><ItemGroup><Import Include="WorkerRoot.Services"/></ItemGroup></Project>\n',
    'lib/Lib.vbproj': '<Project><PropertyGroup><RootNamespace>WorkerRoot</RootNamespace></PropertyGroup></Project>\n',
  };
  const probes = ['RunQualified', 'RunImported'].map((symbol) => ({ symbol, file: main }));
  const worker = (namespace) => `Namespace ${namespace}
    Public Class Worker
        Public Sub DoWork()
        End Sub
    End Class
End Namespace
`;
  const fixture = new InputFixture(scratch, 'vbproj-ignored', {
    [main]: `Public Class AppMain
    Public Sub RunQualified(ByVal worker As WorkerRoot.Services.Worker)
        worker.DoWork()
    End Sub
    Public Sub RunImported(ByVal worker As Worker)
        worker.DoWork()
    End Sub
End Class
`,
    'lib/Worker.vb': worker('Services'),
    'other/Worker.vb': worker('OtherServices'),
  }, cli);
  fixture.ignore(...Object.keys(projects));
  const before = fixture.worktree(join(fixture.root, 'fresh-before'));
  fixture.build();
  fixture.attach();
  fixture.initFresh(before, 'fresh-before');
  for (const probe of probes) {
    const fresh = fixture.expectedCalls(before, `fresh-before-${probe.symbol}`, probe, []);
    const shared = fixture.expectedCalls(fixture.checkout, `shared-before-${probe.symbol}`, probe, []);
    fixture.sameRead(fresh, shared, probe.file, `${probe.symbol} before adding the ignored projects`);
  }
  for (const cwd of [fixture.checkout, fixture.fresh]) {
    putFiles(cwd, projects);
    fixture.clean(cwd, ...Object.keys(projects));
  }
  fixture.initFresh(fixture.fresh, 'fresh-after');
  const after = probes.map((probe) =>
    ({ ...probe, fresh: fixture.expectedCalls(fixture.fresh, `fresh-after-${probe.symbol}`, probe, [['DoWork', 'lib/Worker.vb']]) }));
  fixture.refuse('app/App.vbproj', after, ['input derived app', 'input derived lib']);
  const witnesses = fixture.manifestWitnesses();
  fixture.evidence.vbWitnesses = ['app', 'lib'].map((path) =>
    fixture.witness(witnesses, { op: 'derived', name: 'vb-project-info', path, profile: 'resolver' }));
  return fixture;
}

const csharpProbe = { symbol: 'Runs', file: 'src/CatalogSpec.cs' };
const csharpFiles = {
  [csharpProbe.file]: 'namespace App.Specs;\npublic class CatalogSpec {\n    public void Runs() { Call(1); }\n}\n',
  'src/ExpressionBuilder.cs': 'namespace App.Execution;\npublic static class ExpressionBuilder {\n    public static object Call(object target) => target;\n}\n',
};
const propsFile = 'src/Directory.Build.props';
const csharpProjects = {
  'src/Fixture.csproj': '<Project><PropertyGroup><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>\n',
  [propsFile]: '<Project><ItemGroup><Using Include="App.Execution.ExpressionBuilder" Static="true"/></ItemGroup></Project>\n',
};
const csharpOperation = { op: 'derived', name: 'csharp-project-usings', path: 'src', profile: 'resolver' };

function csharpListOrder(scratch, cli) {
  const fixture = new InputFixture(scratch, 'csharp-list-order', csharpFiles, cli);
  const base = fixture.worktree(fixture.baseSource);
  const freshBefore = fixture.worktree(join(fixture.root, 'fresh-before'));
  fixture.ignore(...Object.keys(csharpProjects));
  for (const cwd of [base, fixture.checkout, fixture.fresh, freshBefore]) {
    putFiles(cwd, csharpProjects);
    fixture.clean(cwd, ...Object.keys(csharpProjects));
  }
  const forward = ['Directory.Build.props', 'Fixture.csproj'];
  const reverse = [...forward].reverse();
  const baseOrder = fixture.order(base, 'base-build', forward);
  fixture.build({ extra: baseOrder.extra });
  baseOrder.verify();
  fixture.attach();
  const freshOrder = fixture.order(freshBefore, 'fresh-before', forward);
  fixture.initFresh(freshBefore, 'fresh-before', freshOrder.extra);
  freshOrder.verify();
  const expected = [['Call', 'src/ExpressionBuilder.cs']];
  const original = fixture.expectedCalls(freshBefore, 'fresh-before', csharpProbe, expected);
  const sharedBefore = fixture.expectedCalls(fixture.checkout, 'shared-before', csharpProbe, expected);
  fixture.sameRead(original, sharedBefore, propsFile, 'fresh and shared callees before reordering');

  const reordered = fixture.order(fixture.fresh, 'fresh-reversed', reverse);
  fixture.initFresh(fixture.fresh, 'fresh-reversed', reordered.extra);
  reordered.verify();
  const fresh = fixture.expectedCalls(fixture.fresh, 'fresh-reversed', csharpProbe, expected);
  fixture.sameRead(original, fresh, propsFile, 'fresh callees from opposite C# listing orders');
  const syncOrder = fixture.order(fixture.checkout, 'shared-sync', reverse);
  const sync = fixture.operation(fixture.checkout, 'shared-sync', ['sync'], { extra: syncOrder.extra });
  const shared = fixture.call(fixture.checkout, 'shared-after', csharpProbe);
  const status = fixture.sharedStatus('shared-status-after');
  syncOrder.verify();
  if ((sync.status === 1 || shared.status === 1) && status.state === 'needs-rebase' && status.initialized === false) {
    fixture.fail('FALSE_REFUSAL', 'sync', propsFile, 'the shared checkout refused the same C# project contents in listing order reversal');
  }
  fixture.see(sync.status === 0 && status.state === 'ready' && status.initialized === true && status.differences === 0,
    'the reordered C# projects did not finish shared sync on an unchanged base');
  fixture.calls(shared, 'shared-after', csharpProbe);
  fixture.sameRead(fresh, shared, propsFile, 'fresh and shared callees from the reversed C# listing');
  const sealed = fixture.witness(fixture.manifestWitnesses(), csharpOperation);
  const readerOrder = fixture.order(fixture.checkout, 'reversed-input', reverse);
  const observed = fixture.sampleDerived(fixture.checkout, 'reversed-input', sealed, readerOrder.extra);
  readerOrder.verify();
  const witness = fixture.witness(observed?.records, csharpOperation);
  fixture.evidence.csharpWitnesses = { sealed, reversed: observed };
  if (observed.replaySealed !== true || witness.digest !== sealed.digest) {
    fixture.fail('FALSE_REFUSAL', 'digest', propsFile, 'the same C# settings produced a different digest after reversing the listing');
  }

  const changed = fixture.worktree(join(fixture.root, 'fresh-changed'));
  const changedProjects = { ...csharpProjects, [propsFile]: '<Project/>\n' };
  for (const cwd of [fixture.checkout, changed]) {
    putFiles(cwd, changedProjects);
    fixture.clean(cwd, ...Object.keys(changedProjects));
  }
  fixture.initFresh(changed, 'fresh-content-change');
  const freshChanged = fixture.expectedCalls(changed, 'fresh-content-change', csharpProbe, []);
  fixture.refuse(propsFile, [{ ...csharpProbe, fresh: freshChanged }], ['input derived src'], 'shared-content-change');
  return fixture;
}

function jsonLines(fixture, file) {
  try {
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) {
    if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
    throw new Unknown(`missing or unreadable receipt: ${file}`, fixture);
  }
}

function nextAppManifest(scratch, cli) {
  const input = 'z-late/package.json';
  const early = 'sample-00/app/page.tsx';
  const late = 'z-late/app/page.tsx';
  const probe = { symbol: '/', kind: 'route', definitionFiles: [early] };
  const files = {
    [early]: 'export default function EarlyPage() { return <main />; }\n',
    [late]: 'export default function LatePage() { return <main />; }\n',
  };
  // Only the late page's own manifest can affect its framework classification.
  for (let index = 0; index < 24; index++) {
    const directory = `sample-${String(index).padStart(2, '0')}`;
    files[`${directory}/package.json`] = index === 0 ? '{"dependencies":{"next":"1"}}\n' : '{}\n';
    if (index > 0) files[`${directory}/source.ts`] = `export const sample${index} = ${index};\n`;
  }
  const fixture = new InputFixture(scratch, 'next-app-manifest', files, cli);
  fixture.ignore(input);
  const before = fixture.worktree(join(fixture.root, 'fresh-before'));
  fixture.build();
  fixture.attach();
  fixture.initFresh(before, 'fresh-before');
  const expected = [['EarlyPage', early]];
  const original = fixture.expectedCalls(before, 'fresh-before', probe, expected);
  const shared = fixture.expectedCalls(fixture.checkout, 'shared-before', probe, expected);
  fixture.sameRead(original, shared, input, 'fresh and shared Next route before the manifest change');
  for (const cwd of [fixture.checkout, fixture.fresh]) {
    putFiles(cwd, { [input]: '{"dependencies":{"next":"1"}}\n' });
    fixture.clean(cwd, input);
  }
  fixture.initFresh(fixture.fresh, 'fresh-after');
  const fresh = fixture.expectedCalls(fixture.fresh, 'fresh-after', { ...probe, definitionFiles: [early, late] },
    [...expected, ['LatePage', late]]);
  fixture.refuse(input, [{ ...probe, label: 'routes', fresh }], [`input readText ${input}`]);
  const witnesses = fixture.manifestWitnesses();
  const manifestReads = witnesses.filter(({ op }) => op?.op === 'readText' && op.path === input && op.profile === 'detection');
  fixture.see(manifestReads.length > 0 && manifestReads.every(({ digest }) => typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest)),
    'the base did not seal the named Next app manifest detection read');
  fixture.evidence.nextManifestReads = manifestReads;
  return fixture;
}

const auditSeed = 'audit-seed.untracked';

function auditBuild(scratch, cli, name, writeSnapshot, seeded = false) {
  const fixture = new InputFixture(scratch, name, csharpFiles, cli);
  const base = fixture.worktree(fixture.baseSource);
  fixture.ignore(...Object.keys(csharpProjects), auditSeed);
  putFiles(base, csharpProjects);
  if (seeded) putFiles(base, { [auditSeed]: 'An ignored file with no resolver witness.\n' });
  fixture.clean(base, ...Object.keys(csharpProjects), ...(seeded ? [auditSeed] : []));
  const snapshot = join(fixture.root, 'snapshot.json');
  const inventory = join(fixture.root, 'inventory');
  const trace = join(fixture.root, 'input-trace.jsonl');
  const workerRead = seeded ? join(base, auditSeed) : join(fixture.root, 'worker-probe.txt');
  if (!seeded) writeFileSync(workerRead, 'The inventory must observe this worker read outside the checkout.\n');
  fixture.evidence.audit = { root: base, snapshot, inventory, trace, workerRead };
  fixture.see(writeSnapshot(base, snapshot) === Object.keys(csharpFiles).length + 1, 'the audit snapshot did not cover the tracked fixture');
  mkdirSync(inventory);
  fixture.build({ extra: {
    NODE_OPTIONS: [faultsPreload, inputPreload].map((path) => `--require ${JSON.stringify(path)}`).join(' '),
    CODEGRAPH_FAULT_PLAN: JSON.stringify({ mode: 'inventory', dir: inventory }),
    CODEGRAPH_INPUT_TRACE: trace,
    CODEGRAPH_PARSE_WORKERS: '1',
    CODEGRAPH_INPUT_CONTROL_WORKER_READ: workerRead,
  } });
  const files = readdirSync(inventory).filter((name) => /^faults\.\d+\.jsonl$/.test(name)).sort();
  const inventoryFiles = files.map((file) => join(inventory, file));
  fixture.evidence.audit.inventoryFiles = inventoryFiles;
  const records = inventoryFiles.flatMap((file) => jsonLines(fixture, file));
  fixture.see(records.some((row) => row.kind === 'call' && row.thread > 0 && row.path === workerRead &&
    row.op === 'readFileSync' && row.threw === false), 'the inventory did not see the identified read in an archive worker');
  return {
    fixture,
    root: base,
    snapshot: JSON.parse(readFileSync(snapshot, 'utf8')),
    inventory: records,
    trace: jsonLines(fixture, trace),
    manifest: fixture.manifestWitnesses(),
    // This generation's private working database and witness spool are outputs.
    exclude: ['.codegraph', `.codegraph-build-${fixture.generation}`],
  };
}

// The Git calls a base build of the fixture makes in its checkout (seen with
// the 1deeeba5 release bundle), by their arguments after `git` and `-C <dir>`,
// with what each reads. The audit fails any other Git call in the checkout.
const GIT_READS = [
  ['--no-optional-locks rev-parse --path-format=absolute --git-common-dir', 'Locate the common Git directory that names the shared store'],
  ['--no-optional-locks config --null --get-all remote.origin.url', 'Read the origin URL that names the repository'],
  ['--no-optional-locks rev-parse --show-toplevel', 'Find the top directory of the checkout'],
  ['--no-optional-locks rev-parse HEAD', 'Read the commit the base is built at'],
  ['--no-optional-locks rev-parse HEAD^{tree}', 'Read the tree the base is built from'],
  ['--no-optional-locks ls-files -t -z', 'List the tracked files, the population of the snapshot'],
  ['--no-optional-locks status --porcelain=v1 --untracked-files=normal -z', 'List changed and untracked paths of the checkout'],
  ['--no-optional-locks -c core.fsmonitor= ls-files --stage -t --others --exclude-standard -z',
    'List tracked and untracked file names; the audit sees each file the build then reads'],
  ['--no-optional-locks config --null --get-regexp ^core\\.(fsmonitor|excludesfile)$', 'Read the fsmonitor and excludes settings'],
  ['rev-parse --show-toplevel', 'Find the top directory of the checkout'],
  ['rev-parse HEAD', 'Read the commit the index is built at'],
  ['ls-files -z -s -t --recurse-submodules', 'List the tracked files with their blob IDs'],
  ['ls-files -z -o --exclude-standard', 'List untracked file names that are not ignored; the audit sees each file the build then reads'],
  ['ls-files -z -o -i --exclude-standard --directory', 'List ignored paths, which indexing skips'],
  ['status --porcelain --no-renames -z -uall', 'List changed and untracked paths of the checkout'],
  ['config --get core.excludesFile', 'Read the excludes file setting'],
];

async function readAudit(scratch, cli) {
  const { auditReads, writeSnapshot } = await import('./audit-reads.mjs');
  if (typeof auditReads !== 'function' || typeof writeSnapshot !== 'function') {
    throw new Unknown('the strict audit and snapshot interfaces were unavailable');
  }
  const { fixture, ...clean } = auditBuild(scratch, cli, 'read-audit', writeSnapshot);
  const derived = fixture.witness(clean.manifest, csharpOperation);
  const parent = clean.trace.find((row) => row.recorded === true && row.op === 'derived' &&
    row.name === csharpOperation.name && row.path === csharpOperation.path && row.profile === csharpOperation.profile &&
    row.digest === derived.digest);
  fixture.see(parent && clean.trace.some((row) => row.op === 'readText' && row.path === propsFile &&
    row.pid === parent.pid && (row.thread ?? row.threadId) === (parent.thread ?? parent.threadId) && row.parent === parent.seq),
  'the clean trace did not observe the actual props read under the sealed C# derivation');
  fixture.see(clean.inventory.some((row) => row.kind === 'call' && row.thread === 0 && row.path === join(clean.root, propsFile)),
    'the clean inventory did not observe the C# settings read on the main thread');

  function requireRejected(label, inputs, path) {
    try {
      const result = auditReads(inputs);
      fixture.see(result.result === 'pass', `${label}: ${result.reason ?? result.result}`);
    } catch (error) {
      if (!isCheckFailure(error, 'UNRECORDED_READ')) throw error;
      fixture.evidence[label] = { code: error.code, detail: error.detail, message: error.message };
      fixture.see(error.detail.path === path, `${label} reported ${error.detail.path} instead of ${path}`);
      return;
    }
    fixture.fail('UNRECORDED_READ', label, path, 'the strict audit accepted the named read control');
  }

  // Use the same real inventory at the affected path so an unrelated read cannot make this control red.
  const withoutDerived = clean.manifest.filter((witness) => witness !== derived);
  const deletedManifest = join(fixture.root, 'manifest-without-csharp-witness.json');
  writeFileSync(deletedManifest, JSON.stringify(withoutDerived, null, 2) + '\n');
  fixture.evidence.deletedManifest = deletedManifest;
  requireRejected('deleted-derived', {
    ...clean, inventory: clean.inventory.filter((row) => row.path === join(clean.root, propsFile)), manifest: withoutDerived,
  }, propsFile);

  const { fixture: seededFixture, ...seeded } = auditBuild(scratch, cli, 'read-audit-seeded', writeSnapshot, true);
  fixture.streams.push(...seededFixture.streams.map((row) => ({ ...row, label: `seeded-${row.label}` })));
  fixture.evidence.seededBuild = seededFixture.evidence;
  const seededReads = seeded.inventory.filter((row) => row.path === join(seeded.root, auditSeed) && row.thread > 0);
  requireRejected('seeded-worker', { ...seeded, inventory: seededReads }, auditSeed);

  const allow = [
    { path: '.', op: 'realpath', reason: 'Validate the canonical checkout root' },
    ...['lstat', 'stat', 'readFile', 'exists'].map((op) => ({
      path: '.git', op, reason: 'Inspect Git worktree metadata outside the indexed graph',
    })),
    { path: '.gitmodules', op: 'exists', reason: 'Check Git submodule metadata for the fixture’s tracked-source snapshot' },
    // Git reads the tree where the preload cannot see it, so each Git call the
    // base build makes in the checkout is named here with what it reads. A new
    // call, or new arguments, fails the audit until someone names it.
    ...GIT_READS.map(([args, reason]) => ({ git: args.split(' '), reason })),
  ];
  fixture.evidence.audit.allow = allow;
  fixture.evidence.audit.exclude = clean.exclude;

  try {
    const report = auditReads({ ...clean, allow });
    fixture.evidence.cleanAudit = report;
    fixture.see(report.result === 'pass' && report.population > 0 && report.categories.tracked > 0 && report.categories.nested > 0,
      `the clean base build lacked a populated tracked and nested audit (${report.reason ?? report.result})`);
  } catch (error) {
    if (isCheckFailure(error)) {
      error.fixture = fixture;
      fixture.evidence.cleanAudit = { code: error.code, detail: error.detail, message: error.message };
    }
    throw error;
  }
  return fixture;
}

const cases = new Map([
  ['supported-untracked', supportedUntracked],
  ['package-location', packageLocation],
  ['workspace-exports-order', workspaceExportsOrder],
  ['cargo-member-added', cargoMemberAdded],
  ['cargo-alias-order', cargoAliasOrder],
  ['vbproj-ignored', vbprojIgnored],
  ['csharp-list-order', csharpListOrder],
  ['next-app-manifest', nextAppManifest],
  ['read-audit', readAudit],
]);
// check-repair.mjs runs these as class A's default, so a new case runs there
// without being named twice.
export const INPUT_CONTROL_CASES = Object.freeze([...cases.keys()]);

export async function runInputControls({ cli, baseline, source, scratch, caseName }) {
  const executed = [];
  const unknown = [];
  for (const name of caseName === undefined ? cases.keys() : [caseName]) {
    const run = cases.get(name);
    if (!run) {
      unknown.push({ name, reason: 'no input control implements this case' });
      continue;
    }
    try {
      const fixture = await run(scratch, cli, { baseline, source });
      executed.push({ name, fixture: fixture.root, streams: fixture.streams, evidence: fixture.evidence });
    } catch (error) {
      if (!(error instanceof Unknown)) throw error;
      unknown.push({ name, reason: error.message, fixture: error.fixture?.root, streams: error.fixture?.streams,
        evidence: error.fixture?.evidence });
    }
  }
  return { executed, unknown };
}
