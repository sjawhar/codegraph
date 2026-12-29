#!/usr/bin/env node
// The regression gate: does this build index as fast, build the same graph and answer as well
// as the one whose results are kept in scripts/regression/expected.json?
//
//   node scripts/regression/gate.mjs <built engine: dist>            check; exits 1 on a regression
//   node scripts/regression/gate.mjs <dist> --update                 keep this build's results
//   node scripts/regression/gate.mjs <dist> --against <other dist>   also time it against another build
//   node scripts/regression/gate.mjs <dist> --only <word>            the projects whose name holds the word
//   node scripts/regression/gate.mjs <dist> --no-growth              skip the three-minute size check
//
// Read scripts/regression/README.md first: what each check is for, what a failure means and
// when updating expected.json is the right answer.
//
// It indexes a fixed set of projects with the build, each in a process of its own:
//   - a small generated project for every language, framework, router and bridge the README
//     lists (the generators of scripts/benchmarks/large-files);
//   - the engine's own source at a release tag, as a real codebase;
//   - real files that reports named, fetched from the npm registry by checksum.
// and checks four things:
//   GRAPH    every node, edge and unresolved reference is what expected.json has (a hash of
//            scripts/dump-graph.mjs). A change that means to alter the graph updates the file
//            in the same pull request, where the reviewer sees which projects changed.
//   SPEED    no project takes longer than its budget, and none takes longer than the build
//            given with --against by more than a third.
//   GROWTH   a generated file four times the size exceeds its growth limit on both
//            the first run and a rerun of that case alone.
//   ANSWERS  codegraph_explore still shows every definition it showed for each kept question,
//            answers none of them "No relevant code found", and no answer is much longer.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { checkGrowth } from './growth.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const valueOf = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
if (!args[0] || args[0].startsWith('--')) {
  console.error('usage: gate.mjs <built engine: dist> [--update] [--against <dist>] [--only <word>] [--no-growth]');
  process.exit(2);
}
const dist = resolve(args[0]);
const against = valueOf('--against') ? resolve(valueOf('--against')) : null;
const only = valueOf('--only') ?? '';
const update = flag('--update');
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..');
const expectedPath = join(here, 'expected.json');
const expected = existsSync(expectedPath) ? JSON.parse(readFileSync(expectedPath, 'utf8')) : { projects: {}, growth: {} };
// Node's notice that node:sqlite is experimental, once a process, is not a result.
const env = { ...process.env, CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_NO_UPDATE_CHECK: '1', NODE_NO_WARNINGS: '1' };
Object.assign(process.env, env);
const node = process.execPath;

// ---------------------------------------------------------------------------------------------
// What is checked, and how much a number may move
// ---------------------------------------------------------------------------------------------

/** The size of each small generated project, in megabytes: some dozen symbols a file. */
const SMALL_MB = '0.02';
/**
 * The shapes of a kernel language's small projects (see kernel-shapes.mjs). These are the ones
 * that showed the most of the faults the gate is here for: an answer lost a named definition in
 * every `classes` project, most `methods` ones and some of each of the others.
 */
const KERNEL_SHAPES = 'mixed,members,classes,methods,enum,types';
/** The release whose source is the real codebase. Its tag must be in the clone. */
const ENGINE_TAG = 'v1.6.5';
/**
 * Real files that reports named. Each is the fault of one issue, kept so it cannot come back:
 * a generated file has the shapes someone thought of, and these have the ones nobody did.
 * Add the file of every report of slow or wrong indexing that names a public one.
 */
