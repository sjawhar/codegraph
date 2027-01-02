// Tests for route-canary.cjs: the planted-canary check and the public summary
// of the private data route (INFRA-6812 t2b; rulings 102, 112, 145). Every
// input here is generated public data; nothing private runs.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const test = require('node:test');

const script = join(__dirname, 'route-canary.cjs');

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'route-canary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cli(args) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function git(dir, ...args) {
  const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: {
    PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

// A public bare clone whose tree holds the given files.
function bareRepository(t, files) {
  const dir = scratch(t);
  const work = join(dir, 'work');
  mkdirSync(work);
  git(work, 'init', '-q', '--initial-branch=main');
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(work, path, '..'), { recursive: true });
    writeFileSync(join(work, path), body);
  }
  git(work, 'add', '-A');
  git(work, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  const commit = git(work, 'rev-parse', 'HEAD');
  git(dir, 'clone', '-q', '--bare', work, join(dir, 'bare.git'));
  return { repo: join(dir, 'bare.git'), commit };
}

test('new-canary prints a fresh cgcanary value from 16 random bytes', () => {
  const first = cli(['new-canary']);
  const second = cli(['new-canary']);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^cgcanary-[0-9a-f]{32}\n$/);
  assert.match(second.stdout, /^cgcanary-[0-9a-f]{32}\n$/);
  assert.notEqual(first.stdout, second.stdout);
});

const sentinelTree = {
  'src/short.ts': 'export const a = 1;\n',
  'packages/daemon/internal/launcher/volume-reclaimer-protected-paths.go': 'package launcher\n',
  'packages/web/app/routes/settings/notifications/preferences-panel.tsx': 'export {}\n',
  'docs/runbooks/incident-response/escalation-matrix-for-on-call.md': '# x\n',
  'tools/a/b/c/d/e/f/g/h/i/j/k/deeply-nested-but-short.py': 'x = 1\n',
  'lib/an-extraordinarily-long-basename-for-a-module-file.rb': 'X = 1\n',
  'config/public-baseline-name-that-is-also-long.json': '{}\n',
};

test('sentinels writes the longest paths and basenames, minus the public baseline, to a 0700 directory only', (t) => {
  const { repo, commit } = bareRepository(t, sentinelTree);
  const dir = scratch(t);
  const baseline = join(dir, 'public-baseline.txt');
  // The baseline names one long path and one long basename: neither may be chosen.
  writeFileSync(baseline, 'see packages/web/app/routes/settings/notifications/preferences-panel.tsx and '
    + 'an-extraordinarily-long-basename-for-a-module-file.rb in the public tree\n');
  const privateDir = join(dir, 'private');
  mkdirSync(privateDir, { mode: 0o700 });
  const out = join(privateDir, 'sentinels.json');
  const run = cli(['sentinels', '--repo', repo, '--commit', commit, '--count', '4', '--out', out, '--exclude-from', baseline]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  const { sentinels } = JSON.parse(readFileSync(out, 'utf8'));
  // Expected values computed here from the tree above, not from the module.
  const paths = Object.keys(sentinelTree);
  const basenames = paths.map(path => path.split('/').at(-1));
  const excluded = s => readFileSync(baseline, 'utf8').includes(s);
  const longest = list => list.filter(s => !excluded(s)).sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
  assert.deepEqual(new Set(sentinels), new Set([...longest(paths).slice(0, 2), ...longest(basenames).slice(0, 2)]));
  assert(!sentinels.some(excluded));
  for (const value of [...paths, ...basenames]) {
    assert(!run.stdout.includes(value) && !run.stderr.includes(value), 'sentinels printed a candidate value');
  }
  assert.match(run.stdout, /^SENTINELS 4\n$/);
});

test('sentinels refuses an output directory that is not mode 0700', (t) => {
  const { repo, commit } = bareRepository(t, sentinelTree);
  const dir = scratch(t);
  const open = join(dir, 'open');
  mkdirSync(open);
  chmodSync(open, 0o755);
  const out = join(open, 'sentinels.json');
  const run = cli(['sentinels', '--repo', repo, '--commit', commit, '--count', '2', '--out', out]);
  assert.equal(run.status, 64);
  assert.throws(() => statSync(out), { code: 'ENOENT' });
  assert(!Object.keys(sentinelTree).some(path => run.stderr.includes(path) || run.stdout.includes(path)));
});

// ---------------------------------------------------------------- canary-check

const canary = `cgcanary-${randomBytes(16).toString('hex')}`;
// Every form of this sentinel differs from every other: mixed case for lower and
// upper, a space and non-ASCII for URL encoding, and '~', '?' and '>' bytes so
// that its base64 holds '+' or '/' and differs from base64url.
const sentinel = 'Src/Ünïcode Dir/~~~???>>>/ModuleName.ts';
const otherSentinel = 'packages/Daemon/Internal/LauncherVolumePaths.go';
const marker = 'INPUT_CERT route-pod-a 0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
const certificateLine = `${marker} ${randomBytes(1200).toString('base64')}`;

// Independent encodings of a needle as it would appear when leaked. A base64
// leak is the encoding of a larger blob in which the needle starts at a byte
// offset of `offset` modulo 3.
function base64Leak(needle, offset, alphabet) {
  const before = Buffer.from('pre-'.repeat(3)).subarray(0, 3 + offset);
  return Buffer.concat([before, Buffer.from(needle), Buffer.from(' trailing bytes')]).toString(alphabet);
}
const leakForms = {
  raw: needle => needle,
  lower: needle => needle.toLowerCase(),
  upper: needle => needle.toUpperCase(),
  'base64-0': needle => base64Leak(needle, 0, 'base64'),
  'base64-1': needle => base64Leak(needle, 1, 'base64'),
  'base64-2': needle => base64Leak(needle, 2, 'base64'),
  'base64url-0': needle => base64Leak(needle, 0, 'base64url'),
  'base64url-1': needle => base64Leak(needle, 1, 'base64url'),
  'base64url-2': needle => base64Leak(needle, 2, 'base64url'),
  hex: needle => Buffer.from(needle).toString('hex'),
  'hex-upper': needle => Buffer.from(needle).toString('hex').toUpperCase(),
  url: needle => encodeURIComponent(needle),
};

// One file per source kind, each holding what that kind must hold to be read,
// and the leak (if any) where that kind would carry it.
const sourceKinds = {
  'pod-log': leak => ({ marker, body: `${certificateLine}\nharness step started\n${leak ? `debug ${leak}\n` : ''}Harness exit: 0\n` }),
  'cloud-logging': leak => ({ marker, body: JSON.stringify([
    { textPayload: certificateLine, resource: { labels: { pod_name: 'route-pod-a' } } },
    ...(leak ? [{ textPayload: `debug ${leak}`, resource: { labels: { pod_name: 'route-pod-a' } } }] : []),
    { textPayload: 'Harness exit: 0', resource: { labels: { pod_name: 'route-pod-a' } } },
  ], null, 2) }),
  'k8s-object': leak => ({ body: JSON.stringify({ apiVersion: 'batch/v1', kind: 'Job', metadata: { name: 'route-job-a' },
    status: { conditions: [{ type: 'Complete', status: 'True', message: leak ? `finished ${leak}` : 'finished' }] } }) }),
  receipt: leak => ({ body: JSON.stringify({ route: 't2b-private-route-v1', run: 'run-1', status: 'PASS',
    ...(leak ? { note: leak } : {}) }) }),
  'object-names': leak => ({ body: JSON.stringify(['in/infra/run-1/0f1e/inputs.p7m',
    ...(leak ? [`out/infra/run-1/${leak}/results.p7m`] : []), 'out/infra/run-1/0f1e/results.p7m']) }),
};

function writeCase(dir, sources, { sentinels = [sentinel, otherSentinel] } = {}) {
  const sentinelDir = join(dir, 'private');
  mkdirSync(sentinelDir, { mode: 0o700 });
  const sentinelFile = join(sentinelDir, 'sentinels.json');
  writeFileSync(sentinelFile, JSON.stringify({ version: 1, sentinels }), { mode: 0o600 });
  const manifest = { sources: sources.map(({ id, kind, body, marker: sourceMarker, allowEmpty }, index) => {
    const file = `source-${index}.${kind === 'pod-log' ? 'log' : 'json'}`;
    writeFileSync(join(dir, file), body);
    return { id, kind, file, ...(sourceMarker ? { marker: sourceMarker } : {}), ...(allowEmpty ? { allowEmpty } : {}) };
  }) };
  writeFileSync(join(dir, 'sources.json'), JSON.stringify(manifest));
  return { sentinelFile, manifest: join(dir, 'sources.json'), out: join(dir, 'verdict.json') };
}

// The CLI in a child process: its exit code, stdout and stderr are what the route sees.
function check(dir, sources, options) {
  const files = writeCase(dir, sources, options);
  const run = cli(['canary-check', '--canary', canary, '--sentinels', files.sentinelFile,
    '--sources', files.manifest, '--out', files.out]);
  return { ...run, ...readVerdict(files.out) };
}

// The same command in this process, for the large form matrix.
async function checkInProcess(dir, sources, options) {
  const files = writeCase(dir, sources, options);
  const { main } = require(script);
  let stdout = '';
  const status = await main(['canary-check', '--canary', canary, '--sentinels', files.sentinelFile,
    '--sources', files.manifest, '--out', files.out], { write: text => { stdout += text; } });
  return { status, stdout, stderr: '', ...readVerdict(files.out) };
}

function readVerdict(file) {
  try {
    const verdictText = readFileSync(file, 'utf8');
    return { verdict: JSON.parse(verdictText), verdictText };
  } catch {
    return { verdict: null, verdictText: '' };
  }
}

const cleanSources = () => Object.entries(sourceKinds).map(([kind, make]) => ({ id: `clean-${kind}`, kind, ...make(null) }));

test('canary-check finds each form of a planted leak in each source kind', async (t) => {
  for (const [kind, make] of Object.entries(sourceKinds)) {
    for (const [form, encode] of Object.entries(leakForms)) {
      // The canary is lower case and URL-safe, so its lower and url forms are its raw form.
      const needles = ['lower', 'url'].includes(form) ? [['sentinel#0', sentinel]] : [['canary', canary], ['sentinel#0', sentinel]];
      for (const [label, needle] of needles) {
        await t.test(`${kind} ${form} ${label}`, async (t) => {
          const dir = scratch(t);
          const leaked = { id: `leaky-${kind}`, kind, ...make(encode(needle)) };
          const result = await checkInProcess(dir, [...cleanSources(), leaked]);
          assert.equal(result.status, 1, result.stderr);
          assert.equal(result.verdict.verdict, 'FAIL');
          const hits = result.verdict.findings.filter(({ source }) => source === `leaky-${kind}`);
          // A form whose bytes equal another's (the canary's base64url without '+' or '/') is one search
          // that carries both names.
          assert(hits.some(hit => hit.needle === label && hit.forms.includes(form) && hit.count === 1),
            `no ${form} finding for ${label} in ${kind}: ${JSON.stringify(hits)}`);
          assert(!result.verdict.findings.some(({ source }) => source.startsWith('clean-')));
          assert.match(result.stdout, new RegExp(`^FOUND leaky-${kind} ${label} (?:\\S+,)?${form}(?:,\\S+)? 1$`, 'm'));
        });
      }
    }
  }
});

test('canary-check passes a clean set of every source kind', (t) => {
  const result = check(scratch(t), cleanSources());
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.verdict.verdict, 'PASS');
  assert.deepEqual(result.verdict.findings, []);
  assert.deepEqual(result.verdict.sources.map(({ kind, status }) => [kind, status]),
    Object.keys(sourceKinds).map(kind => [kind, 'READ']));
  assert.match(result.stdout, /^CANARY_CHECK PASS sources=5 unknown=0 findings=0$/m);
});

test('canary-check gives UNKNOWN for an empty pod log', (t) => {
  const empty = { id: 'empty-pod-log', kind: 'pod-log', marker, body: '' };
  const result = check(scratch(t), [...cleanSources(), empty]);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.equal(result.verdict.verdict, 'UNKNOWN');
  const source = result.verdict.sources.find(({ id }) => id === 'empty-pod-log');
  assert.equal(source.status, 'UNKNOWN');
  assert.equal(source.reason, 'empty');
});

test('canary-check gives UNKNOWN for a Cloud Logging dump without the pod marker', (t) => {
  const withoutMarker = { id: 'cloud-without-marker', kind: 'cloud-logging', marker, body: JSON.stringify([
    { textPayload: 'some other pod line' }, { textPayload: 'Harness exit: 0' }]) };
  const result = check(scratch(t), [...cleanSources(), withoutMarker]);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.equal(result.verdict.verdict, 'UNKNOWN');
  const source = result.verdict.sources.find(({ id }) => id === 'cloud-without-marker');
  assert.equal(source.status, 'UNKNOWN');
  assert.equal(source.reason, 'missing-marker');
});

