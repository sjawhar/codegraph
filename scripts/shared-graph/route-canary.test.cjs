// Tests for route-canary.cjs: the planted-canary check and the public summary
// of the private data route (INFRA-6812 t2b; rulings 102, 112, 145). Every
// input here is generated public data; nothing private runs.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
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