const REAL_FILES = [
  {
    project: 'real/echarts-min',
    why: '#3501: minified bundles that hung the pass that links events to listeners',
    tarball: 'https://registry.npmjs.org/echarts/-/echarts-4.0.4.tgz',
    sha1: '36aa8a47d33543d3dfe6a7bc1228ddc3a1e41157',
    files: {
      'package/dist/echarts.common.min.js': '091b70e29517cc5a2c76de2b9e37f664fc951c7e3c46c77975d5deea367a88f3',
      'package/dist/echarts.min.js': 'a28aebd5961c57d2491bab230de0a6c45c0c6fa766ccbad2bc7c6c0d3df7e5e1',
    },
  },
];
/** A project may take this many times what it took when its budget was set, and never under 5 s. */
const BUDGET_TIMES = 5;
const BUDGET_FLOOR_SECONDS = 5;
/** An index is stopped at this many times its budget (a minute at least): a hang is a failure, not a wait. */
const STOPPED_AT_BUDGETS = 6;
const STOPPED_FLOOR_SECONDS = 60;
/** Against another build on the same machine: a third longer, and half a second, is a regression. */
const AGAINST_TIMES = 1.33;
const AGAINST_SLACK_SECONDS = 0.5;
/** An answer may grow by a quarter and 400 characters before it is called longer. */
const ANSWER_TIMES = 1.25;
const ANSWER_SLACK_CHARS = 400;
/** Sets of questions asked of the real codebase. */
const REAL_QUESTION_SETS = 6;

// ---------------------------------------------------------------------------------------------
// The projects
// ---------------------------------------------------------------------------------------------

const work = mkdtempSync(join(tmpdir(), 'cg-gate-'));
const failures = [];
const notes = [];
const fail = (check, project, what) => failures.push({ check, project, what });
const run = (command, commandArgs, options = {}) =>
  spawnSync(command, commandArgs, { encoding: 'utf8', maxBuffer: 2 ** 30, ...options, env: { ...env, ...(options.env ?? {}) } });
const folders = (dir) => (existsSync(dir) ? readdirSync(dir).filter((name) => statSync(join(dir, name)).isDirectory()).sort() : []);
const sha = (algorithm, data) => createHash(algorithm).update(data).digest('hex');

function generatedProjects() {
  const kernel = join(work, 'kernel');
  const other = join(work, 'other');
  const large = join(repo, 'scripts', 'benchmarks', 'large-files');
  for (const [script, out, extra] of [['kernel-languages.mjs', kernel, ['', KERNEL_SHAPES]], ['other-languages.mjs', other, []]]) {
    const made = run(node, [join(large, script), dist, SMALL_MB, ...extra], { env: { BENCH_WRITE: out } });
    if (made.status !== 0) throw new Error(`${script} could not write its projects:\n${made.stderr}`);
  }
  return [
    ...folders(kernel).flatMap((language) => folders(join(kernel, language)).map((shape) => ({ id: `${language}/${shape}`, dir: join(kernel, language, shape) }))),
    ...folders(other).map((name) => ({ id: name, dir: join(other, name) })),
  ];
}

/** The engine's source as released, from the clone's own history. Null when the tag is not there. */
function engineProject() {
  const dir = join(work, 'real', `engine-${ENGINE_TAG}`);
  mkdirSync(dir, { recursive: true });
  const archive = join(work, 'engine.tar');
  const made = run('git', ['-C', repo, 'archive', '--format=tar', '-o', archive, ENGINE_TAG]);
  if (made.status !== 0) return null;
  if (run('tar', ['-xf', archive, '-C', dir]).status !== 0) return null;
  return { id: `real/engine-${ENGINE_TAG}`, dir, real: true };
}

/** Each real file's project, fetched once and kept in a cache. Null when it cannot be had. */
async function realFileProjects() {
  const cache = process.env.CODEGRAPH_REGRESSION_CACHE ?? join(homedir(), '.cache', 'codegraph-regression');
  mkdirSync(cache, { recursive: true });
  const projects = [];
  for (const real of REAL_FILES) {
    const tarball = join(cache, `${real.sha1}.tgz`);
    try {
      if (!existsSync(tarball) || sha('sha1', readFileSync(tarball)) !== real.sha1) {
        const response = await fetch(real.tarball);
        if (!response.ok) throw new Error(`${real.tarball}: ${response.status}`);
        const bytes = Buffer.from(await response.arrayBuffer());
        if (sha('sha1', bytes) !== real.sha1) throw new Error(`${real.tarball} is not the file this gate was written against`);
        writeFileSync(tarball, bytes);
      }
      const unpacked = join(work, 'unpacked', real.sha1);
      mkdirSync(unpacked, { recursive: true });
      if (run('tar', ['-xzf', tarball, '-C', unpacked, ...Object.keys(real.files)]).status !== 0) throw new Error(`could not unpack ${tarball}`);
      const dir = join(work, real.project);
      mkdirSync(dir, { recursive: true });
      for (const [path, sha256] of Object.entries(real.files)) {
        const bytes = readFileSync(join(unpacked, path));
        if (sha('sha256', bytes) !== sha256) throw new Error(`${path} is not the file this gate was written against`);
        writeFileSync(join(dir, path.split('/').pop()), bytes);
      }
      projects.push({ id: real.project, dir, real: true, noQuestions: true });
    } catch (error) {
      projects.push({ id: real.project, missing: String(error?.message ?? error) });
    }
  }
  return projects;
}