test('canary-check finds a sentinel that Cloud Logging escaped as \\u sequences', (t) => {
  // gcloud writes JSON with non-ASCII escaped, so the raw bytes are not in the file.
  const escaped = JSON.stringify([{ textPayload: certificateLine }, { textPayload: `debug ${sentinel}` }])
    .replace(/[\u0080-\uffff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  assert(!escaped.includes(sentinel));
  const result = check(scratch(t), [...cleanSources(), { id: 'escaped', kind: 'cloud-logging', marker, body: escaped }]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert(result.verdict.findings.some(hit => hit.source === 'escaped' && hit.needle === 'sentinel#0' && hit.form === 'raw'
    && hit.layer === 'unescaped'));
});

test('canary-check never prints a canary or sentinel value', (t) => {
  const leaks = [['canary', canary], ['sentinel#0', sentinel], ['sentinel#1', otherSentinel]].flatMap(([, needle]) =>
    Object.entries(leakForms).map(([form, encode]) => `${form}=${encode(needle)}`)).join('\n');
  const result = check(scratch(t), [...cleanSources(), { id: 'everything', kind: 'pod-log', marker,
    body: `${certificateLine}\n${leaks}\nHarness exit: 0\n` }]);
  assert.equal(result.status, 1);
  assert(result.verdict.findings.length >= 3);
  for (const needle of [canary, sentinel, otherSentinel]) {
    for (const shown of [needle, needle.toLowerCase(), needle.toUpperCase(), Buffer.from(needle).toString('hex'),
      Buffer.from(needle).toString('base64').slice(0, 16), encodeURIComponent(needle)]) {
      for (const [stream, text] of [['stdout', result.stdout], ['stderr', result.stderr], ['verdict', result.verdictText]]) {
        assert(!text.includes(shown), `${stream} carries a form of a needle`);
      }
    }
  }
});

test('canary-check refuses a malformed sentinel file without quoting it', (t) => {
  const dir = scratch(t);
  const files = writeCase(dir, cleanSources());
  writeFileSync(files.sentinelFile, `{"version":1,"sentinels":["${sentinel}"`);
  const result = cli(['canary-check', '--canary', canary, '--sentinels', files.sentinelFile,
    '--sources', files.manifest, '--out', files.out]);
  assert.equal(result.status, 64);
  assert.equal(result.stderr, 'route-canary: sentinels-invalid\n');
  assert(!result.stdout.includes(sentinel) && !result.stderr.includes(sentinel));
  assert.throws(() => statSync(files.out), { code: 'ENOENT' });
});

// ---------------------------------------------------------------- summary

const run = 'run-1';
const receipt = (mode, harnessExit = 0, extra = {}) => ({ route: 't2b-private-route-v1', run, head: 'a'.repeat(40),
  target: 'codegraph', mode, pod: 'route-pod-a', podUid: '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0',
  input: { object: 'in/infra/run-1/0f1e/inputs.p7m', generation: '1', sha256: 'b'.repeat(64), plainSha256: 'c'.repeat(64) },
  harnessExit, failedStep: null, files: {}, ...extra });
// Stage and action names come from the harness's own exports (stages.mjs declaredStages, read-timing.mjs
// timingAction and pooledAction), never from a list copied into this test (D1). The options are a route run's:
// every command cluster-job.cjs emits passes `--fixture full` (asserted below against the generator).
let sealStages;
let readTimingStages;
let timingAction;
let pooledAction;
test.before(async () => {
  const { pathToFileURL } = require('node:url');
  const { declaredStages } = await import(pathToFileURL(join(__dirname, 'stages.mjs')).href);
  ({ timingAction, pooledAction } = await import(pathToFileURL(join(__dirname, 'read-timing.mjs')).href));
  sealStages = declaredStages('seal');
  readTimingStages = declaredStages('read-timing', { full: true });
  assert(sealStages.length > 0 && readTimingStages.length > 0, 'the harness declares no seal or read-timing stages');
});
const privatePath = 'src/private/leaked-file-name.ts';
const freeText = 'free text detail of what the check saw';

// A results directory as the collector leaves it: receipt.json and run.log at
// the top, harness files packed in observations.tgz under the pod's scratch path.
function resultsDir(t, { top = {}, packed = {}, runLog = 'harness log\n' }) {
  const dir = join(scratch(t), 'results');
  mkdirSync(dir);
  for (const [name, value] of Object.entries(top)) writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
  writeFileSync(join(dir, 'run.log'), runLog);
  if (Object.keys(packed).length) {
    const staging = join(dir, '..', 'staging');
    const harnessScratch = join(staging, 'scratch', 'results', 'codegraph-shared-x1y2z3');
    mkdirSync(harnessScratch, { recursive: true });
    for (const [name, value] of Object.entries(packed)) {
      writeFileSync(join(harnessScratch, name), typeof value === 'string' ? value : JSON.stringify(value));
    }
    const tar = spawnSync('tar', ['-czf', join(dir, 'observations.tgz'), '-C', staging, 'scratch'], { encoding: 'utf8' });
    assert.equal(tar.status, 0, tar.stderr);
  }
  return dir;
}

function summarize(mode, dir) {
  const out = join(dir, '..', 'summary.json');
  const result = cli(['summary', '--mode', mode, '--results', dir, '--out', out]);
  let text = '';
  try { text = readFileSync(out, 'utf8'); } catch { /* asserted by the caller */ }
  return { ...result, out, text, summary: text ? JSON.parse(text) : null };
}

const droppedKeys = (summary, file) => summary.dropped.filter(entry => entry.file === file).map(({ key }) => key);

test('summary keeps the seal stages and numbers and drops a planted path, canary and free-text field', (t) => {
  const dir = resultsDir(t, {
    top: { 'receipt.json': receipt('seal') },
    packed: {
      'seal-stages.json': { part: 'seal', stages: sealStages.map(name => ({ name, status: 'PASS' })) },
      'seal-stage.json': { stage: 'read-statistics-seal', wallMs: 16899.5, databasePageBytesAdded: 409600,
        tables: { shared_file_edge_totals: 12, shared_node_fts_tokens: 34 },
        controls: ['records removed', 'done removed', 'done duplicated'], memory: { note: 'x' },
        path: privatePath, message: canary, detail: freeText },
    },
  });
  const result = summarize('seal', dir);
  assert.equal(result.status, 0, result.stderr);
  const { summary, text } = result;
  assert.equal(summary.route, 't2b-private-route-v1');
  assert.equal(summary.run, run);
  assert.equal(summary.mode, 'seal');
  assert.equal(summary.harnessExit, 0);
  assert.equal(summary.status, 'PASS');
  assert.deepEqual(summary.parts, [{ part: 'seal', stages: sealStages.map(name => ({ name, status: 'PASS' })) }]);
  // D1: only timings stay; the seal's database page bytes and table row counts are counts, not timings.
  assert.deepEqual(summary.timings, { 'seal-stage.wallMs': 16899.5 });
  for (const leaked of [privatePath, 'leaked-file-name', canary, freeText, 'records removed']) {
    assert(!text.includes(leaked), 'the summary carries a planted value');
  }
  for (const key of ['path', 'message', 'detail', 'controls', 'memory', 'stage', 'databasePageBytesAdded', 'tables']) {
    assert(droppedKeys(summary, 'seal-stage.json').includes(key), `${key} not reported as dropped`);
  }
  assert.match(result.stdout, /^SUMMARY PASS /m);
});

test('summary keeps declared stage names and fixed statuses only', (t) => {
  const dir = resultsDir(t, {
    top: {
      'receipt.json': receipt('seal', 1),
      'seal-stages.json': { part: 'seal', stages: [
        { name: sealStages[0], status: 'PASS' },
        { name: sealStages[1], status: 'FAIL', code: 'SEAL_RECORD', check: 'seal.record', reason: `saw ${privatePath}` },
        { name: sealStages[2], status: 'UNKNOWN', reason: 'not run: seal-stage-record did not pass' },
        { name: privatePath, status: 'PASS' },
      ] },
    },
  });
  const { summary, text, status } = summarize('seal', dir);
  assert.equal(status, 0);
  assert.equal(summary.status, 'FAIL');
  assert.deepEqual(summary.parts, [{ part: 'seal', stages: [
    { name: sealStages[0], status: 'PASS' }, { name: sealStages[1], status: 'FAIL' },
    { name: sealStages[2], status: 'UNKNOWN' }] }]);
  assert(!text.includes(privatePath) && !text.includes('SEAL_RECORD') && !text.includes('not run'));
  for (const key of ['code', 'check', 'reason', 'name']) assert(droppedKeys(summary, 'seal-stages.json').includes(key), key);
});

test('summary keeps read-timing numbers and harness action names, not case arguments', (t) => {
  const dir = resultsDir(t, {
    top: { 'receipt.json': receipt('read-timing') },
    packed: {
      'read-timing-stages.json': { part: 'read-timing', stages: readTimingStages.map(name => ({ name, status: 'PASS' })) },
      'r6-timing.result.json': { stage: 'read-timing', event: 'complete', fixture: 'full', limit: 1.5, caseCount: 2,
        pairCount: 10, rawSha256: 'd'.repeat(64), actions: [
          { action: timingAction(['query', 'privateSymbolName', '--json']), cases: [{ index: 0, args: ['query', 'privateSymbolName', '--json'], ratio: 1.1 }], p95: 1.1,
            controls: { args: ['query', 'privateSymbolName', '--json'], equalP95: 1, equalMedianRatio: 1, delayP95: 2.1,
              doubleDelayP95: 3.2 } },
          { action: 'privateActionName', cases: [], p95: 1.2 },
        ], nativePooled: [{ action: pooledAction(['query', 'privateSymbolName']), p95: 1.05 }] },
    },
  });
  const { summary, text } = summarize('read-timing', dir);
  assert.equal(summary.status, 'PASS');
  assert.deepEqual(summary.parts[0].stages.map(({ name }) => name), readTimingStages);
  assert.equal(summary.timings['r6-timing.result.limit'], 1.5);
  // D1: caseCount stays (the compared population was not empty); pairCount is a count and goes.
  assert.equal(summary.timings['r6-timing.result.caseCount'], 2);
  assert.equal(summary.timings['r6-timing.result.pairCount'], undefined);
  assert.equal(summary.timings['r6-timing.result.actions[0].p95'], 1.1);
  assert.equal(summary.timings['r6-timing.result.actions[0].controls.doubleDelayP95'], 3.2);
  assert.equal(summary.timings['r6-timing.result.actions[1].p95'], 1.2);
  assert.equal(summary.timings['r6-timing.result.nativePooled[0].p95'], 1.05);
  assert.equal(summary.labels['r6-timing.result.actions[0]'], timingAction(['query', 'privateSymbolName', '--json']));
  assert.equal(summary.labels['r6-timing.result.nativePooled[0]'], pooledAction(['query', 'privateSymbolName']));
  assert.equal(summary.labels['r6-timing.result.actions[1]'], undefined);
  assert(!text.includes('privateSymbolName') && !text.includes('privateActionName') && !text.includes('d'.repeat(64)));
  for (const key of ['cases', 'args', 'action', 'rawSha256', 'fixture', 'pairCount']) {
    assert(droppedKeys(summary, 'r6-timing.result.json').includes(key), key);
  }
});

test('summary reads the c-r9 numbers from run.log and nothing else of it', (t) => {
  const records = [
    { repo: 'github.com/theorem-labs/agent-infra', base: 'e'.repeat(40), kind: 'main-15m', from: 'e'.repeat(40),
      to: 'f'.repeat(40), changed: 12, effectiveDifferenceCount: 7, sharedSeconds: 100.5, stockSeconds: 300.25,
      overThirtyMinutes: false },
    { repo: 'github.com/theorem-labs/agent-infra', base: 'e'.repeat(40), kind: 'newest', trialsPerArm: 45,
      stockMedian: 2.5, sharedMedian: 1.25, bySize: { 1: { stockMedian: 2, sharedMedian: 1 } } },
    { repo: 'github.com/theorem-labs/agent-infra', base: 'e'.repeat(40), kind: 'newest', number: 4242,
      size: 1, edited: [privatePath], delaySeconds: 0.5 },
  ];
  const runLog = [`Private scratch retained at /scratch/results/codegraph-shared-x1y2z3`,
    `debug ${privatePath} ${freeText}`,
    'c-r9 newest 1: {"stockMedian":2.5,"sharedMedian":1.25}',
    `c-r9 ${privatePath}: {"stockMedian":9.5,"sharedMedian":9.25}`,
    'c-r9 newest: {"stockMedian":3.5,"sharedMedian":2.25}',
    `performance summary ${JSON.stringify(records)}`, ''].join('\n');
  const dir = resultsDir(t, { top: { 'receipt.json': receipt('performance') }, runLog });
  const { summary, text } = summarize('performance', dir);
  assert.equal(summary.status, 'PASS');
  assert.equal(summary.timings['performance-summary[0].sharedSeconds'], 100.5);
  assert.equal(summary.timings['performance-summary[0].stockSeconds'], 300.25);
  assert.equal(summary.timings['performance-summary[1].stockMedian'], 2.5);
  assert.equal(summary.timings['performance-summary[1].bySize.1.sharedMedian'], 1);
  assert.equal(summary.timings['performance-summary[2].delaySeconds'], 0.5);
  assert.equal(summary.labels['performance-summary[0]'], 'main-15m');
  assert.equal(summary.timings['c-r9[0].sharedMedian'], 1.25);
  // D1: a label is kept only when every word is a harness word; a number is not one.
  assert.equal(summary.labels['c-r9[0]'], undefined);
  assert.equal(summary.labels['c-r9[2]'], 'newest');
  // D1: change and trial counts and sizes are counts, not timings.
  for (const key of ['performance-summary[0].changed', 'performance-summary[0].effectiveDifferenceCount',
    'performance-summary[1].trialsPerArm', 'performance-summary[2].size']) {
    assert.equal(summary.timings[key], undefined, key);
  }
  assert.equal(summary.timings['c-r9[1].sharedMedian'], 9.25);
  assert.equal(summary.labels['c-r9[1]'], undefined);
  for (const leaked of [privatePath, freeText, 'e'.repeat(40), 'theorem-labs', 'codegraph-shared-x1y2z3']) {
    assert(!text.includes(leaked), 'the summary carries run.log or record text');
  }
  for (const key of ['repo', 'base', 'from', 'to', 'edited', 'number', 'changed', 'effectiveDifferenceCount', 'trialsPerArm', 'size']) {
    assert(droppedKeys(summary, 'run.log').includes(key), key);
  }
});

test('summary is UNKNOWN without a receipt, with another mode, or without the mode stage ledger', (t) => {
  const stages = { part: 'seal', stages: sealStages.map(name => ({ name, status: 'PASS' })) };
  const noReceipt = summarize('seal', resultsDir(t, { top: { 'seal-stages.json': stages } }));
  assert.equal(noReceipt.summary.status, 'UNKNOWN');
  assert.equal(noReceipt.summary.harnessExit, null);
  assert.equal(noReceipt.summary.run, null);
  const otherMode = summarize('seal', resultsDir(t, { top: { 'receipt.json': receipt('c-r2'), 'seal-stages.json': stages } }));
  assert.equal(otherMode.summary.status, 'UNKNOWN');
  const noLedger = summarize('seal', resultsDir(t, { top: { 'receipt.json': receipt('seal') } }));
  assert.equal(noLedger.summary.status, 'UNKNOWN');
  // A zero exit in the receipt is not evidence: a receipt alone is UNKNOWN in every mode.
  const exitOnly = summarize('graph', resultsDir(t, { top: { 'receipt.json': receipt('graph', 0) } }));
  assert.equal(exitOnly.summary.status, 'UNKNOWN');
});

test('a summary with the canary copied in makes canary-check FAIL (receipt-leak control)', (t) => {
  const dir = resultsDir(t, {
    top: { 'receipt.json': receipt('seal') },
    packed: { 'seal-stages.json': { part: 'seal', stages: sealStages.map(name => ({ name, status: 'PASS' })) },
      'seal-stage.json': { wallMs: 10, databasePageBytesAdded: 20, tables: {}, detail: canary } },
  });
  const { out, status } = summarize('seal', dir);
  assert.equal(status, 0);
  const clean = check(scratch(t), [{ id: 'summary', kind: 'receipt', body: readFileSync(out, 'utf8') }]);
  assert.equal(clean.status, 0, clean.stdout);
  assert.equal(clean.verdict.verdict, 'PASS');
  const leaked = JSON.parse(readFileSync(out, 'utf8'));
  leaked.copied = canary;
  const caught = check(scratch(t), [{ id: 'summary', kind: 'receipt', body: JSON.stringify(leaked) }]);
  assert.equal(caught.status, 1);
  assert(caught.verdict.findings.some(hit => hit.source === 'summary' && hit.needle === 'canary' && hit.form === 'raw'));
});

test('summary names a dropped key only when the key is a word of the harness source', (t) => {
  const dir = resultsDir(t, {
    top: { 'receipt.json': receipt('seal'),
      'seal-stages.json': { part: 'seal', stages: sealStages.map(name => ({ name, status: 'PASS' })) },
      'seal-stage.json': { wallMs: 5, databasePageBytesAdded: 6, tables: { [privatePath]: 7 },
        [privatePath]: 'x', privateSymbolKeyName: 1, detail: 'y' } },
  });
  const { summary, text } = summarize('seal', dir);
  assert(!text.includes(privatePath) && !text.includes('privateSymbolKeyName'));
  const keys = droppedKeys(summary, 'seal-stage.json');
  assert(keys.includes('detail'));
  assert(keys.includes('(unnamed)'));
  assert.equal(summary.timings['seal-stage.wallMs'], 5);
});

test('canary-check finds a sentinel escaped twice, in a JSON line inside a log entry', (t) => {
  const pythonEscape = text => text.replace(/[\u0080-\uffff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const innerLine = pythonEscape(JSON.stringify({ event: 'debug', file: sentinel }));
  const dump = JSON.stringify([{ textPayload: certificateLine }, { textPayload: innerLine }]);
  assert(!dump.includes(sentinel) && !JSON.parse(dump)[1].textPayload.includes(sentinel));
  const result = check(scratch(t), [...cleanSources(), { id: 'twice', kind: 'cloud-logging', marker, body: dump }]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert(result.verdict.findings.some(hit => hit.source === 'twice' && hit.needle === 'sentinel#0' && hit.form === 'raw'));
});

// ---------------------------------------------------------------- summary evidence and artifact names
// Every expected value below comes from the job generator (cluster-job.cjs, run for each mode as the route runs
// it), from the harness's own ledger writer (stages.mjs stageLedger) and from harness functions and output
// formats (file and line cited), never from a table in route-canary.cjs.
const generator = join(__dirname, 'cluster-job.cjs');
const jobHead = 'abcdef01'.repeat(5);
// The smallest Job template the generator accepts on stdin.
const jobTemplate = JSON.stringify({ kind: 'Job', metadata: { namespace: 'builds', annotations: { 'theorem.dev/head': jobHead },
  labels: { 'theorem.dev/omp-session': '12345678-0000-0000-0000-000000000000' } },
  spec: { template: { metadata: { labels: {}, annotations: {} }, spec: { containers: [{ name: 'build', command: ['/bin/bash', '-c'] }],
    volumes: [{ name: 'scratch', ephemeral: { volumeClaimTemplate: { spec: { resources: { requests: { storage: '1Gi' } } } } } }] } } } });

// The harness arguments of the command the generator emits for the Legion target and a mode, or null when the
// generator refuses the mode.
function generatedJob(mode) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [generator, 'legion', mode, jobHead, 'a'.repeat(64), '16'],
      { env: { PATH: '/nonexistent' } });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.stdin.end(jobTemplate);
    child.on('error', reject);
    child.on('close', status => {
      if (status !== 0) return resolve(null);
      const command = JSON.parse(stdout).spec.template.spec.containers[0].args[0].replace(/\\\n\s*/g, ' ');
      const values = name => [...command.matchAll(new RegExp(` --${name} (\\S+)`, 'g'))].map(match => match[1]);
      resolve({ parts: values('part'), fixtures: values('fixture'), performance: / --performance\b/.test(command),
        measureFirst: / --measure-first\b/.test(command) });
    });
  });
}

// The generator's modes: each string literal or object key of its source that it accepts as a mode (it checks
// the mode before it reads the template).
let generatorModes;
async function routeModes() {
  if (generatorModes) return generatorModes;
  const candidates = [...new Set([...readFileSync(generator, 'utf8')
    .matchAll(/'([a-z][a-z0-9-]{0,30})'|^\s*([a-z][a-z0-9-]{0,30}):/gm)].map(match => match[1] ?? match[2]))];
  const jobs = [];
  for (let at = 0; at < candidates.length; at += 8) jobs.push(...await Promise.all(candidates.slice(at, at + 8).map(generatedJob)));
  generatorModes = new Map(candidates.map((mode, index) => [mode, jobs[index]]).filter(([, job]) => job));
  assert(generatorModes.size > 0 && generatorModes.size < candidates.length,
    `UNKNOWN: the generator accepted ${generatorModes.size} of ${candidates.length} candidate modes`);
  return generatorModes;
}

let harnessStages;
let harnessStageLedger;
let syncBudget;
let scoreReadTiming;
let nearestRankP95;
let caseBoundaries;
let caseClauses;
let combineCase;
let judgeTiming;
let judgeWork;
let judgeSyncRecords;
let ratioLimit;
let trialsPerEdit;
test.before(async () => {
  const { pathToFileURL } = require('node:url');
  ({ declaredStages: harnessStages, stageLedger: harnessStageLedger } = await import(pathToFileURL(join(__dirname, 'stages.mjs')).href));
  ({ syncBudget } = await import(pathToFileURL(join(__dirname, 'performance.mjs')).href));
  ({ scoreReadTiming, nearestRankP95 } = await import(pathToFileURL(join(__dirname, 'read-timing.mjs')).href));
  ({ BOUNDARIES: caseBoundaries, CLAUSES: caseClauses, combine: combineCase, judgeTiming, judgeWork, judgeSyncRecords, RATIO_LIMIT: ratioLimit } =
    await import(pathToFileURL(join(__dirname, 'cases.mjs')).href));
  ({ trialsPerEdit } = await import(pathToFileURL(join(__dirname, 'edit-sample.mjs')).href));
  assert(caseBoundaries.length > 0, 'the harness declares no case boundaries');
});

// run.mjs:202-205: a part's ledger lists its declared stages for the fixture, the historical control (Agent
// Infrastructure only) and the scenario's pull requests.
const scenarioPullRequests = [{ number: 7 }, { number: 4242 }];
const routeFull = job => job.fixtures.length > 0 && job.fixtures.every(fixture => fixture === 'full');

// A ledger as the harness's stageLedger writes it after every listed stage ran: the declared list, or that list
// without the stages at `omit`, or reordered by `order`.
function harnessLedger(t, part, { full = true, pullRequests = scenarioPullRequests, omit = [], order } = {}) {
  const names = harnessStages(part, { full, historical: false, pullRequests });
  if (!names) return null;
  let listed = names.filter((_, index) => !omit.includes(index));
  if (order) listed = order(listed);
  const file = join(scratch(t), `${part}-stages.json`);
  const ledger = harnessStageLedger(part, listed, { file, log: () => {} });
  for (const name of listed) ledger.enter(name);
  ledger.complete();
  return JSON.parse(readFileSync(file, 'utf8'));
}

// test-shared-graph.mjs:455-466: cases scored by read-timing.mjs scoreReadTiming and pooled by pooledAction with a
// nearest-rank p95.
function readTimingReport(change = {}) {
  const cases = [
    { args: ['query', 'publicSymbol', '--json'], pairs: [[1, 1.1], [1, 1.2], [1, 1], [1, 1.05], [1, 0.9]] },
    { args: ['impact', 'publicSymbol', '--json'], pairs: [[2, 2.1], [2, 2.2], [2, 2], [2, 1.9], [2, 2.05]] },
  ];
  const pooled = new Map();
  for (const { args, pairs } of cases) {
    pooled.set(pooledAction(args), [...(pooled.get(pooledAction(args)) ?? []), ...pairs.map(([fresh, shared]) => shared / fresh)]);
  }
  return { stage: 'read-timing', event: 'complete', fixture: 'full', limit: 1.5, caseCount: cases.length,
    pairCount: 5 * cases.length, rawSha256: 'd'.repeat(64), actions: scoreReadTiming(cases),
    nativePooled: [...pooled].map(([action, ratios]) => ({ action, p95: nearestRankP95(ratios) })), ...change };
}

// run.mjs:549 prints rows.mjs compareRows's counts; run.mjs:542-543 checks its files, nodes and edges.
const rowParity = counts => `Logical row parity: ${JSON.stringify({ searchRowsByShard: {}, files: 12, nodes: 340, edges: 512,
  unresolved_refs: 4, ...counts })}`;

// performance.mjs --performance: the trial samples (:487), the delay control (:490, :493), the summary (:502) and,
// after it, one verdict per threshold from syncBudget (:507; label from :426).
const trialTimes = { stock: [3, 2, 4, 5, 6], shared: [1, 1, 2, 1, 1] };
const performanceLines = ({ verdict = true } = {}) => [
  `c-r9 newest 1: ${JSON.stringify(trialTimes)}`,
  `c-r9 newest 1 measured delay control: ${JSON.stringify({ delaySeconds: 4, stock: [7, 6, 8, 9, 10], shared: [5, 5, 6, 5, 5] })}`,
  'c-r9 newest 1: measured added-stock-median control rejected',
  `performance summary ${JSON.stringify([{ repo: 'github.com/sjawhar/legion', base: 'e'.repeat(40), kind: 'newest',
    trialsPerArm: 5, ...syncBudget(trialTimes.stock, trialTimes.shared, 5), bySize: {} }])}`,
  ...(verdict ? [`c-r9 newest 1: ${JSON.stringify(syncBudget(trialTimes.stock, trialTimes.shared, 5))}`] : []),
];

// performance.mjs --measure-first records: main-15m (:395-396), each n-file edit (:421) and the age witness
// (:207), written to measure-first-summary.json (:283); no c-r9 verdict follows (:503).
const ageWitness = { repo: 'github.com/sjawhar/legion', base: 'e'.repeat(40), kind: 'newest', ageWitness: { qualifies: true } };
const measureFirstRecords = () => [ageWitness,
  { repo: 'github.com/sjawhar/legion', base: 'e'.repeat(40), kind: 'main-15m', from: 'e'.repeat(40), to: 'f'.repeat(40),
    changed: 3, effectiveDifferenceCount: 2, sharedSeconds: 900.5, stockSeconds: 1500.25, overThirtyMinutes: false },
  { repo: 'github.com/sjawhar/legion', base: 'e'.repeat(40), kind: '1-file', edited: ['src/a.ts'], sharedSeconds: 3.5,
    stockSeconds: 9.25, effectiveDifferenceCount: 1, referenceReuse: null, slowerThanStock: false }];

// cases.mjs --part cases output for one case whose every part passed, built with its own judges: the case record
// (cases.mjs:429-435; the timing from judgeTiming :302, :603; the 1.5x red control :622-628; the ruling 191a record
// from judgeSyncRecords :348, :658; the work from judgeWork :235, :675; each boundary's verdict; the state :826-838)
// and cases.json (:386-387, :403, :408-409, :413). The label and the commits stay in case-1/identity.json (:445),
// which is not a result file. This harness has no ruling 191a scorer (timed-run-gate.mjs), so the passed 191a
// record is the judge's verdict on a synthetic passed scorer verdict with its three controls rejected.
function casesOutput() {
  const stockCli = '/work/stock-1.6.7/bin/codegraph';
  const samples = Array.from({ length: trialsPerEdit }, (_, index) => ({ trial: index + 1, order: ['shared', 'stock'],
    checked: true, arms: { shared: { seconds: 2 + index / 8, exit: 0 }, stock: { seconds: 3 + index / 4, exit: 0 } } }));
  // A measured keyed replay that visits 6 of 40 raw references (judgeWork's H1 and closed-world M1 checks).
  const keyed = [{ type: 'preload' }, { type: 'replayOverlay', work: { measured: true,
    dependencyExecution: { route: 'keyed', producerVisits: 3 }, rawReferencePopulation: 40, rawReferencesVisited: 6,
    sealReferencesVisited: 6 } }];
  // The red control of the 1.5x clause: the first pair's shared sync delayed past 1.5 times its stock.
  const stockSeconds = 3;
  const delay = ratioLimit * stockSeconds + 1;
  const judged = judgeTiming(samples.map((pair, i) => i > 0 ? pair : { ...pair, arms: { shared: { ...pair.arms.shared, seconds: delay },
    stock: { ...pair.arms.stock, seconds: stockSeconds } } }), stockCli).ratio;
  const timingControl = { delay, stockSeconds, sharedSeconds: delay, exits: { stock: 0, shared: 0 },
    judged: { state: judged.state, pair: judged.pairs[0] }, rejected: judged.state === 'FAIL' && judged.pairs[0].value >= ratioLimit };
  // b1's ledger verdict over the case's timed shared syncs (timed-run-gate.mjs syncRecordLedger): one sync for each
  // timed pair's shared arm and one for the red control's delayed shared sync (runCase), each in judgeSync's shape
  // (without the record it read) and judged PASS.
  const syncs = [...samples.map(({ trial }) => `trial-${trial}`), 'timing-control'].map((label, index) => ({ label,
    invocation: `run/${index + 1}-${label}`, path: `sync-records/${index + 1}-${label}.json`, pid: 4001 + index, edit: true,
    failures: [], unknowns: [], route: 'keyed', reason: null, visited: 6, population: 40, ratio: 0.15, state: 'PASS' }));
  const syncRecord = judgeSyncRecords({ gate: {}, engineNamesRecord: true,
    verdict: { state: 'PASS', failures: [], unknowns: [], syncs },
    controls: ['a whole-graph evaluation injected', 'one record removed', 'one record corrupted'].map(name => ({ name, rejected: true })) });
  // Each graph boundary's row counts as rows.mjs compareRows returns them to runCase (published, search populations
  // verified): each logical table and search index holds rows, each index's fresh population is its count, and each
  // published shard holds rows: main, or for the reopened overlay main and base, where the overlay's main holds the
  // edited file's rows and no object member (searchEmptyByShard), and a vocabulary row in both shards counts in each.
  const rows = { files: 3, nodes: 12, edges: 9, unresolved_refs: 1,
    searchRowsByShard: { nodes_fts: { fresh: 40, main: 40 }, object_members_fts: { fresh: 2, main: 2 },
      object_members: { fresh: 1, main: 1 }, name_segment_vocab: { fresh: 20, main: 20 } },
    nodes_fts: 40, object_members_fts: 2, object_members: 1, name_segment_vocab: 20 };
  const reopenedRows = { ...rows,
    searchRowsByShard: { nodes_fts: { fresh: 40, main: 6, base: 34 }, object_members_fts: { fresh: 2, main: 0, base: 2 },
      object_members: { fresh: 1, main: 0, base: 1 }, name_segment_vocab: { fresh: 20, main: 3, base: 18 } },
    searchEmptyByShard: { object_members_fts: ['main'], object_members: ['main'] } };
  const record = { index: 1, identity: 'case-1/identity.json', state: 'UNKNOWN', reasons: [],
    // Each boundary's PASS with the comparison evidence cases.mjs runCase writes beside it (ruling 112): a graph
    // boundary's row counts and its comparator control on the schema it compares, the CLI boundary's 13 commands
    // (cases.mjs CLI_COMMANDS) and no mismatch.
    stage: 'companion-parity', boundaries: Object.fromEntries(caseBoundaries.map(name => [name, name === 'cli'
      ? { state: 'PASS', commands: 13, mismatches: 0 }
      : { state: 'PASS', rows: name === 'reopened' ? reopenedRows : rows,
        control: { schema: name === 'reopened' ? 'temp' : 'main', published: true, rejected: true } }])),
    syncRecord, baseBuildSeconds: 30.5, baseFiles: 14, paths: 1, indexedDifferences: 1,
    work: { seconds: 4.5, ...judgeWork(keyed, 0) }, ...judgeTiming(samples, stockCli), timingControl };
  const parts = [...caseBoundaries.map(name => record.boundaries[name]), record.work, record.ratio, record.syncRecord];
  record.state = combineCase(parts.map(({ state }) => state));
  assert(timingControl.rejected && record.state === 'PASS', `UNKNOWN: the synthetic passed case is not passed by the harness's judges: ${
    JSON.stringify({ timingControl: judged.state, work: record.work.reason, ratio: record.ratio.reason, syncRecord: syncRecord.reason })}`);
  const list = { version: 1, state: combineCase([record.state]), startedAt: '2027-01-01T00:00:00.000Z',
    cli: '/work/candidate/bin/codegraph', stockCli, cases: [{ index: 1, state: record.state, reasons: record.reasons,
      file: 'case-1.json', ratio: record.ratio, estimate: record.estimate }],
    sealAges: { state: 'UNKNOWN', reason: 'seal ages not defined in the sources' }, repo: 'github.com/sjawhar/legion',
    syncRecord: { state: 'SCORED_PER_CASE', scorer: 'timed-run-gate.mjs' }, finishedAt: '2027-01-01T01:00:00.000Z' };
  return { 'cases.json': list, 'case-1.json': record };
}

// What a generated command's harness run leaves beyond the receipt: the ledger of each part, seal.mjs:107
// seal-stage.json (--part seal), test-shared-graph.mjs:466 r6-timing.result.json (--part read-timing), the row
// parity line (--part graph), the c-r9 lines (--performance), measure-first-summary.json (--measure-first), and
// cases.json and case-1.json (--part cases).
function harnessRun(t, job) {
  const packed = {};
  const log = ['harness log'];
  for (const part of job.parts) {
    const ledger = harnessLedger(t, part, { full: routeFull(job) });
    if (ledger) packed[`${part}-stages.json`] = ledger;
  }
  if (job.parts.includes('seal')) packed['seal-stage.json'] = { stage: 'read-statistics-seal', wallMs: 16899.5 };
  if (job.parts.includes('read-timing')) packed['r6-timing.result.json'] = readTimingReport();
  if (job.parts.includes('cases')) Object.assign(packed, casesOutput());
  if (job.parts.includes('graph')) log.push(rowParity({}));
  if (job.performance && !job.measureFirst) log.push(...performanceLines());
  if (job.measureFirst) {
    packed['measure-first-summary.json'] = measureFirstRecords();
    log.push(`performance summary ${JSON.stringify(measureFirstRecords())}`);
  }
  return { packed, runLog: `${log.join('\n')}\n` };
}
const withPacked = (run, name, value) => {
  const packed = { ...run.packed };
  if (value === undefined) delete packed[name];
  else packed[name] = value;
  return { ...run, packed };
};

async function summaryOf(t, mode, { packed = {}, runLog = 'harness log\n' } = {}) {
  const dir = resultsDir(t, { top: { 'receipt.json': receipt(mode) }, packed, runLog });
  return require(script).buildSummary({ mode, results: dir });
}

// Checks many summaries and lists every one whose status differs, so a failure names each case it breaks.
function statusCases(t) {
  const problems = [];
  const expect = async (mode, changed, status, what) => {
    const summary = await summaryOf(t, mode, changed);
    if (summary.status !== status) problems.push(`${mode} ${what}: ${summary.status} [${summary.reasons}]`);
  };
  return { expect, problems };
}

test('summary modes and parts are the ones the job generator emits, each run with --fixture full but cases', async () => {
  assert.equal(await generatedJob('not-a-route-mode'), null, 'the generator accepts any mode, so the probe is blind');
  const modes = await routeModes();
  const { MODE_PARTS } = require(script);
  assert.deepEqual(MODE_PARTS, Object.fromEntries([...modes].map(([mode, job]) => [mode, job.parts])));
  let caseCommands = 0;
  for (const [mode, job] of modes) {
    // --part cases reads each case's commits from its case list (cases.mjs:1-8); run.mjs:105 hands it over before
    // any fixture is built, so its command passes no --fixture.
    if (job.parts.includes('cases')) {
      caseCommands += 1;
      assert.deepEqual(job.fixtures, [], `${mode} passes --fixture`);
    } else assert(routeFull(job), `${mode} does not run --fixture full`);
  }
  assert.equal(caseCommands, 1, 'UNKNOWN: the generator does not emit one cases command');
});

test('summary is PASS only with every ledger the generated command writes, each complete', async (t) => {
  const { expect, problems } = statusCases(t);
  let ledgersChecked = 0;
  for (const [mode, job] of await routeModes()) {
    const run = harnessRun(t, job);
    await expect(mode, run, 'PASS', 'with the harness output');
    await expect(mode, {}, 'UNKNOWN', 'with the receipt alone');
    for (const part of job.parts) {
      const name = `${part}-stages.json`;
      const ledger = run.packed[name];
      if (!ledger) continue;
      ledgersChecked += 1;
      await expect(mode, withPacked(run, name, undefined), 'UNKNOWN', `without ${name}`);
      await expect(mode, withPacked(run, name, { part, stages: [] }), 'UNKNOWN', `${name} with no stages`);
      await expect(mode, withPacked(run, name, harnessLedger(t, part, { order: list => list.toReversed() })), 'UNKNOWN',
        `${name} reversed`);
      // Each stage that is not a pull request's (the scenario's own list; the summary cannot know it).
      const withoutPullRequests = harnessStages(part, { full: true, historical: false, pullRequests: [] });
      for (const [index, stage] of ledger.stages.entries()) {
        if (!withoutPullRequests.includes(stage.name)) continue;
        await expect(mode, withPacked(run, name, harnessLedger(t, part, { omit: [index] })), 'UNKNOWN',
          `${name} without ${stage.name}`);
      }
      const sparse = harnessLedger(t, part, { full: false });
      if (JSON.stringify(sparse.stages) !== JSON.stringify(ledger.stages)) {
        await expect(mode, withPacked(run, name, sparse), 'UNKNOWN', `${name} of a --fixture sparse run`);
      }
    }
  }
  assert(ledgersChecked > 1, `UNKNOWN: only ${ledgersChecked} generated ledgers were checked`);
  assert.deepEqual(problems, []);
});

test('summary is UNKNOWN when the comparison the generated command makes has no population', async (t) => {
  const modes = [...await routeModes()];
  const runs = predicate => {
    const found = modes.filter(([, job]) => predicate(job));
    assert(found.length > 0, 'UNKNOWN: no generated command makes this comparison');
    return found;
  };
  const { expect, problems } = statusCases(t);
  for (const [mode, job] of runs(job => job.parts.includes('read-timing'))) {
    const run = harnessRun(t, job);
    await expect(mode, run, 'PASS', 'with the scored cases');
    for (const [change, what] of [[{ caseCount: 0 }, 'caseCount 0'], [{ caseCount: undefined }, 'no caseCount'],
      [{ actions: [] }, 'no scored action'], [{ nativePooled: [] }, 'no pooled action']]) {
      await expect(mode, withPacked(run, 'r6-timing.result.json', readTimingReport(change)), 'UNKNOWN', what);
    }
  }
  for (const [mode, job] of runs(job => job.parts.includes('graph'))) {
    const run = harnessRun(t, job);
    await expect(mode, run, 'PASS', 'with the row parity line');
    await expect(mode, { ...run, runLog: 'harness log\n' }, 'UNKNOWN', 'without the row parity line');
    await expect(mode, { ...run, runLog: `${rowParity({ files: 0, nodes: 0, edges: 0 })}\n` }, 'UNKNOWN', 'with zero rows');
    await expect(mode, { ...run, runLog: `${rowParity({ edges: 0 })}\n` }, 'UNKNOWN', 'with zero edges');
  }
  for (const [mode, job] of runs(job => job.performance && !job.measureFirst)) {
    const run = harnessRun(t, job);
    await expect(mode, run, 'PASS', 'with a c-r9 verdict');
    await expect(mode, { ...run, runLog: `${performanceLines({ verdict: false }).join('\n')}\n` }, 'UNKNOWN',
      'with trial and control lines but no verdict');
  }
  for (const [mode, job] of runs(job => job.parts.includes('cases'))) {
    const run = harnessRun(t, job);
    await expect(mode, run, 'PASS', 'with a passed case');
    // The list and its state as written, with no case (and so no case record), then with neither file.
    const noCase = withPacked(run, 'cases.json', { ...run.packed['cases.json'], cases: [] });
    await expect(mode, withPacked(noCase, 'case-1.json', undefined), 'UNKNOWN', 'with no case');
    await expect(mode, withPacked(withPacked(run, 'cases.json', undefined), 'case-1.json', undefined), 'UNKNOWN',
      'without cases.json');
  }
  for (const [mode, job] of runs(job => job.measureFirst)) {
    const run = harnessRun(t, job);
    await expect(mode, run, 'PASS', 'with measured records');
    await expect(mode, withPacked(run, 'measure-first-summary.json', []), 'UNKNOWN', 'with no record');
    await expect(mode, withPacked(run, 'measure-first-summary.json', [ageWitness]), 'UNKNOWN', 'with no measured record');
    await expect(mode, withPacked(run, 'measure-first-summary.json', undefined), 'UNKNOWN', 'without the summary file');
  }
  assert.deepEqual(problems, []);
});

test('summary of a mode the generator refuses is UNKNOWN, with or without harness output', async (t) => {
  const mode = 'not-a-route-mode';
  assert.equal(await generatedJob(mode), null, 'the generator accepts the mode');
  assert.equal((await summaryOf(t, mode)).status, 'UNKNOWN');
  const [, sealJob] = [...await routeModes()].find(([, job]) => job.parts.includes('seal'));
  assert.equal((await summaryOf(t, mode, harnessRun(t, sealJob))).status, 'UNKNOWN');
});

// canary-check of one summary as a receipt source, with the given canary.
function checkSummary(t, value, body) {
  const files = writeCase(scratch(t), [{ id: 'summary', kind: 'receipt', body }]);
  const result = cli(['canary-check', '--canary', value, '--sentinels', files.sentinelFile, '--sources', files.manifest,
    '--out', files.out]);
  return { ...result, ...readVerdict(files.out) };
}

test('an artifact basename that is not a result file of the mode never reaches the written summary', async (t) => {
  const generated = cli(['new-canary']);
  assert.equal(generated.status, 0, generated.stderr);
  const planted = generated.stdout.trim();
  assert.match(planted, /^cgcanary-[0-9a-f]{32}$/);
  const [mode, job] = [...await routeModes()].find(([, candidate]) => candidate.parts.length === 1 && candidate.parts[0] === 'seal');
  const run = harnessRun(t, job);
  const write = packed => summarize(mode, resultsDir(t, { top: { 'receipt.json': receipt(mode) }, packed, runLog: run.runLog }));
  const clean = write(run.packed);
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(clean.summary.status, 'PASS');
  const cleanCheck = checkSummary(t, planted, clean.text);
  assert.equal(cleanCheck.status, 0, cleanCheck.stdout);
  assert.equal(cleanCheck.verdict.verdict, 'PASS');

  const basename = `${planted}-stages.json`;
  const leaky = write({ ...run.packed, [basename]: { part: planted, stages: [] } });
  t.diagnostic(`written summary: ${leaky.text.trim()}`);
  assert.equal(leaky.status, 0, leaky.stderr);
  assert(!leaky.text.includes(planted), 'the written summary carries the planted basename');
  assert(leaky.summary.reasons.includes('result-file-unexpected'), leaky.summary.reasons);
  assert.equal(leaky.summary.status, 'UNKNOWN');
  assert.deepEqual(leaky.summary.parts, clean.summary.parts);
  const leakyCheck = checkSummary(t, planted, leaky.text);
  assert.equal(leakyCheck.status, 0, leakyCheck.stdout);
  assert.equal(leakyCheck.verdict.verdict, 'PASS');
  // Control: the check finds the basename when a summary does carry it.
  const carried = JSON.parse(leaky.text);
  carried.dropped.push({ file: basename, key: 'part' });
  const caught = checkSummary(t, planted, JSON.stringify(carried));
  assert.equal(caught.status, 1, caught.stdout);
});

test('a result file another mode writes is not read, and only result files of the mode are named', async (t) => {
  const modes = [...await routeModes()];
  const [mode, job] = modes.find(([, candidate]) => candidate.parts.length === 1 && candidate.parts[0] === 'seal');
  const [, other] = modes.find(([, candidate]) => candidate.parts.some(part => !job.parts.includes(part) && harnessStages(part, {})));
  const foreignPart = other.parts.find(part => !job.parts.includes(part) && harnessStages(part, {}));
  const run = harnessRun(t, job);
  const [, casesJob] = modes.find(([, candidate]) => candidate.parts.includes('cases'));
  const foreign = { [`${foreignPart}-stages.json`]: harnessLedger(t, foreignPart), 'r6-timing.result.json': readTimingReport(),
    'measure-first-summary.json': measureFirstRecords(), ...harnessRun(t, casesJob).packed };
  for (const [name, value] of Object.entries(foreign)) {
    const { summary, text } = summarize(mode, resultsDir(t, { top: { 'receipt.json': receipt(mode) },
      packed: { ...run.packed, [name]: value }, runLog: run.runLog }));
    assert.equal(summary.status, 'UNKNOWN', name);
    assert(summary.reasons.includes('result-file-unexpected'), `${name}: ${summary.reasons}`);
    assert.deepEqual(summary.parts.map(({ part }) => part), job.parts, name);
    assert(!text.includes(name), `${name} is named in the summary`);
    // A dropped key names a file the mode's harness run writes, or run.log.
    for (const { file } of summary.dropped) assert([...Object.keys(run.packed), 'run.log'].includes(file), file);
  }
});

// ---------------------------------------------------------------- mode cases
const harnessEntry = join(__dirname, '..', 'test-shared-graph.mjs');
const casesMode = async () => [...await routeModes()].find(([, job]) => job.parts.includes('cases'));

// cases.mjs run through the harness's own entry point (test-shared-graph.mjs --part cases, with its own run,
// isolatedEnv and configure) on a clone whose case list names a base that is not an ancestor of its merge. The
// harness writes the case label and commits only into case-1/identity.json (cases.mjs:43-45, :445), names the case
// by its index in cases.json and case-1.json, and stops the case before either CLI runs, so the dist (the three
// modules runCases loads, :377-379) and the two CLIs are stand-ins.
function casesRunWithLabel(t, label) {
  const root = realpathSync(scratch(t));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '--initial-branch=main');
  const commit = (file, body) => {
    writeFileSync(join(repo, file), body);
    git(repo, 'add', '-A');
    git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', file);
    return git(repo, 'rev-parse', 'HEAD');
  };
  commit('root.ts', 'export const root = 1;\n');
  git(repo, 'checkout', '-q', '-b', 'side');
  const base = commit('side.ts', 'export const side = 2;\n');
  git(repo, 'checkout', '-q', 'main');
  const merge = commit('main.ts', 'export const main = 3;\n');
  git(repo, 'remote', 'add', 'origin', 'https://example.invalid/codegraph/cases-canary.git');
  const dist = join(root, 'dist');
  for (const [file, body] of Object.entries({
    'package.json': '{"type":"commonjs"}\n',
    'db/index.js': 'exports.DatabaseConnection = { openShared() { throw new Error("stand-in"); } };\n',
    'shared/config.js': 'exports.normalizeOrigin = url => url.replace(/^https:\\/\\//, "").replace(/\\.git$/, "");\n',
    'shared/snapshot.js': 'exports.compareSnapshot = () => { throw new Error("stand-in"); };\n',
  })) {
    mkdirSync(dirname(join(dist, file)), { recursive: true });
    writeFileSync(join(dist, file), body);
  }
  const standIn = name => {
    const file = join(root, name, 'bin', 'codegraph');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
    return file;
  };
  const list = join(root, 'input', 'cases.json');
  mkdirSync(dirname(list));
  writeFileSync(list, JSON.stringify({ version: 1, repo: 'example.invalid/codegraph/cases-canary', cases: [{ label, base, merge }] }));
  const result = spawnSync(process.execPath, [harnessEntry, '--part', 'cases', '--cli', standIn('candidate'), '--dist', dist,
    '--repo', repo, '--cases', list, '--scratch', root, '--stock-cli', standIn('stock')],
  { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, TMPDIR: root } });
  const output = `${result.stdout}${result.stderr}`;
  const retained = /Private scratch retained at (\S+)/.exec(output)?.[1];
  assert(retained, output);
  const read = name => readFileSync(join(retained, name), 'utf8');
  return { status: result.status, output, root, base, merge, casesText: read('cases.json'), recordText: read('case-1.json'),
    identityText: read(join('case-1', 'identity.json')) };
}