// ---------------------------------------------------------------------------------------------
// Graph and speed
// ---------------------------------------------------------------------------------------------

const INDEX = `
const { CodeGraph } = require(require('node:path').join(process.argv[1], 'index.js'));
(async () => { const cg = await CodeGraph.init(process.argv[2], { index: true }); cg.close(); })()
  .catch((error) => { console.error(error); process.exit(1); });
`;
const SKIPPED = /[\\/](?:\.codegraph|node_modules|\.git)(?:[\\/]|$)/;

/** A project that did not finish indexing in the time it is given. */
class Stopped extends Error {}

/** Index a copy of the project with `build`. The copy and the seconds it took. */
function indexed(build, project, keep) {
  const dir = mkdtempSync(join(work, 'indexed-'));
  cpSync(project.dir, dir, { recursive: true, filter: (source) => !SKIPPED.test(source.slice(project.dir.length)) });
  const limit = Math.max(STOPPED_FLOOR_SECONDS, (expected.projects[project.id]?.budget ?? 100) * STOPPED_AT_BUDGETS);
  const started = Date.now();
  const made = run(node, [...indexRuntimeFlags, '-e', INDEX, build, dir], { timeout: limit * 1000, killSignal: 'SIGKILL' });
  const seconds = (Date.now() - started) / 1000;
  if (made.error?.code === 'ETIMEDOUT' || made.signal === 'SIGKILL') {
    rmSync(dir, { recursive: true, force: true });
    throw new Stopped(`did not finish indexing in ${limit} s and was stopped`);
  }
  if (made.status !== 0) throw new Error(`indexing ${project.id} with ${build} failed:\n${made.stderr.slice(0, 2000)}`);
  if (!keep) rmSync(dir, { recursive: true, force: true });
  return { dir, seconds };
}

function graphOf(dir) {
  const dumped = spawnSync(node, [join(repo, 'scripts', 'dump-graph.mjs'), dir], { env, stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 2 ** 31 - 1 });
  if (dumped.status !== 0 || !dumped.stdout) throw new Error(`dump-graph.mjs failed for ${dir}`);
  const counts = {};
  for (const [, section, count] of dumped.stdout.toString('utf8').matchAll(/^== (\w+) \((\d+)\)$/gm)) counts[section] = Number(count);
  return { hash: sha('sha256', dumped.stdout).slice(0, 16), ...counts };
}

/** A budget that holds on a slower machine, kept as it is while the time stays well inside it. */
function budgetFor(seconds, kept) {
  const wanted = Math.max(BUDGET_FLOOR_SECONDS, Math.ceil(seconds * BUDGET_TIMES));
  if (kept && seconds * 1.5 <= kept && wanted * 2 >= kept) return kept;
  return wanted;
}

// ---------------------------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------------------------

const require = createRequire(import.meta.url);
// These children call the library, so they do not go through the CLI launcher.
const { WASM_RUNTIME_FLAGS, NODE_RUNTIME_FLAGS } = require(join(dist, 'extraction', 'wasm-runtime-flags.js'));
const indexRuntimeFlags = [...WASM_RUNTIME_FLAGS, ...NODE_RUNTIME_FLAGS];
const { CodeGraph } = require(join(dist, 'index.js'));
const { ToolHandler } = require(join(dist, 'mcp', 'tools.js'));
/** The engine's own test of a word written like code (src/mcp/explore-one-symbol.ts). */
const WRITTEN_AS_CODE = /[\p{Lu}\p{N}_$]|\.|::/u;