test('a cases run whose case label is a canary: the written summary never carries it', async (t) => {
  const generated = cli(['new-canary']);
  assert.equal(generated.status, 0, generated.stderr);
  const planted = generated.stdout.trim();
  const [mode] = await casesMode();
  const run = casesRunWithLabel(t, planted);
  assert.equal(run.status, 2, run.output);
  const list = JSON.parse(run.casesText);
  const record = JSON.parse(run.recordText);
  // Control: the harness wrote the label and the commits, into case-1/identity.json only.
  const identity = JSON.parse(run.identityText);
  assert.deepEqual([identity.label, identity.base, identity.merge], [planted, run.base, run.merge]);
  for (const value of [planted, run.base, run.merge]) {
    assert(!run.casesText.includes(value) && !run.recordText.includes(value), 'cases.json or case-1.json carries a planted value');
  }
  // The two result files with the label, a reason that names it, and the commits put back where the harness wrote
  // them before it kept them in identity.json (harness c165922b cases.mjs:211-212, :233): the summary must drop them.
  const labelled = {
    'cases.json': JSON.stringify({ ...list, cases: [{ ...list.cases[0], label: planted,
      reasons: [...list.cases[0].reasons, `case ${planted}: base ${run.base} is not an ancestor of merge ${run.merge}`] }] }),
    'case-1.json': JSON.stringify({ ...record, label: planted, base: run.base, merge: run.merge }),
  };
  for (const text of Object.values(labelled)) assert(text.includes(planted), 'a labelled result file lacks the label');

  const written = summarize(mode, resultsDir(t, { top: { 'receipt.json': receipt(mode, run.status) }, packed: labelled }));
  assert.equal(written.status, 0, written.stderr);
  const { summary, text } = written;
  t.diagnostic(`written summary: ${text.trim()}`);
  for (const value of [planted, run.base, run.merge, run.root, 'cases-canary']) {
    assert(!text.includes(value), 'the written summary carries a label, commit, path or repository');
  }
  // What it carries: the harness's words at the harness's keys, and the case count.
  assert.deepEqual(summary.reasons, []);
  assert.equal(summary.status, list.state);
  assert.equal(summary.cases['cases.state'], list.state);
  assert.equal(summary.cases['cases.cases[0].state'], list.cases[0].state);
  for (const name of caseBoundaries) assert.equal(summary.cases[`case-1.boundaries.${name}.state`], record.boundaries[name].state, name);
  assert.equal(summary.timings['cases.caseCount'], list.cases.length);
  for (const key of ['label', 'reasons']) assert(droppedKeys(summary, 'cases.json').includes(key), key);
  for (const key of ['label', 'base', 'merge', 'error', 'identity']) assert(droppedKeys(summary, 'case-1.json').includes(key), key);

  // canary-check passes the written summary. Controls: it fails the summary with the label put in, the labelled
  // cases.json, and the harness's own case-1/identity.json.
  const clean = checkSummary(t, planted, text);
  assert.equal(clean.status, 0, clean.stdout);
  assert.equal(clean.verdict.verdict, 'PASS');
  const carried = JSON.parse(text);
  carried.cases['cases.cases[0].label'] = planted;
  assert.equal(checkSummary(t, planted, JSON.stringify(carried)).status, 1);
  assert.equal(checkSummary(t, planted, labelled['cases.json']).status, 1);
  assert.equal(checkSummary(t, planted, run.identityText).status, 1);
});

test('a cases summary keeps declared words and boundaries only, and each case the list names needs its record', async (t) => {
  const [mode, job] = await casesMode();
  const run = harnessRun(t, job);
  const clean = await summaryOf(t, mode, run);
  assert.equal(clean.status, 'PASS', clean.reasons);
  const record = run.packed['case-1.json'];
  // A word and a boundary name that cases.mjs does not declare, chosen here and checked against its text.
  const source = readFileSync(join(__dirname, 'cases.mjs'), 'utf8');
  const undeclaredWord = `UNDECLARED_${randomBytes(6).toString('hex').toUpperCase()}`;
  const undeclaredBoundary = `boundary-${randomBytes(6).toString('hex')}`;
  assert(!source.includes(undeclaredWord) && !source.includes(undeclaredBoundary));
  const [first, ...rest] = caseBoundaries;
  const withRecord = change => withPacked(run, 'case-1.json', { ...record, ...change });
  const variants = [
    ['a boundary state that cases.mjs does not declare', 'case-word-undeclared', undeclaredWord,
      withRecord({ boundaries: { ...record.boundaries, [first]: { state: undeclaredWord } } })],
    ['a path as the work state', 'case-word-undeclared', privatePath, withRecord({ work: { ...record.work, state: privatePath } })],
    ['a boundary that cases.mjs does not declare', 'case-boundary-undeclared', undeclaredBoundary,
      withRecord({ boundaries: { ...record.boundaries, [undeclaredBoundary]: record.boundaries[first] } })],
    [`no ${first} boundary`, 'case-boundary-missing', null,
      withRecord({ boundaries: Object.fromEntries(rest.map(name => [name, record.boundaries[name]])) })],
    ['no record of the listed case', 'case-record-missing', null, withPacked(run, 'case-1.json', undefined)],
    ['a record of a case the list does not name', 'result-file-unexpected', null, withPacked(run, 'case-2.json', record)],
  ];
  const problems = [];
  for (const [what, reason, planted, changed] of variants) {
    const { summary, text } = summarize(mode, resultsDir(t, { top: { 'receipt.json': receipt(mode) }, packed: changed.packed,
      runLog: changed.runLog }));
    if (summary.status !== 'UNKNOWN' || !summary.reasons.includes(reason)) problems.push(`${what}: ${summary.status} [${summary.reasons}]`);
    if (planted && text.includes(planted)) problems.push(`${what}: the written summary carries it`);
  }
  assert.deepEqual(problems, []);
});