/** Questions about a project, from the names its own index holds: two names, three in a sentence, eight. */
function chooseQuestions(dir, sets) {
  const db = new DatabaseSync(join(dir, '.codegraph', 'codegraph.db'), { readOnly: true });
  const rows = db
    .prepare("SELECT name, file_path AS file, start_line AS line, end_line AS last FROM nodes WHERE kind NOT IN ('file','import','export','parameter') ORDER BY file_path, start_line, name")
    .all();
  db.close();
  const defined = new Map();
  for (const row of rows) defined.set(row.name, (defined.get(row.name) ?? 0) + 1);
  const asked = sets > 1 ? rows.filter((row) => !/(^|\/)(__tests__|tests?|fixtures?|node_modules|dist|target|vendor|docs?)\//.test(row.file) && !/\.(test|spec)\./.test(row.file)) : rows;
  const eligible = asked.filter((row) => WRITTEN_AS_CODE.test(row.name) && /^[\p{L}\p{N}_$]+$/u.test(row.name) && row.name.length >= 3 && defined.get(row.name) <= 3);
  const bodied = eligible.filter((row) => row.last > row.line);
  const seen = new Set();
  const unique = (bodied.length >= 8 ? bodied : eligible).filter((row) => !seen.has(row.name) && seen.add(row.name));
  const questions = {};
  for (let set = 0; set < sets; set++) {
    const chosen = [];
    const take = Math.min(8, unique.length);
    for (let at = 0; at < take; at++) {
      const row = unique[(Math.floor((at * (unique.length - 1)) / Math.max(1, take - 1)) + set * 37) % unique.length];
      if (!chosen.some((each) => each.name === row.name)) chosen.push(row);
    }
    const named = (count) => chosen.slice(0, count).map((row) => [row.name, row.file, row.line]);
    const key = (kind) => (sets > 1 ? `${kind}#${set}` : kind);
    const names = chosen.map((row) => row.name);
    if (names.length >= 2) questions[key('two')] = { query: `${names[0]} ${names[1]}`, names: named(2) };
    if (names.length >= 3) questions[key('three')] = { query: `how does ${names[0]} use ${names[1]} and ${names[2]}`, names: named(3) };
    if (names.length >= 8) questions[key('eight')] = { query: names.join(' '), names: named(8) };
  }
  return questions;
}

/** Ask each question; for each, which named definitions the answer shows and how long it is. */
async function answersTo(dir, questions) {
  const cg = CodeGraph.openSync(dir);
  const firstLine = (file, line) => {
    try {
      return (readFileSync(join(dir, file), 'utf8').split('\n')[line - 1] ?? '').trim();
    } catch {
      return '';
    }
  };
  const answers = {};
  try {
    for (const [kind, question] of Object.entries(questions)) {
      // A handler of its own for each: the engine leaves out what a session was already sent.
      const result = await new ToolHandler(cg).execute('codegraph_explore', { query: question.query });
      const text = result?.content?.[0]?.text ?? '';
      answers[kind] = {
        ...question,
        shown: question.names.map(([, file, line]) => {
          const text0 = firstLine(file, line);
          return text0.length >= 4 && text.includes(text0);
        }),
        length: text.length,
        nothing: /No relevant code found/.test(text.slice(0, 400)) || !!result?.isError,
      };
    }
  } finally {
    cg.close?.();
  }
  return answers;
}

// ---------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------

const started = Date.now();
const result = { projects: {}, growth: {} };
const speedRechecks = [];
try {
  const projects = [...generatedProjects(), engineProject() ?? { id: `real/engine-${ENGINE_TAG}`, missing: `the tag ${ENGINE_TAG} is not in this clone (git fetch --tags)` }, ...(await realFileProjects())]
    .filter((project) => project.id.includes(only));
  console.log(`${projects.length} projects${only ? ` holding "${only}"` : ''}; results kept in ${expectedPath.slice(repo.length + 1)}${update ? ' will be replaced' : ''}\n`);

  for (const project of projects) {
    const kept = expected.projects[project.id];
    if (project.missing) {
      // A check that did not run is not a check that passed.
      fail('SETUP', project.id, `not run: ${project.missing}`);
      if (kept) result.projects[project.id] = kept;
      continue;
    }
    let mine;
    try {
      mine = indexed(dist, project, true);
    } catch (error) {
      if (!(error instanceof Stopped)) throw error;
      fail('SPEED', project.id, `${error.message}${kept ? ` (its budget is ${kept.budget} s)` : ''}`);
      if (kept) result.projects[project.id] = kept;
      continue;
    }
    const graph = graphOf(mine.dir);
    const entry = { graph, budget: budgetFor(mine.seconds, kept?.budget) };
    const speedLimits = [];

    // A project with nothing kept is checked against nothing: it fails until its results are kept.
    if (!kept && !update) fail('SETUP', project.id, 'nothing is kept for it: run with --update and commit expected.json');
    else if (kept) {
      if (kept.graph.hash !== graph.hash) {
        const moved = Object.keys({ ...kept.graph, ...graph }).filter((key) => key !== 'hash' && kept.graph[key] !== graph[key]).map((key) => `${key} ${kept.graph[key] ?? 0} -> ${graph[key] ?? 0}`);
        fail('GRAPH', project.id, moved.length ? moved.join(', ') : 'the same counts, different nodes or edges');
      }
      if (mine.seconds > kept.budget) speedLimits.push({ limit: kept.budget, label: `budget ${kept.budget} s` });
    }
    if (against) {
      // The other build is the measure, not what is measured. One that does not finish a project
      // this build finished, or cannot index it at all, sets no time to compare with: the release
      // before a fix for a hang is exactly that build (1.6.5 on the bundle of #3501). It is said,
      // and the run goes on.
      let theirs = null;
      try {
        theirs = Math.min(indexed(against, project, false).seconds, indexed(against, project, false).seconds);
      } catch (error) {
        const why = error instanceof Stopped ? error.message : `could not index it: ${String(error?.message ?? error).split('\n')[0].slice(0, 160)}`;
        notes.push(`${project.id}: the other build ${why}; this build took ${mine.seconds.toFixed(1)} s`);
      }
      if (theirs !== null) {
        const limit = theirs * AGAINST_TIMES + AGAINST_SLACK_SECONDS;
        if (mine.seconds > limit) {
          speedLimits.push({ limit, label: `limit ${limit.toFixed(3)} s against ${theirs.toFixed(3)} s for the other build` });
        }
      }
    }
    if (speedLimits.length) speedRechecks.push({ project, first: mine.seconds, limits: speedLimits });

    if (!project.noQuestions) {
      const questions = update || !kept?.answers ? chooseQuestions(mine.dir, project.real ? REAL_QUESTION_SETS : 1) : Object.fromEntries(Object.entries(kept.answers).map(([kind, a]) => [kind, { query: a.query, names: a.names }]));
      entry.answers = await answersTo(mine.dir, questions);
      for (const [kind, now] of Object.entries(entry.answers)) {
        const before = kept?.answers?.[kind];
        if (!before || update) continue;
        const lost = before.names.filter((_, at) => before.shown[at] && !now.shown[at]).map(([name]) => name);
        if (lost.length) fail('ANSWERS', project.id, `"${now.query.slice(0, 70)}" no longer shows ${lost.join(', ')}`);
        if (now.nothing && !before.nothing) fail('ANSWERS', project.id, `"${now.query.slice(0, 70)}" is now answered with nothing`);
        if (now.length > before.length * ANSWER_TIMES + ANSWER_SLACK_CHARS) fail('ANSWERS', project.id, `"${now.query.slice(0, 70)}" grew from ${before.length} to ${now.length} characters`);
        const gained = before.names.filter((_, at) => !before.shown[at] && now.shown[at]).length;
        if (gained) notes.push(`${project.id}: "${now.query.slice(0, 50)}" shows ${gained} more of what it names (--update keeps the gain)`);
        // What was kept stays kept until --update: a gain not written down is a loss nobody sees later.
        entry.answers[kind] = before;
      }
    }
    rmSync(mine.dir, { recursive: true, force: true });
    result.projects[project.id] = update || !kept ? entry : { ...kept };
    process.stdout.write('.');
  }
  console.log('');

  if (!flag('--no-growth') && !only) {
    result.growth = await checkGrowth({
      benchmarkDir: join(repo, 'scripts', 'benchmarks', 'large-files'),
      dist, indexRuntimeFlags, kernelShapes: KERNEL_SHAPES, env, fail,
    });
    // A case stopped at every size has said so already.
    const stopped = new Set(failures.filter((failure) => failure.check === 'GROWTH').map((failure) => failure.project));
    for (const name of Object.keys(expected.growth ?? {})) {
      if (!(name in result.growth) && !stopped.has(name)) fail('GROWTH', name, 'no longer measured: the harness has no such case, or it printed no time');
    }
  } else result.growth = expected.growth ?? {};

  // Wait for the first-pass project and growth work to finish before rechecking one project at a time.
  for (const { project, first, limits } of speedRechecks) {
    let seconds;
    try {
      seconds = indexed(dist, project, false).seconds;
    } catch (error) {
      if (update) throw error;
      const check = error instanceof Stopped ? 'SPEED' : 'SETUP';
      const why = String(error?.message ?? error).replace(/\s+/g, ' ').trim();
      fail(check, project.id, `first ${first.toFixed(3)} s; recheck failed: ${why}`);
      continue;
    }
    for (const { limit, label } of limits) {
      const timing = `first ${first.toFixed(3)} s; recheck ${seconds.toFixed(3)} s (${label})`;
      if (seconds > limit) fail('SPEED', project.id, timing);
      else console.log(`SPEED ${project.id} recovered: ${timing}`);
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------------------------

const minutes = ((Date.now() - started) / 60000).toFixed(1);
if (update) {
  // Times are not kept: they are one machine's. The cases measured are, so one that vanishes is seen.
  const growthKept = Object.fromEntries(Object.keys(result.growth).sort().map((name) => [name, true]));
  // With --only, the rest stay as they were kept.
  const projects = Object.fromEntries(Object.entries({ ...(only ? expected.projects : {}), ...result.projects }).sort(([a], [b]) => a.localeCompare(b)));
  // One project a line, so a pull request shows which projects a change touched.
  const lines = Object.entries(projects).map(([id, entry]) => `    ${JSON.stringify(id)}: ${JSON.stringify(entry)}`);
  writeFileSync(expectedPath, `{\n  "projects": {\n${lines.join(',\n')}\n  },\n  "growth": ${JSON.stringify(growthKept)}\n}\n`);
  const setup = failures.filter((failure) => failure.check === 'SETUP');
  console.log(`kept the results of ${Object.keys(projects).length} projects and ${Object.keys(growthKept).length} growth cases in ${minutes} minutes`);
  for (const failure of setup) console.log(`  ${failure.project}: ${failure.what}`);
  // Growth is a fact about the build, not about what was kept: it fails an update too.
  const growing = failures.filter((failure) => failure.check === 'GROWTH');
  for (const { check, project, what } of failures) {
    if (check === 'SPEED' || check === 'GROWTH') console.log(`  ${check} ${project}: ${what}`);
  }
  process.exit(setup.length || growing.length ? 1 : 0);
}
for (const note of notes.slice(0, 20)) console.log(`note: ${note}`);
if (notes.length > 20) console.log(`note: and ${notes.length - 20} more`);
if (failures.length === 0) {
  const sized = flag('--no-growth') || only ? 'growth not run' : `${Object.keys(result.growth).length} growth cases`;
  console.log(`\nPASS: ${Object.keys(result.projects).length} projects, ${sized}, ${minutes} minutes`);
  process.exit(0);
}
const byCheck = new Map();
for (const failure of failures) byCheck.set(failure.check, [...(byCheck.get(failure.check) ?? []), failure]);
for (const [check, list] of byCheck) {
  console.log(`\n${check}: ${list.length}`);
  const shown = check === 'SPEED' ? list : list.slice(0, 25);
  for (const failure of shown) console.log(`  ${failure.project}: ${failure.what}`);
  if (shown.length < list.length) console.log(`  and ${list.length - shown.length} more`);
}
console.log(`\nFAIL: ${failures.length} in ${minutes} minutes. See scripts/regression/README.md for what each means.`);
process.exit(1);