test('a cases summary keeps the states, Seconds timings, ratio values and case count of the harness output, and nothing else',
  async (t) => {
    const [mode, job] = await casesMode();
    const run = harnessRun(t, job);
    const summary = await summaryOf(t, mode, run);
    assert.equal(summary.status, 'PASS', summary.reasons);
    // Expected from the harness output itself: each string at a key `state`, each number at a key ending in
    // Seconds or at a ratio's `value`, and the number of listed cases. The ruling 191a record's timed syncs are not
    // read: the summary keeps that clause's own state (CASE_PART) and drops its `syncs` by name.
    const states = {};
    const numbers = { 'cases.caseCount': run.packed['cases.json'].cases.length };
    const walk = (value, path) => {
      if (Array.isArray(value)) value.forEach((item, index) => walk(item, `${path}[${index}]`));
      else if (value !== null && typeof value === 'object') {
        for (const [key, child] of Object.entries(value)) {
          const at = `${path}.${key}`;
          if (at === 'case-1.syncRecord.syncs') continue;
          if (key === 'state' && typeof child === 'string') states[at] = child;
          else if (typeof child === 'number' && (key.endsWith('Seconds') || (key === 'value' && /\.ratio(?:\.|$)/.test(path)))) {
            numbers[at] = child;
          } else walk(child, at);
        }
      }
    };
    walk(run.packed['cases.json'], 'cases');
    walk(run.packed['case-1.json'], 'case-1');
    assert(Object.keys(numbers).some(key => key.endsWith('Seconds')) && Object.keys(numbers).some(key => key.endsWith('.value')),
      'UNKNOWN: the harness output has no timing or ratio value');
    assert.deepEqual(summary.cases, states);
    assert.deepEqual(summary.timings, numbers);
    assert.deepEqual(summary.labels, {});
    // A key ending in Seconds that is not a word of the harness source is dropped, unnamed.
    const stranger = `planted${randomBytes(4).toString('hex')}Seconds`;
    const record = run.packed['case-1.json'];
    const withStranger = await summaryOf(t, mode, withPacked(run, 'case-1.json',
      { ...record, [stranger]: 7.5, timing: { ...record.timing, [stranger]: 8.5 } }));
    assert.deepEqual(withStranger.timings, numbers);
    assert(!JSON.stringify(withStranger).includes(stranger), 'the summary names a key that is not a harness word');
  });

test('a cases summary takes its status from each state the harness wrote', async (t) => {
  const [mode, job] = await casesMode();
  const run = harnessRun(t, job);
  const list = run.packed['cases.json'];
  const record = run.packed['case-1.json'];
  // A failed case as the harness's own judges write it: each shared time twice its paired stock.
  const slow = judgeTiming(Array.from({ length: trialsPerEdit }, (_, index) => ({ trial: index + 1, checked: true,
    arms: { shared: { seconds: 6, exit: 0 }, stock: { seconds: 3, exit: 0 } } })), '/work/stock-1.6.7/bin/codegraph');
  const failed = combineCase([slow.ratio.state]);
  assert.equal(failed, 'FAIL');
  // The receipt's exit is 0 in each: the states alone must decide.
  const { expect, problems } = statusCases(t);
  await expect(mode, run, 'PASS', 'as written');
  await expect(mode, withPacked(run, 'cases.json', { ...list, state: failed }), 'FAIL', 'with a failed overall state');
  await expect(mode, withPacked(run, 'cases.json', { ...list, cases: [{ ...list.cases[0], state: failed }] }), 'FAIL',
    'with a failed case line');
  await expect(mode, withPacked(run, 'case-1.json', { ...record, state: failed }), 'FAIL', 'with a failed case record');
  // A declared word that is not a status (the estimate's) counts as UNKNOWN.
  await expect(mode, withPacked(run, 'cases.json', { ...list, state: slow.estimate.state }), 'UNKNOWN',
    'with an estimate word as the overall state');
  assert.deepEqual(problems, []);
});

// The parts a case's state folds, as the contract names them, written here and not read from cases.mjs: the
// boundaries the case compares (spec c-r2's raw, post-extract, resolve-and-link, final and reopened graphs, and the
// CLI), and the clauses beside them (the keyed work, the 1.5x ratio, the ruling 191a record). A declaration that
// drops one of them must not take the part out of these tests.
const contractBoundaries = ['raw', 'post-extract', 'resolve-and-link', 'final', 'reopened', 'cli'];
const contractClauses = ['work', 'ratio', 'syncRecord'];
const caseParts = () => [...contractBoundaries.map(name => ['boundary', name]), ...contractClauses.map(name => ['clause', name])];
const partOf = (record, [where, name]) => (where === 'boundary' ? record.boundaries?.[name] : record[name]);
function withPart(record, [where, name], value) {
  const changed = { ...record, boundaries: { ...record.boundaries } };
  const holder = where === 'boundary' ? changed.boundaries : changed;
  if (value === undefined) delete holder[name];
  else holder[name] = value;
  return changed;
}

// The fixture's timed pairs (casesOutput: pair i, 0 to 4, at 2 + i/8 s shared and 3 + i/4 s stock), as literals. A
// test that changes them states what the harness's judge (cases.mjs judgeTiming) must give, worked out here and not
// by that judge, so that the judge cannot share an error with the expectation.
function fixturePairs(record) {
  assert.deepEqual(record.timing.samples.map(({ arms }) => [arms.shared.seconds, arms.stock.seconds]),
    [[2, 3], [2.125, 3.25], [2.25, 3.5], [2.375, 3.75], [2.5, 4]], 'UNKNOWN: the fixture pairs are not those these tests work from');
  return record.timing.samples;
}
// Each shared time twice its stock: 6, 6.5, 7, 7.5 and 8 s beside 3 to 4 s. The medians are 7 s and 3.5 s, and every
// pair and the ratio of the medians is 2: the clause FAILs, and the 20 s estimate is MET.
function twiceStock(record) {
  const samples = fixturePairs(record).map((pair, i) => ({ ...pair,
    arms: { ...pair.arms, shared: { ...pair.arms.shared, seconds: [6, 6.5, 7, 7.5, 8][i] } } }));
  return {
    timing: { state: 'MEASURED', samples, sharedMedianSeconds: 7, stockMedianSeconds: 3.5 },
    estimate: { state: 'MET', sharedMedianSeconds: 7, limitSeconds: 20 },
    ratio: { state: 'FAIL', value: 2, pairs: [1, 2, 3, 4, 5].map(trial => ({ trial, value: 2 })), limit: 1.5,
      reason: 'each shared time is 2 times its paired stock' },
  };
}
// The pairs without their stock arm, as runCase times them with no stock CLI: the shared median of 2.25 s meets the
// 20 s estimate, and the clause has no ratio.
function sharedAlone(record) {
  const samples = fixturePairs(record).map(pair => ({ ...pair, order: ['shared'], arms: { shared: pair.arms.shared } }));
  return {
    timing: { state: 'MEASURED', samples, sharedMedianSeconds: 2.25 },
    estimate: { state: 'MET', sharedMedianSeconds: 2.25, limitSeconds: 20 },
    ratio: { state: 'UNKNOWN', limit: 1.5, reason: 'no stock CLI was given (--stock-cli)' },
  };
}

// Ruling 112 (review 6 H1): a boundary's PASS counts only with the comparison evidence cases.mjs runCase writes beside
// it, as the fixture's case has it (casesOutput): a graph boundary's row counts and the comparator control that rejected a
// changed node of the schema it compares (temp for the reopened overlay, else main), the CLI boundary's count of commands
// and no mismatch. Each variant keeps the PASS and every other part and takes one piece of that evidence away: the
// summary is UNKNOWN with the reason case-boundary-unproved, and the record's stated PASS disagrees. The clean fixture
// is the control that passes.
test('a boundary PASS without the comparison evidence cases.mjs writes beside it is UNKNOWN (ruling 112, review 6 H1)', async (t) => {
  const [mode, job] = await casesMode();
  const run = harnessRun(t, job);
  const record = run.packed['case-1.json'];
  const clean = await summaryOf(t, mode, run);
  assert.deepEqual([clean.status, clean.reasons], ['PASS', []]);
  const variants = [['cli', 'a bare PASS', { state: 'PASS' }], ['cli', 'no command count', { state: 'PASS', mismatches: 0 }],
    ['cli', 'no command compared', { state: 'PASS', commands: 0, mismatches: 0 }],
    ['cli', 'a mismatch', { state: 'PASS', commands: 13, mismatches: 1 }], ['cli', 'no mismatch count', { state: 'PASS', commands: 13 }]];
  for (const name of ['raw', 'post-extract', 'resolve-and-link', 'final', 'reopened']) {
    const { rows, control } = record.boundaries[name];
    variants.push([name, 'a bare PASS', { state: 'PASS' }], [name, 'no rows', { state: 'PASS', control }],
      [name, 'rows without a whole node count', { state: 'PASS', rows: { ...rows, nodes: '12' }, control }],
      [name, 'no comparator control', { state: 'PASS', rows }],
      [name, 'a control that did not reject', { state: 'PASS', rows, control: { ...control, rejected: false } }],
      [name, 'a control of an unpublished graph', { state: 'PASS', rows, control: { ...control, published: false } }],
      [name, 'a control on the other schema', { state: 'PASS', rows, control: { ...control, schema: name === 'reopened' ? 'main' : 'temp' } }]);
  }
  assert.equal(variants.length, 40);
  const problems = [];
  for (const [name, what, part] of variants) {
    const summary = await summaryOf(t, mode, withPacked(run, 'case-1.json', withPart(record, ['boundary', name], part)));
    const got = JSON.stringify([summary.status, summary.reasons]);
    if (got !== JSON.stringify(['UNKNOWN', ['case-boundary-unproved', 'case-state-disagrees']])) problems.push(`${name} ${what}: ${got}`);
  }
  assert.deepEqual(problems, []);
});

// Ruling 112 (review 7 H1): the evidence beside a boundary's PASS is the whole comparison cases.mjs runCase makes,
// not a piece of it. The CLI boundary compares the CLI_COMMANDS commands cases.mjs declares, 13, on both arms. A
// graph boundary has what rows.mjs compareRows returns to runCase: a count of each logical table, none of them zero
// (compareRowStreams refuses an empty one), and a count of each search index with its population by shard: the fresh
// index's, which is its count, and each published shard's (main; main and base for the reopened overlay), which
// together hold at least the count, and none of which holds no row unless it is a reopened shard searchEmptyByShard
// lists. Each variant keeps the PASS and takes part of that away, or states a population the producer cannot write:
// UNKNOWN with the reason case-boundary-unproved, and the record's stated PASS disagrees.
test('a boundary PASS over part of the comparison cases.mjs makes is UNKNOWN (ruling 112, review 7 H1)', async (t) => {
  const [mode, job] = await casesMode();
  const run = harnessRun(t, job);
  const record = run.packed['case-1.json'];
  const clean = await summaryOf(t, mode, run);
  assert.deepEqual([clean.status, clean.reasons], ['PASS', []]);
  const without = (value, key) => { const { [key]: _, ...rest } = value; return rest; };
  const cli = record.boundaries.cli;
  const variants = [['cli', 'one command of 13', { ...cli, commands: 1 }], ['cli', '12 commands of 13', { ...cli, commands: 12 }],
    ['cli', '14 commands of 13', { ...cli, commands: 14 }]];
  for (const name of ['raw', 'post-extract', 'resolve-and-link', 'final', 'reopened']) {
    const part = record.boundaries[name];
    const { rows } = part;
    const withRows = changed => ({ ...part, rows: { ...rows, ...changed } });
    const withPopulation = (table, population, changed = {}) => withRows({ ...changed,
      searchRowsByShard: { ...rows.searchRowsByShard, [table]: population } });
    variants.push([name, 'the node count alone', { ...part, rows: { nodes: rows.nodes } }]);
    for (const table of ['files', 'nodes', 'edges', 'unresolved_refs']) {
      variants.push([name, `no ${table} row`, withRows({ [table]: 0 })], [name, `no ${table} count`, { ...part, rows: without(rows, table) }]);
    }
    variants.push([name, 'no search populations', { ...part, rows: without(rows, 'searchRowsByShard') }]);
    for (const table of ['nodes_fts', 'object_members_fts', 'object_members', 'name_segment_vocab']) {
      variants.push([name, `no ${table} count`, { ...part, rows: without(rows, table) }],
        [name, `no ${table} population`, withRows({ searchRowsByShard: without(rows.searchRowsByShard, table) })]);
    }
    if (name === 'reopened') {
      variants.push([name, 'a fresh nodes_fts population other than its count', withPopulation('nodes_fts', { fresh: 41, main: 6, base: 34 })],
        [name, 'no base shard population', withPopulation('nodes_fts', { fresh: 40, main: 6 })],
        [name, 'shard populations below the count', withPopulation('nodes_fts', { fresh: 40, main: 6, base: 33 })],
        [name, 'a fractional shard population', withPopulation('nodes_fts', { fresh: 40, main: 5.5, base: 34.5 })],
        [name, 'an empty main shard searchEmptyByShard does not list', withPopulation('nodes_fts', { fresh: 40, main: 0, base: 40 })],
        [name, 'an index with no row on any side', withPopulation('object_members', { fresh: 0, main: 0, base: 0 },
          { object_members: 0, searchEmptyByShard: { ...rows.searchEmptyByShard, object_members: ['main', 'base'] } })]);
    } else {
      variants.push([name, 'a fresh nodes_fts population other than its count', withPopulation('nodes_fts', { fresh: 41, main: 40 })],
        [name, 'a main shard population below the count', withPopulation('nodes_fts', { fresh: 40, main: 39 })],
        [name, 'an empty main shard searchEmptyByShard lists', withPopulation('nodes_fts', { fresh: 40, main: 0 },
          { searchEmptyByShard: { nodes_fts: ['main'] } })]);
    }
  }
  assert.equal(variants.length, 111);
  const problems = [];
  for (const [name, what, part] of variants) {
    const summary = await summaryOf(t, mode, withPacked(run, 'case-1.json', withPart(record, ['boundary', name], part)));
    const got = JSON.stringify([summary.status, summary.reasons]);
    if (got !== JSON.stringify(['UNKNOWN', ['case-boundary-unproved', 'case-state-disagrees']])) problems.push(`${name} ${what}: ${got}`);
  }
  assert.deepEqual(problems, []);
});

// Ruling 112 (review 7, independent finding 3): the work and ruling 191a record clauses' PASS stands only on the
// evidence cases.mjs writes beside it. The work's is judgeWork's verdict on the traced companion sync's receipts, and
// the summary judges again by judgeWork the replay work and synthesis receipts the record keeps: PASS, with the
// attempts, keyed work, fallbacks, whole-population passes and unmeasured and unclassified findings the record states.
// The record clause's is judgeSyncRecords' over b1's ledger verdict (timed-run-gate.mjs syncRecordLedger): no failure
// and no unknown over one or more timed shared syncs, each judged PASS, and one or more ruling 191a item 3 controls,
// each rejected. Each variant keeps the PASS and takes a piece of that away, or states one the judge does not give:
// UNKNOWN with the clause's reason, and the record's stated PASS disagrees.
test('a work or ruling 191a record PASS without the evidence cases.mjs writes beside it is UNKNOWN (ruling 112)', async (t) => {
  const [mode, job] = await casesMode();
  const run = harnessRun(t, job);
  const record = run.packed['case-1.json'];
  const clean = await summaryOf(t, mode, run);
  assert.deepEqual([clean.status, clean.reasons], ['PASS', []]);
  const without = (value, key) => { const { [key]: _, ...rest } = value; return rest; };
  const { work, syncRecord } = record;
  const variants = [['work', 'a bare PASS', { state: 'PASS' }],
    ...['attempts', 'keyedWork', 'fallback', 'wholePopulation', 'unmeasured', 'unclassified', 'replayWork', 'synthesis']
      .map(key => ['work', `no ${key}`, without(work, key)]),
    ['work', 'no keyed work', { ...work, keyedWork: 0,
      replayWork: [{ ...work.replayWork[0], dependencyExecution: { route: 'keyed', producerVisits: 0 } }] }],
    ['work', 'a keyed work count the replay work does not give', { ...work, keyedWork: 4 }],
    ['work', 'a fallback beside the PASS', { ...work, fallback: ['attempt 1: dependencyExecution fallback (no reason)'] }],
    ['syncRecord', 'a bare PASS', { state: 'PASS' }],
    ...['failures', 'unknowns', 'syncs', 'controls'].map(key => ['syncRecord', `no ${key}`, without(syncRecord, key)]),
    ['syncRecord', 'a failure beside the PASS', { ...syncRecord, failures: ['trial-1: wholeGraphSynthesisCalls'] }],
    ['syncRecord', 'an unknown beside the PASS', { ...syncRecord, unknowns: ['trial-1: missing'] }],
    ['syncRecord', 'no timed shared sync', { ...syncRecord, syncs: [] }],
    ['syncRecord', 'a sync not judged PASS', { ...syncRecord,
      syncs: [{ ...syncRecord.syncs[0], unknowns: ['missing'], state: 'UNKNOWN' }, ...syncRecord.syncs.slice(1)] }],
    ['syncRecord', 'no control', { ...syncRecord, controls: [] }],
    ['syncRecord', 'a control not rejected', { ...syncRecord,
      controls: [{ ...syncRecord.controls[0], rejected: false }, ...syncRecord.controls.slice(1)] }]];
  assert.equal(variants.length, 23);
  const expected = { work: ['UNKNOWN', ['case-state-disagrees', 'case-work-unproved']],
    syncRecord: ['UNKNOWN', ['case-state-disagrees', 'case-sync-record-unproved']] };
  const problems = [];
  for (const [name, what, part] of variants) {
    const summary = await summaryOf(t, mode, withPacked(run, 'case-1.json', withPart(record, ['clause', name], part)));
    const got = JSON.stringify([summary.status, summary.reasons]);
    if (got !== JSON.stringify(expected[name])) problems.push(`${name} ${what}: ${got}`);
  }
  assert.deepEqual(problems, []);
});

// The summary reads the CLI boundary's command count from cases.mjs's declaration (`export const CLI_COMMANDS = 13;`),
// as text, as it reads BOUNDARIES. Without the declaration nothing proves a CLI PASS, whatever count the record states;
// with another count declared, the record's 13 commands are not the comparison cases.mjs declares.
test('a cases summary reads the CLI command count from cases.mjs: undeclared or another count is UNKNOWN', async (t) => {
  const [mode, job] = await casesMode();
  const run = harnessRun(t, job);
  const record = run.packed['case-1.json'];
  // A copy of the harness scripts, so that its cases.mjs can change.
  const copy = join(scratch(t), 'scripts');
  cpSync(__dirname, join(copy, 'shared-graph'), { recursive: true });
  cpSync(harnessEntry, join(copy, 'test-shared-graph.mjs'));
  const summaryOfCopy = (name, packed) => {
    const dir = resultsDir(t, { top: { 'receipt.json': receipt(mode) }, packed, runLog: run.runLog });
    const out = join(dir, '..', name);
    const result = spawnSync(process.execPath, [join(copy, 'shared-graph', 'route-canary.cjs'), 'summary', '--mode', mode,
      '--results', dir, '--out', out], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(readFileSync(out, 'utf8'));
    return [summary.status, summary.reasons];
  };
  // Control: the unchanged copy passes the harness output.
  assert.deepEqual(summaryOfCopy('copy.json', run.packed), ['PASS', []]);
  const casesFile = join(copy, 'shared-graph', 'cases.mjs');
  const source = readFileSync(casesFile, 'utf8');
  const declaration = 'export const CLI_COMMANDS = 13;';
  assert.equal(source.split('\n').filter(line => line === declaration).length, 1, 'UNKNOWN: cases.mjs does not declare 13 CLI commands');
  writeFileSync(casesFile, source.replace(declaration, 'export const CLI_COMMAND_COUNT = 13;'));
  const undeclared = ['UNKNOWN', ['case-boundary-unproved', 'case-state-disagrees', 'case-vocabulary-unreadable']];
  assert.deepEqual(summaryOfCopy('undeclared.json', run.packed), undeclared);
  const noCount = withPart(record, ['boundary', 'cli'], { ...record.boundaries.cli, commands: null });
  assert.deepEqual(summaryOfCopy('undeclared-null.json', { ...run.packed, 'case-1.json': noCount }), undeclared);
  writeFileSync(casesFile, source.replace(declaration, 'export const CLI_COMMANDS = 12;'));
  assert.deepEqual(summaryOfCopy('twelve.json', run.packed), ['UNKNOWN', ['case-boundary-unproved', 'case-state-disagrees']]);
});

// The work clause is judged again by cases.mjs's judgeWork: without it, nothing proves a work PASS.
test('a cases work PASS is UNKNOWN when cases.mjs exports no work judge', async (t) => {
  const [mode, job] = await casesMode();
  const run = harnessRun(t, job);
  const dir = resultsDir(t, { top: { 'receipt.json': receipt(mode) }, packed: run.packed, runLog: run.runLog });
  // A copy of the harness scripts, so that its cases.mjs can change.
  const copy = join(scratch(t), 'scripts');
  cpSync(__dirname, join(copy, 'shared-graph'), { recursive: true });
  cpSync(harnessEntry, join(copy, 'test-shared-graph.mjs'));
  const summaryFrom = (name) => {
    const out = join(dir, '..', name);
    const result = spawnSync(process.execPath, [join(copy, 'shared-graph', 'route-canary.cjs'), 'summary', '--mode', mode,
      '--results', dir, '--out', out], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(readFileSync(out, 'utf8'));
    return [summary.status, summary.reasons];
  };
  // Control: the unchanged copy passes the harness output.
  assert.deepEqual(summaryFrom('copy.json'), ['PASS', []]);
  const casesFile = join(copy, 'shared-graph', 'cases.mjs');
  const source = readFileSync(casesFile, 'utf8');
  const unexported = source.replace(/^export function judgeWork\(/m, 'function judgeWork(');
  assert.notEqual(unexported, source, 'UNKNOWN: cases.mjs exports no judgeWork to withdraw');
  writeFileSync(casesFile, unexported);
  // The judges are one set: without judgeWork the timing judges are not read either.
  assert.deepEqual(summaryFrom('unexported.json'), ['UNKNOWN', ['case-state-disagrees', 'case-timing-unproved', 'case-work-unproved']]);
});

test('cases.mjs declares each boundary and clause the contract folds into a case', () => {
  const missing = [...contractBoundaries.filter(name => !caseBoundaries.includes(name)).map(name => `boundary ${name}`),
    ...contractClauses.filter(name => !caseClauses.includes(name)).map(name => `clause ${name}`)];
  assert.deepEqual(missing, []);
});

test('a cases summary folds every boundary and clause the harness folds: a missing or unpassed one is never PASS',
  async (t) => {
    assert(caseClauses?.length > 0, 'the harness declares no case clauses');
    const [mode, job] = await casesMode();
    const run = harnessRun(t, job);
    const record = run.packed['case-1.json'];
    const clean = await summaryOf(t, mode, run);
    assert.equal(clean.status, 'PASS', clean.reasons);
    assert.deepEqual(clean.reasons, []);
    const parts = caseParts();
    // The harness's verdict on the case with one part's state replaced and every other part PASS (cases.mjs runCase, a
    // part NOT_RUN counting as UNKNOWN), written here: FAIL for a FAIL, else UNKNOWN.
    const replacedState = { UNKNOWN: 'UNKNOWN', FAIL: 'FAIL', NOT_RUN: 'UNKNOWN' };
    const missingReason = ([where]) => (where === 'boundary' ? 'case-boundary-missing' : 'case-clause-missing');
    // In each variant the record's own state, its case line and the overall state still say PASS: the stated
    // states disagree with the parts.
    const variants = [];
    for (const part of parts) {
      const name = `${part[0]} ${part[1]}`;
      const { state, ...stateless } = partOf(record, part);
      assert.equal(state, 'PASS', name);
      for (const replaced of ['UNKNOWN', 'FAIL', 'NOT_RUN']) {
        variants.push([`${name} ${replaced}`, withPart(record, part, { ...stateless, state: replaced,
          reason: 'the part as the harness writes it when it did not pass' }), replacedState[replaced],
        ['case-state-disagrees']]);
      }
      variants.push([`no ${name}`, withPart(record, part, undefined), 'UNKNOWN',
        [missingReason(part), 'case-state-disagrees']]);
      variants.push([`${name} without a state`, withPart(record, part, stateless), 'UNKNOWN',
        [missingReason(part), 'case-state-disagrees']]);
    }
    // The ratio clause's PASS stands only on a measured timing and a 1.5x red control that rejected its delayed
    // shared sync; else the harness makes it UNKNOWN (cases.mjs judgeTiming, runCase timing-control), and with every
    // other part PASS the case is UNKNOWN.
    const { timingControl, timing } = record;
    const withoutKey = (key) => { const { [key]: _, ...rest } = record; return rest; };
    for (const [what, changed] of [
      ['no timing control', withoutKey('timingControl')],
      ['a timing control that did not reject', { ...record, timingControl: { ...timingControl, rejected: false } }],
      ['a timing control judged PASS', { ...record, timingControl: { ...timingControl, judged: { ...timingControl.judged, state: 'PASS' } } }],
      ['no timing', withoutKey('timing')],
      ['a timing not measured', { ...record, timing: { ...timing, state: 'UNKNOWN' } }],
      ['a timing without its stock median', { ...record, timing: { ...timing, stockMedianSeconds: undefined } }],
    ]) variants.push([what, changed, 'UNKNOWN', ['case-timing-unproved', 'case-state-disagrees']]);
    // A stated state that is not the parts' verdict: the record's own, its case line's, and the overall one.
    const list = run.packed['cases.json'];
    variants.push(['a record state UNKNOWN over passed parts', { ...record, state: 'UNKNOWN' }, 'UNKNOWN', ['case-state-disagrees']]);
    assert(variants.length >= parts.length * 5 + 7, 'UNKNOWN: the variants enumerate too few parts');
    const problems = [];
    const check = async (what, packed, status, reasons) => {
      const summary = await summaryOf(t, mode, packed);
      const missing = reasons.filter(reason => !summary.reasons.includes(reason));
      if (summary.status !== status || missing.length) problems.push(`${what}: ${summary.status} [${summary.reasons}], want ${status} [${reasons}]`);
    };
    for (const [what, changed, status, reasons] of variants) {
      assert.notEqual(status, 'PASS', `UNKNOWN: the harness passes the variant ${what}`);
      await check(what, withPacked(run, 'case-1.json', changed), status, reasons);
    }
    await check('a case line UNKNOWN over a passed record',
      withPacked(run, 'cases.json', { ...list, cases: [{ ...list.cases[0], state: 'UNKNOWN' }] }), 'UNKNOWN', ['case-state-disagrees']);
    await check('an overall state UNKNOWN over a passed case line',
      withPacked(run, 'cases.json', { ...list, state: 'UNKNOWN' }), 'UNKNOWN', ['case-state-disagrees']);
    // A case whose shared sync aborted at the companion trace, as the harness writes it: the parts it did not reach
    // stay NOT_RUN, and the record, its line and the overall state are FAIL (cases.mjs runCase, runCases). That is
    // the harness's fold, so the summary is FAIL with no reason.
    const aborted = { ...record, aborted: { stage: 'companion-trace', reason: 'SYNC_ABORTED' }, work: { state: 'NOT_RUN' },
      boundaries: Object.fromEntries(caseBoundaries.map(name => [name, { state: 'NOT_RUN' }])), state: 'FAIL' };
    const abortedLines = [{ ...list.cases[0], state: aborted.state }];
    const abortedRun = withPacked(withPacked(run, 'case-1.json', aborted), 'cases.json',
      { ...list, state: combineCase(abortedLines.map(({ state }) => state)), cases: abortedLines });
    const abortedSummary = await summaryOf(t, mode, abortedRun);
    if (abortedSummary.status !== 'FAIL' || abortedSummary.reasons.length) {
      problems.push(`an aborted case: ${abortedSummary.status} [${abortedSummary.reasons}], want FAIL []`);
    }
    assert.deepEqual(problems, []);
  });

// What the harness judges a case's ratio clause by: judgeTiming needs trialsPerEdit timed pairs, each finished and
// indexed on both arms with a time on each; the 1.5x red control (cases.mjs judgeTimingControl, runCase
// timing-control) needs the stock sync's time and exit, the delay it sets from that time, and the delayed shared
// sync's time and exit. The record keeps each of them, and a ratio PASS or FAIL without one is UNKNOWN.
test('a cases ratio stands only on the timed pairs and red control measurements the harness judges it by', async (t) => {
  const [mode, job] = await casesMode();
  const run = harnessRun(t, job);
  const record = run.packed['case-1.json'];
  const clean = await summaryOf(t, mode, run);
  assert.equal(clean.status, 'PASS', clean.reasons);
  assert.deepEqual(clean.reasons, []);
  // Every other part is PASS, so a ratio the harness cannot prove leaves the case UNKNOWN.
  const { timing, timingControl } = record;
  assert(Array.isArray(timing.samples) && timing.samples.length === trialsPerEdit, 'UNKNOWN: the fixture has no timed pairs');
  const without = (object, key) => { const { [key]: _, ...rest } = object; return rest; };
  const withPair = (index, change) => ({ ...record,
    timing: { ...timing, samples: timing.samples.map((pair, i) => (i === index ? change(pair) : pair)) } });
  const withControl = change => ({ ...record, timingControl: change });
  const variants = [
    ['no timed pairs', { ...record, timing: { ...timing, samples: [] } }],
    ['no list of timed pairs', { ...record, timing: without(timing, 'samples') }],
    ['one timed pair fewer than the harness times', { ...record, timing: { ...timing, samples: timing.samples.slice(1) } }],
    ['a timed pair that did not finish and index the merge', withPair(2, pair => ({ ...pair, checked: false }))],
    // The last pair's stock time is the largest, so the stock median stays the stated one without it.
    ['a timed pair without its stock time', withPair(trialsPerEdit - 1,
      pair => ({ ...pair, arms: { ...pair.arms, stock: without(pair.arms.stock, 'seconds') } }))],
    ['a shared median that is not the timed pairs\' median',
      { ...record, timing: { ...timing, sharedMedianSeconds: timing.sharedMedianSeconds / 2 } }],
    ['a red control of its verdict fields only', withControl({ rejected: true, judged: { state: 'FAIL' } })],
    ['a red control without its exits', withControl(without(timingControl, 'exits'))],
    ['a red control whose delayed shared sync exited 1', withControl({ ...timingControl, exits: { ...timingControl.exits, shared: 1 } })],
    ['a red control whose stock sync exited 1', withControl({ ...timingControl, exits: { ...timingControl.exits, stock: 1 } })],
    ['a red control without its delay', withControl(without(timingControl, 'delay'))],
    ['a red control without its stock time', withControl(without(timingControl, 'stockSeconds'))],
    ['a red control without its shared time', withControl(without(timingControl, 'sharedSeconds'))],
    // Still over 1.5 times its stock, so the clause FAILs the pair, but short of the delay the control set.
    ['a red control whose shared sync ended before its delay',
      withControl({ ...timingControl, sharedSeconds: (timingControl.delay + ratioLimit * timingControl.stockSeconds) / 2 })],
  ];
  const problems = [];
  const check = async (what, changed, status, reasons) => {
    const summary = await summaryOf(t, mode, withPacked(run, 'case-1.json', changed));
    const missing = reasons.filter(reason => !summary.reasons.includes(reason));
    if (summary.status !== status || missing.length) problems.push(`${what}: ${summary.status} [${summary.reasons}], want ${status} [${reasons}]`);
  };
  for (const [what, changed] of variants) await check(what, changed, 'UNKNOWN', ['case-timing-unproved', 'case-state-disagrees']);
  // The record says PASS over timed pairs the harness's judge FAILs (each shared time twice its stock), with their
  // own medians and the same red control: the pairs' verdict, FAIL, counts beside the stated one.
  await check('a ratio PASS over timed pairs the harness fails', { ...record, timing: twiceStock(record).timing }, 'FAIL',
    ['case-state-disagrees']);
  assert.deepEqual(problems, []);
});

// What runCase writes for a finished timed pair: trial n at place n, `checked` true, and on each arm the sync's exit
// 0 and a finite positive time; for the 1.5x red control, the stock and delayed shared syncs' exits 0 and finite
// positive times. A record with anything else measured no ratio, whatever medians and verdicts it states: UNKNOWN.
test('a cases ratio is UNKNOWN over a timed pair or red control sync that failed, ran twice or took no positive time',
  async (t) => {
    const [mode, job] = await casesMode();
    const run = harnessRun(t, job);
    const record = run.packed['case-1.json'];
    const clean = await summaryOf(t, mode, run);
    assert.equal(clean.status, 'PASS', clean.reasons);
    // Every other part is PASS, so a ratio the harness cannot prove leaves the case UNKNOWN.
    const { timing, timingControl } = record;
    assert.equal(timing.samples.length, 5, 'UNKNOWN: the fixture does not time five pairs');
    // Each changed record restates the medians of its changed pairs, the middle of five times sorted, computed here,
    // so that only the pairs' own evidence is wrong.
    const withPairs = change => {
      const samples = change(timing.samples.map(pair => ({ ...pair, arms: { shared: { ...pair.arms.shared }, stock: { ...pair.arms.stock } } })));
      const middle = arm => samples.map(pair => pair?.arms?.[arm]?.seconds).sort((a, b) => a - b)[2];
      return { ...record, timing: { ...timing, samples, sharedMedianSeconds: middle('shared'), stockMedianSeconds: middle('stock') } };
    };
    const at = (index, change) => withPairs(samples => { change(samples[index]); return samples; });
    const withControl = change => ({ ...record, timingControl: { ...timingControl, ...change } });
    const variants = [
      ['a timed shared sync that exited 137', at(2, pair => { pair.arms.shared.exit = 137; })],
      ['a timed stock sync that exited 1', at(2, pair => { pair.arms.stock.exit = 1; })],
      ['a timed pair without its exits', at(2, pair => { delete pair.arms.shared.exit; delete pair.arms.stock.exit; })],
      ['a timed shared sync killed by a signal', at(1, pair => { pair.arms.shared.exit = null; pair.arms.shared.signal = 'SIGKILL'; })],
      ['a timed pair with negative times', at(0, pair => { pair.arms.shared.seconds = -2; pair.arms.stock.seconds = -3; })],
      ['a timed stock sync that took no time', at(0, pair => { pair.arms.stock.seconds = 0; })],
      ['a timed shared time given as text', at(0, pair => { pair.arms.shared.seconds = String(pair.arms.shared.seconds); })],
      ['a timed shared sync without a time', at(0, pair => { pair.arms.shared.seconds = null; })],
      ['a timed pair checked as text', at(3, pair => { pair.checked = 'true'; })],
      ['trial 4 timed twice, trial 5 never', at(4, pair => { pair.trial = 4; })],
      ['trials 1 and 2 out of place', withPairs(samples => { [samples[0].trial, samples[1].trial] = [2, 1]; return samples; })],
      ['trials numbered from 0', withPairs(samples => { samples.forEach((pair, i) => { pair.trial = i; }); return samples; })],
      ['a red control whose stock sync took no time', withControl({ stockSeconds: 0, sharedSeconds: 2, delay: 1 })],
      ['a red control with its times given as text', withControl({ stockSeconds: String(timingControl.stockSeconds),
        sharedSeconds: String(timingControl.sharedSeconds) })],
      ['a red control whose delayed shared sync was killed', withControl({ exits: { ...timingControl.exits, shared: null } })],
    ];
    const problems = [];
    for (const [what, changed] of variants) {
      const summary = await summaryOf(t, mode, withPacked(run, 'case-1.json', changed));
      if (summary.status !== 'UNKNOWN' || !summary.reasons.includes('case-timing-unproved')) {
        problems.push(`${what}: ${summary.status} [${summary.reasons}], want UNKNOWN [case-timing-unproved]`);
      }
    }
    assert.deepEqual(problems, []);
  });

// cases.mjs runCases copies each case's ratio and estimate onto the case's line in cases.json, and the summary
// publishes the line's copies. So each copy must be its record's: a copy that differs, or none, is never PASS, and a
// status on it counts beside the record's.
test('a case line carries its record\'s ratio and estimate: a different or missing copy is never PASS', async (t) => {
  const [mode, job] = await casesMode();
  const run = harnessRun(t, job);
  const list = run.packed['cases.json'];
  const [line] = list.cases;
  const clean = await summaryOf(t, mode, run);
  assert.equal(clean.status, 'PASS', clean.reasons);
  assert.equal(clean.cases['cases.cases[0].ratio.state'], 'PASS');
  assert(line.ratio.pairs.length === 5 && line.estimate.state === 'MET', 'UNKNOWN: the fixture line has no ratio pairs or met estimate');
  const withLine = change => withPacked(run, 'cases.json', { ...list, cases: [change({ ...line })] });
  const variants = [
    ['a line ratio UNKNOWN over a passed record', withLine(copy => ({ ...copy, ratio: { ...copy.ratio, state: 'UNKNOWN' } })), 'UNKNOWN'],
    ['a line ratio FAIL over a passed record', withLine(copy => ({ ...copy, ratio: { ...copy.ratio, state: 'FAIL' } })), 'FAIL'],
    ['a line ratio of a FAIL state only', withLine(copy => ({ ...copy, ratio: { state: 'FAIL' } })), 'FAIL'],
    ['a line without its ratio', withLine(({ ratio, ...copy }) => copy), 'UNKNOWN'],
    ['a line ratio null', withLine(copy => ({ ...copy, ratio: null })), 'UNKNOWN'],
    ['a line ratio without its state', withLine(({ ratio: { state, ...ratio }, ...copy }) => ({ ...copy, ratio })), 'UNKNOWN'],
    ['a line ratio value that is not its record\'s', withLine(copy => ({ ...copy, ratio: { ...copy.ratio, value: copy.ratio.value / 2 } })), 'UNKNOWN'],
    ['a line ratio pair that is not its record\'s', withLine(copy => ({ ...copy, ratio: { ...copy.ratio,
      pairs: copy.ratio.pairs.map((pair, i) => (i === 0 ? { ...pair, value: 0.5 } : pair)) } })), 'UNKNOWN'],
    ['a line estimate MISSED over a met record', withLine(copy => ({ ...copy, estimate: { ...copy.estimate, state: 'MISSED' } })), 'UNKNOWN'],
    ['a line without its estimate', withLine(({ estimate, ...copy }) => copy), 'UNKNOWN'],
  ];
  const problems = [];
  for (const [what, changed, status] of variants) {
    const summary = await summaryOf(t, mode, changed);
    if (summary.status !== status || !summary.reasons.includes('case-state-disagrees')) {
      problems.push(`${what}: ${summary.status} [${summary.reasons}], want ${status} [case-state-disagrees]`);
    }
  }
  // Control: the same copies with their keys in another order are the record's.
  const reordered = obj => Object.fromEntries(Object.entries(obj).reverse());
  const same = await summaryOf(t, mode, withLine(copy => ({ ...copy, ratio: reordered(copy.ratio), estimate: reordered(copy.estimate) })));
  if (same.status !== 'PASS') problems.push(`the record's copies reordered: ${same.status} [${same.reasons}], want PASS`);
  assert.deepEqual(problems, []);
});

// Review 4 finding A: peak-rss.py records how a sync ended as an exit status or as the signal that ended it, never
// both, and runCase keeps both for each timed sync (pair.arms) and for the red control's two syncs (exits, signals).
// A sync that states a signal measured nothing, beside exit 0 or not, and neither an exit nor a signal is no
// measurement: the ratio is UNKNOWN. Each input: a timed pair's shared and stock arm, and the control's two syncs.
test('a cases ratio is UNKNOWN over a timed or red control sync that states a terminating signal, even beside exit 0',
  async (t) => {
    const [mode, job] = await casesMode();
    const run = harnessRun(t, job);
    const record = run.packed['case-1.json'];
    // The fixture passes every part (the clean summary below is PASS), so a ratio the harness cannot prove leaves the
    // case UNKNOWN: a fold to FAIL is as wrong as one to PASS.
    const { timing, timingControl } = record;
    // Each sync as runCase writes one that exited 0: its signal null.
    const samples = timing.samples.map(pair => ({ ...pair,
      arms: Object.fromEntries(Object.entries(pair.arms).map(([name, arm]) => [name, { ...arm, signal: null }])) }));
    const written = { ...record, timing: { ...timing, samples }, timingControl: { ...timingControl, signals: { stock: null, shared: null } } };
    const clean = await summaryOf(t, mode, withPacked(run, 'case-1.json', written));
    assert.equal(clean.status, 'PASS', clean.reasons);
    const at = (arm, end) => ({ ...written, timing: { ...written.timing, samples: samples.map((pair, i) => (i === 2
      ? { ...pair, arms: { ...pair.arms, [arm]: { ...pair.arms[arm], ...end } } } : pair)) } });
    const control = (arm, { exit, signal }) => ({ ...written, timingControl: { ...written.timingControl,
      exits: { ...timingControl.exits, [arm]: exit }, signals: { ...written.timingControl.signals, [arm]: signal } } });
    const ends = [['exit 0 and SIGKILL', { exit: 0, signal: 'SIGKILL' }], ['exit 0 and SIGTERM', { exit: 0, signal: 'SIGTERM' }],
      ['exit 0 and an empty signal name', { exit: 0, signal: '' }], ['exit 0 and signal number 9', { exit: 0, signal: 9 }],
      ['neither an exit nor a signal', { exit: null, signal: null }]];
    const problems = [];
    for (const [end, change] of ends) {
      for (const arm of ['shared', 'stock']) {
        for (const [what, changed] of [[`a timed ${arm} sync that states ${end}`, at(arm, change)],
          [`a red control whose ${arm === 'shared' ? 'delayed shared' : 'stock'} sync states ${end}`, control(arm, change)]]) {
          const summary = await summaryOf(t, mode, withPacked(run, 'case-1.json', changed));
          if (summary.status !== 'UNKNOWN' || !summary.reasons.includes('case-timing-unproved')) {
            problems.push(`${what}: ${summary.status} [${summary.reasons}], want UNKNOWN [case-timing-unproved]`);
          }
        }
      }
    }
    assert.deepEqual(problems, []);
  });

// Review 4 finding A: the red control judges pair 1 with its own two syncs. Over a sync that failed it has no
// verdict: runCase writes its judged state UNKNOWN with no pair, it rejects nothing, and the ratio is UNKNOWN,
// its value and pairs kept. A control that states a judged verdict, a pair or a rejection over a failed sync is not
// what the harness's judge gives: it disagrees, and the summary is never PASS.
test('a red control over a failed sync that states a judged verdict disagrees with the harness and is never PASS', async (t) => {
  const [mode, job] = await casesMode();
  const run = harnessRun(t, job);
  const record = run.packed['case-1.json'];
  const list = run.packed['cases.json'];
  const { timingControl } = record;
  assert.deepEqual([timingControl.stockSeconds, timingControl.delay], [3, 5.5], 'UNKNOWN: the fixture control is not 3 s stock, 5.5 s delay');
  // The case as runCase writes it when its control did not reject: the ratio UNKNOWN, and the states restated.
  const caseWith = change => {
    const changed = { ...record, ratio: { ...record.ratio, state: 'UNKNOWN', reason: 'the 1.5x clause did not reject a delayed shared sync' },
      timingControl: { ...timingControl, signals: { stock: null, shared: null }, ...change } };
    changed.state = combineCase(caseParts().map(part => partOf(changed, part).state));
    const line = { ...list.cases[0], state: changed.state, ratio: changed.ratio, estimate: changed.estimate };
    return withPacked(withPacked(run, 'case-1.json', changed), 'cases.json', { ...list, state: combineCase([changed.state]), cases: [line] });
  };
  const failed = { sharedSeconds: 2, exits: { stock: 0, shared: 137 } };
  // Control: the control as the harness writes it over a delayed shared sync that exited 137: no verdict, no reason.
  const harness = await summaryOf(t, mode, caseWith({ ...failed, judged: { state: 'UNKNOWN', pair: null }, rejected: false }));
  assert.deepEqual([harness.status, harness.reasons, harness.cases['case-1.timingControl.judged.state']], ['UNKNOWN', [], 'UNKNOWN']);
  const variants = [
    // The reviewer's: as 405ac0df wrote it, pair 1 judged with the delayed sync's 2 s and the timed pair's exits.
    ['a delayed shared sync that exited 137 in 2 s, judged PASS on pair 1',
      { ...failed, judged: { state: 'PASS', pair: { trial: 1, value: 2 / 3 } }, rejected: false }],
    ['a delayed shared sync that exited 137 after its delay, judged FAIL on pair 1',
      { sharedSeconds: 5.5, exits: { stock: 0, shared: 137 }, judged: { state: 'FAIL', pair: { trial: 1, value: 5.5 / 3 } }, rejected: false }],
    ['a stock sync that exited 1, judged FAIL on pair 1',
      { exits: { stock: 1, shared: 0 }, judged: { state: 'FAIL', pair: { trial: 1, value: 5.5 / 3 } }, rejected: false }],
    ['a delayed shared sync that a signal ended, judged FAIL on pair 1', { exits: { stock: 0, shared: null },
      signals: { stock: null, shared: 'SIGKILL' }, judged: { state: 'FAIL', pair: { trial: 1, value: 5.5 / 3 } }, rejected: false }],
    ['a delayed shared sync that exited 137, judged UNKNOWN with a pair', { ...failed, judged: { state: 'UNKNOWN', pair: { trial: 1, value: 2 / 3 } },
      rejected: false }],
    ['a delayed shared sync that exited 137, judged UNKNOWN and rejected', { ...failed, judged: { state: 'UNKNOWN', pair: null }, rejected: true }],
    ['a delayed shared sync that exited 137, judged PASS with no pair stated', { ...failed, judged: { state: 'PASS' }, rejected: false }],
    ['a delayed shared sync that exited 137, with a delay its stock time does not set', { ...failed, judged: { state: 'UNKNOWN', pair: null },
      rejected: false, delay: 9 }],
    ['a control with a Seconds number the judge gives none', { ...failed, judged: { state: 'UNKNOWN', pair: null }, rejected: false,
      delaySeconds: 5.5 }],
    ['a judged verdict with a Seconds number the judge gives none', { ...failed, judged: { state: 'UNKNOWN', pair: null, sharedSeconds: 2 },
      rejected: false }],
  ];
  const problems = [];
  for (const [what, change] of variants) {
    const summary = await summaryOf(t, mode, caseWith(change));
    if (summary.status !== 'UNKNOWN' || !summary.reasons.includes('case-state-disagrees')) {
      problems.push(`${what}: ${summary.status} [${summary.reasons}], want UNKNOWN [case-state-disagrees]`);
    }
  }
  assert.deepEqual(problems, []);
});

// Review 4 finding B: the summary publishes each case's ratio value and pairs, its estimate and its timing's Seconds
// numbers, from the case line and the case record. Both copies agreeing is not enough: each must be what the
// harness's judge gives on the record's timed pairs, or absent where it gives none, or the summary is never PASS.
// The fixture times pair i (0 to 4) at 2 + i/8 s shared and 3 + i/4 s stock, so the medians are 2.25 s and 3.5 s.
test('a cases summary publishes a ratio, its pairs, the estimate and the timing only as the harness judges the timed pairs',
  async (t) => {
    const [mode, job] = await casesMode();
    const run = harnessRun(t, job);
    const record = run.packed['case-1.json'];
    const list = run.packed['cases.json'];
    // The case with its states restated from its parts, as runCase and runCases fold them.
    const restated = changed => {
      const state = combineCase(caseParts().map(part => partOf(changed, part).state));
      const line = { ...list.cases[0], state, ratio: changed.ratio, estimate: changed.estimate };
      return withPacked(withPacked(run, 'case-1.json', { ...changed, state }), 'cases.json', { ...list, state: combineCase([state]), cases: [line] });
    };
    const clean = await summaryOf(t, mode, restated(record));
    assert.deepEqual([clean.status, clean.reasons], ['PASS', []]);
    // The published numbers, worked out here from the pairs' times.
    const expected = { 'case-1.ratio.value': 2.25 / 3.5, 'cases.cases[0].ratio.value': 2.25 / 3.5, 'case-1.estimate.sharedMedianSeconds': 2.25,
      'case-1.timing.sharedMedianSeconds': 2.25, 'case-1.timing.stockMedianSeconds': 3.5, 'case-1.estimate.limitSeconds': 20,
      ...Object.fromEntries([0, 1, 2, 3, 4].map(i => [`case-1.ratio.pairs[${i}].value`, (2 + i / 8) / (3 + i / 4)])) };
    for (const [key, value] of Object.entries(expected)) assert.equal(clean.timings[key], value, key);
    const both = (key, change) => restated({ ...record, [key]: change(record[key]) });
    const pairsWith = change => both('ratio', ratio => ({ ...ratio, pairs: change(ratio.pairs) }));
    // A ratio the red control left UNKNOWN, as runCase writes it (its value and pairs kept; the delayed shared sync
    // ended at 4.6 s, over 1.5 times the 3 s stock but short of the 5.5 s delay), a failed case whose shared times
    // are each twice their stock, and a case timed without a stock CLI (no stock arm, no ratio value, no red
    // control), the last two with the judge's copies worked out here (twiceStock, sharedAlone).
    const unknown = { ...record, ratio: { ...record.ratio, state: 'UNKNOWN', reason: 'the 1.5x clause did not reject a delayed shared sync' },
      timingControl: { ...record.timingControl, sharedSeconds: 4.6, judged: { state: 'FAIL', pair: { trial: 1, value: 4.6 / 3 } }, rejected: false } };
    const failed = { ...record, ...twiceStock(record) };
    const { timingControl: _control, ...unpaired } = record;
    const alone = { ...unpaired, ...sharedAlone(record) };
    // Controls: those cases with the judge's copies have no reason, and a case without an estimate publishes none.
    const { estimate, ...noEstimate } = record;
    for (const [what, changed, status] of [['the UNKNOWN ratio', unknown, 'UNKNOWN'], ['the failed case', failed, 'FAIL'],
      ['the case without a stock CLI', alone, 'UNKNOWN'], ['the case without an estimate', noEstimate, 'PASS']]) {
      const summary = await summaryOf(t, mode, restated(changed));
      assert.deepEqual([summary.status, summary.reasons], [status, []], what);
    }
    const variants = [
      ['both copies a ratio of 0.5 with one pair of 0.5', both('ratio', ratio => ({ ...ratio, value: 0.5, pairs: [{ trial: 1, value: 0.5 }] }))],
      ['both copies a ratio of a PASS state only', both('ratio', () => ({ state: 'PASS' }))],
      ['both copies without the ratio value', both('ratio', ({ value, ...ratio }) => ratio)],
      ['both copies without the pairs', both('ratio', ({ pairs, ...ratio }) => ratio)],
      ['both copies with a ratio value off by one part in 10^12', both('ratio', ratio => ({ ...ratio, value: ratio.value * (1 + 1e-12) }))],
      ['both copies with a ratio value given as text', both('ratio', ratio => ({ ...ratio, value: String(ratio.value) }))],
      ['both copies with no pairs', pairsWith(() => [])],
      ['both copies with pair 3 halved', pairsWith(pairs => pairs.map((pair, i) => (i === 2 ? { ...pair, value: pair.value / 2 } : pair)))],
      ['both copies with pair 1 numbered 2', pairsWith(pairs => pairs.map((pair, i) => (i === 0 ? { ...pair, trial: 2 } : pair)))],
      ['both copies with a pair without its trial', pairsWith(pairs => pairs.map(({ trial, ...pair }, i) => (i === 4 ? pair : { trial, ...pair })))],
      ['both copies with pairs 1 and 2 swapped', pairsWith(([first, second, ...rest]) => [second, first, ...rest])],
      ['both copies with a sixth pair', pairsWith(pairs => [...pairs, { trial: 6, value: 0.5 }])],
      ['both copies with a Seconds number the judge gives no ratio', both('ratio', ratio => ({ ...ratio, sharedMedianSeconds: 2.25 }))],
      ['both estimates MISSED', both('estimate', estimate => ({ ...estimate, state: 'MISSED' }))],
      ['both estimates with a shared median of 1.5 s', both('estimate', estimate => ({ ...estimate, sharedMedianSeconds: 1.5 }))],
      ['both estimates without the shared median', both('estimate', ({ sharedMedianSeconds, ...estimate }) => estimate)],
      ['both estimates of a MET state only', both('estimate', () => ({ state: 'MET' }))],
      ['both estimates with a limit of 30 s', both('estimate', estimate => ({ ...estimate, limitSeconds: 30 }))],
      ['both estimates UNKNOWN over measured pairs', both('estimate', estimate => ({ ...estimate, state: 'UNKNOWN' }))],
      ['a timing with a Seconds number the judge gives none', restated({ ...record, timing: { ...record.timing, sharedSeconds: 2 } })],
      ['an UNKNOWN ratio whose copies state 0.5', restated({ ...unknown, ratio: { ...unknown.ratio, value: 0.5 } }), 'UNKNOWN'],
      ['an UNKNOWN ratio whose copies omit the pairs', restated({ ...unknown, ratio: { state: 'UNKNOWN' } }), 'UNKNOWN'],
      ['a failed case whose copies state 0.5', restated({ ...failed, ratio: { ...failed.ratio, value: 0.5 } }), 'FAIL'],
      ['a failed case whose copies state a MET estimate of 2.25 s', restated({ ...failed, estimate: record.estimate }), 'FAIL'],
    ];
    const problems = [];
    for (const [what, changed, status = 'UNKNOWN'] of variants) {
      const summary = await summaryOf(t, mode, changed);
      if (summary.status !== status || !summary.reasons.includes('case-state-disagrees')) {
        problems.push(`${what}: ${summary.status} [${summary.reasons}], want ${status} [case-state-disagrees]`);
      }
    }
    assert.deepEqual(problems, []);
  });

test('a cases summary is UNKNOWN when cases.mjs declares no clause names', async (t) => {
  const [mode, job] = await casesMode();
  const run = harnessRun(t, job);
  const dir = resultsDir(t, { top: { 'receipt.json': receipt(mode) }, packed: run.packed, runLog: run.runLog });
  // A copy of the harness scripts, so that its cases.mjs can change.
  const copy = join(scratch(t), 'scripts');
  cpSync(__dirname, join(copy, 'shared-graph'), { recursive: true });
  cpSync(harnessEntry, join(copy, 'test-shared-graph.mjs'));
  const summaryFrom = (name) => {
    const out = join(dir, '..', name);
    const result = spawnSync(process.execPath, [join(copy, 'shared-graph', 'route-canary.cjs'), 'summary', '--mode', mode,
      '--results', dir, '--out', out], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(readFileSync(out, 'utf8'));
  };
  // Control: the unchanged copy passes the harness output.
  assert.equal(summaryFrom('copy.json').status, 'PASS');
  const casesFile = join(copy, 'shared-graph', 'cases.mjs');
  const source = readFileSync(casesFile, 'utf8');
  const renamed = source.replace(/^export const CLAUSES = /m, 'export const CASE_CLAUSES = ');
  assert.notEqual(renamed, source, 'UNKNOWN: cases.mjs declares no CLAUSES to rename');
  writeFileSync(casesFile, renamed);
  const summary = summaryFrom('renamed.json');
  assert.equal(summary.status, 'UNKNOWN');
  assert(summary.reasons.includes('case-vocabulary-unreadable'), summary.reasons);
});

test('a cases ratio is UNKNOWN when cases.mjs exports no timing judge', async (t) => {
  const [mode, job] = await casesMode();
  const run = harnessRun(t, job);
  const dir = resultsDir(t, { top: { 'receipt.json': receipt(mode) }, packed: run.packed, runLog: run.runLog });
  // A copy of the harness scripts, so that its cases.mjs can change.
  const copy = join(scratch(t), 'scripts');
  cpSync(__dirname, join(copy, 'shared-graph'), { recursive: true });
  cpSync(harnessEntry, join(copy, 'test-shared-graph.mjs'));
  const summaryFrom = (name) => {
    const out = join(dir, '..', name);
    const result = spawnSync(process.execPath, [join(copy, 'shared-graph', 'route-canary.cjs'), 'summary', '--mode', mode,
      '--results', dir, '--out', out], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(readFileSync(out, 'utf8'));
  };
  // Control: the unchanged copy passes the harness output.
  assert.equal(summaryFrom('copy.json').status, 'PASS');
  const casesFile = join(copy, 'shared-graph', 'cases.mjs');
  const source = readFileSync(casesFile, 'utf8');
  const unexported = source.replace(/^export function judgeTimingControl\(/m, 'function judgeTimingControl(');
  assert.notEqual(unexported, source, 'UNKNOWN: cases.mjs exports no judgeTimingControl to withdraw');
  writeFileSync(casesFile, unexported);
  const summary = summaryFrom('unexported.json');
  assert.equal(summary.status, 'UNKNOWN');
  assert(summary.reasons.includes('case-timing-unproved'), summary.reasons);
  // A ratio left UNKNOWN publishes its timed copies too, and without the judge nothing proves them.
  const record = run.packed['case-1.json'];
  const unknownRatio = { ...record, state: 'UNKNOWN', ratio: { ...record.ratio, state: 'UNKNOWN' } };
  const list = run.packed['cases.json'];
  const unproved = resultsDir(t, { top: { 'receipt.json': receipt(mode) }, packed: { ...run.packed, 'case-1.json': unknownRatio,
    'cases.json': { ...list, state: 'UNKNOWN', cases: [{ ...list.cases[0], state: 'UNKNOWN', ratio: unknownRatio.ratio }] } }, runLog: run.runLog });
  const out = join(unproved, '..', 'unknown-ratio.json');
  const result = spawnSync(process.execPath, [join(copy, 'shared-graph', 'route-canary.cjs'), 'summary', '--mode', mode,
    '--results', unproved, '--out', out], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert(JSON.parse(readFileSync(out, 'utf8')).reasons.includes('case-timing-unproved'));
});

test('only a cases summary has the cases field', async (t) => {
  let caseSummaries = 0;
  for (const [mode, job] of await routeModes()) {
    const summary = await summaryOf(t, mode, harnessRun(t, job));
    assert.equal(Object.hasOwn(summary, 'cases'), job.parts.includes('cases'), mode);
    if (job.parts.includes('cases')) caseSummaries += 1;
  }
  assert.equal(caseSummaries, 1);
});

test('a cases summary is UNKNOWN when cases.mjs declares no boundary names', async (t) => {
  const [mode, job] = await casesMode();
  const run = harnessRun(t, job);
  const dir = resultsDir(t, { top: { 'receipt.json': receipt(mode) }, packed: run.packed, runLog: run.runLog });
  // A copy of the harness scripts, so that its cases.mjs can change.
  const copy = join(scratch(t), 'scripts');
  cpSync(__dirname, join(copy, 'shared-graph'), { recursive: true });
  cpSync(harnessEntry, join(copy, 'test-shared-graph.mjs'));
  const summaryFrom = (name) => {
    const out = join(dir, '..', name);
    const result = spawnSync(process.execPath, [join(copy, 'shared-graph', 'route-canary.cjs'), 'summary', '--mode', mode,
      '--results', dir, '--out', out], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(readFileSync(out, 'utf8'));
  };
  // Control: the unchanged copy passes the harness output.
  assert.equal(summaryFrom('copy.json').status, 'PASS');
  const casesFile = join(copy, 'shared-graph', 'cases.mjs');
  const source = readFileSync(casesFile, 'utf8');
  const renamed = source.replace(/^export const BOUNDARIES = /m, 'export const CASE_BOUNDARIES = ');
  assert.notEqual(renamed, source);
  writeFileSync(casesFile, renamed);
  const summary = summaryFrom('renamed.json');
  assert.equal(summary.status, 'UNKNOWN');
  assert(summary.reasons.includes('case-vocabulary-unreadable'), summary.reasons);
});
