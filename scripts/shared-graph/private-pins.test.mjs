import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import * as fixtures from './fixtures.mjs';
import { loadEditSample } from './edit-sample.mjs';
import { runHarness } from './run.mjs';

// Decision O1 (ruling 212): public source names Agent Infrastructure but holds none of its commits
// or digests. A session supplies them in the JSON file that CODEGRAPH_PRIVATE_PINS names. Every
// value in this file is generated; none is a real commit or digest.
const agentInfra = 'github.com/theorem-labs/agent-infra';
const legion = 'github.com/cybermonklabs/legion';
const variable = 'CODEGRAPH_PRIVATE_PINS';
const commit = () => randomBytes(20).toString('hex');
const digest = () => randomBytes(32).toString('hex');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function scratch(t, label) {
  const dir = mkdtempSync(join(tmpdir(), `private-pins-${label}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// One generated repository entry: a fixture pair and the manifest entry of two samples whose
// digests are computed here from the sample bytes.
function generated(dir, repo = agentInfra) {
  const from = commit();
  const to = commit();
  const oldBase = commit();
  const historySha256 = digest();
  const sample = (name, base, history = historySha256) => {
    const file = join(dir, `${name}.json`);
    const bytes = JSON.stringify({ version: 1, repo, base, historySha256: history, edits: [] });
    writeFileSync(file, bytes);
    return { file, sha256: sha256(bytes) };
  };
  const newest = sample('newest', from);
  const old = sample('old', oldBase);
  const foreignHistory = sample('foreign-history', from, digest());
  const entry = { from, to, manifest: { base: from, historySha256, sha256: newest.sha256, old: { base: oldBase, sha256: old.sha256 } } };
  return { repo, from, to, oldBase, entry, newest, old, foreignHistory };
}

function pinsFile(dir, content, name = 'pins.json') {
  const file = join(dir, name);
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content), { mode: 0o600 });
  return file;
}

// Set or clear the variable for one test; the value it had before the test comes back after it.
const savedEnv = new WeakSet();
function withEnv(t, value) {
  if (!savedEnv.has(t)) {
    savedEnv.add(t);
    const saved = process.env[variable];
    t.after(() => {
      if (saved === undefined) delete process.env[variable];
      else process.env[variable] = saved;
    });
  }
  if (value === undefined) delete process.env[variable];
  else process.env[variable] = value;
}

// A refusal of private pins: the harness's typed UNKNOWN that names the variable.
function typedUnknown(error) {
  assert.match(String(error?.message), /^UNKNOWN: .*CODEGRAPH_PRIVATE_PINS/s, `expected an UNKNOWN naming the variable, got ${error?.name}`);
  assert(typeof fixtures.PrivatePinsUnknown === 'function' && error instanceof fixtures.PrivatePinsUnknown,
    `expected the typed UNKNOWN, got ${error?.name}`);
  return true;
}

// The refusal must not repeat a value it refused, nor its 8-hex prefix.
function refusedWithout(value) {
  return (error) => typedUnknown(error) &&
    (assert(!error.message.includes(value.slice(0, 8)), 'the refusal repeats the refused value'), true);
}

test('public source pins no Agent Infrastructure pair', () => {
  assert.equal(Object.hasOwn(fixtures.pinned, agentInfra), false);
  assert.equal(Object.hasOwn(fixtures.pinned, legion), true, 'Legion keeps its public pair');
});

test('the public sample manifest holds no Agent Infrastructure entry', () => {
  const manifest = JSON.parse(readFileSync(new URL('./samples/manifest.json', import.meta.url), 'utf8'));
  assert.equal(Object.hasOwn(manifest.repositories, agentInfra), false);
  assert.equal(Object.hasOwn(manifest.repositories, legion), true, 'Legion keeps its public sample entry');
});

test('without CODEGRAPH_PRIVATE_PINS an Agent Infrastructure pair is a typed UNKNOWN, never a skip', (t) => {
  withEnv(t, undefined);
  assert.throws(() => fixtures.pinnedPair(agentInfra), typedUnknown);
  assert.throws(() => fixtures.pinnedPair(agentInfra, {}), typedUnknown);
  // A pins file for another repository does not pin Agent Infrastructure either.
  const other = generated(scratch(t, 'other'), 'example.invalid/codegraph/other-private');
  const file = pinsFile(scratch(t, 'other-file'), { [other.repo]: other.entry });
  assert.throws(() => fixtures.pinnedPair(agentInfra, { [variable]: file }), typedUnknown);
  // A repository that is neither public nor private stays unpinned, as before.
  assert.equal(fixtures.pinnedPair('example.invalid/codegraph/unpinned', {}), undefined);
});

test('without CODEGRAPH_PRIVATE_PINS an Agent Infrastructure sample is a typed UNKNOWN', (t) => {
  withEnv(t, undefined);
  const sample = generated(scratch(t, 'unpinned-sample'));
  for (const base of [sample.from, sample.oldBase]) {
    assert.throws(() => loadEditSample(agentInfra, base, undefined, sample.newest.file), typedUnknown);
  }
});

test('the loader merges a generated pins file and leaves the Legion pair public', (t) => {
  const sample = generated(scratch(t, 'merge'));
  const file = pinsFile(scratch(t, 'merge-file'), { [agentInfra]: sample.entry });
  const env = { [variable]: file };
  assert.deepEqual(fixtures.privatePins(env), { [agentInfra]: sample.entry });
  assert.deepEqual(fixtures.pinnedPair(agentInfra, env), [sample.from, sample.to]);
  assert.equal(fixtures.pinnedPair(legion, env), fixtures.pinned[legion]);
  assert.equal(fixtures.pinnedPair(legion, {}), fixtures.pinned[legion]);
  assert.deepEqual(fixtures.privatePins({}), {});
  assert.equal(Object.hasOwn(fixtures.pinned, agentInfra), false, 'loading does not write private pins into public state');
});

test('c-r9 checks each Agent Infrastructure age against the loaded manifest entry', (t) => {
  const sample = generated(scratch(t, 'loaded-sample'));
  withEnv(t, pinsFile(scratch(t, 'loaded-file'), { [agentInfra]: sample.entry }));
  for (const [base, own, other] of [[sample.from, sample.newest, sample.old], [sample.oldBase, sample.old, sample.newest]]) {
    assert.throws(() => loadEditSample(agentInfra, base, undefined, other.file), /sample digest differs/);
    assert.throws(() => loadEditSample(agentInfra, base, undefined, own.file), /needs 10 qualifying edits per class/);
  }
  assert.throws(() => loadEditSample(agentInfra, commit(), undefined, sample.newest.file), /not pinned to this repository and base/);
  // The foreign-history sample is pinned by its own digest, so only the history check can refuse it.
  const foreign = { ...sample.entry, manifest: { ...sample.entry.manifest, sha256: sample.foreignHistory.sha256 } };
  withEnv(t, pinsFile(scratch(t, 'foreign-file'), { [agentInfra]: foreign }));
  assert.throws(() => loadEditSample(agentInfra, sample.from, undefined, sample.foreignHistory.file), /sample came from a different c-r9 history/);
});

test('c-r9 refuses a private sample entry for a repository the public manifest holds', async (t) => {
  const temp = scratch(t, 'manifest-duplicate');
  for (const file of ['edit-sample.mjs', 'fixtures.mjs']) copyFileSync(new URL(`./${file}`, import.meta.url), join(temp, file));
  const copy = await import(pathToFileURL(join(temp, 'edit-sample.mjs')));
  const { PrivatePinsUnknown } = await import(pathToFileURL(join(temp, 'fixtures.mjs')));
  const repo = 'example.invalid/codegraph/public-sample';
  const sample = generated(temp, repo);
  mkdirSync(join(temp, 'samples'));
  writeFileSync(join(temp, 'samples', 'manifest.json'), JSON.stringify({ version: 1, repositories: { [repo]: sample.entry.manifest } }));
  withEnv(t, undefined);
  assert.throws(() => copy.loadEditSample(repo, sample.from, undefined, sample.newest.file), /needs 10 qualifying edits per class/);
  withEnv(t, pinsFile(temp, { [repo]: sample.entry }));
  assert.throws(() => copy.loadEditSample(repo, sample.from, undefined, sample.newest.file),
    (error) => (assert.match(String(error?.message), /^UNKNOWN: .*CODEGRAPH_PRIVATE_PINS/s), assert(error instanceof PrivatePinsUnknown), true));
});

test('the loader refuses a repository that public source already pins', (t) => {
  const sample = generated(scratch(t, 'duplicate'), legion);
  const env = { [variable]: pinsFile(scratch(t, 'duplicate-file'), { [legion]: sample.entry }) };
  assert.throws(() => fixtures.privatePins(env), refusedWithout(sample.from));
  assert.throws(() => fixtures.pinnedPair(legion, env), typedUnknown);
  assert.throws(() => fixtures.pinnedPair(agentInfra, env), typedUnknown);
});

test('the loader refuses a malformed pins file', (t) => {
  const dir = scratch(t, 'malformed');
  const marker = commit();
  for (const [name, content] of [
    ['not-json', `{"${agentInfra}": {"from": "${marker}"`],
    ['bare-value', `x${marker}`],
    ['array', JSON.stringify([marker])],
    ['null', 'null'],
    ['string', JSON.stringify(marker)],
    ['empty', '{}'],
    ['entry-array', JSON.stringify({ [agentInfra]: [marker, marker] })],
  ]) {
    const env = { [variable]: pinsFile(dir, content, `${name}.json`) };
    assert.throws(() => fixtures.privatePins(env), refusedWithout(marker), name);
  }
  assert.throws(() => fixtures.privatePins({ [variable]: join(dir, 'missing.json') }), typedUnknown);
  assert.throws(() => fixtures.privatePins({ [variable]: dir }), typedUnknown, 'a directory is not a pins file');
});

test('the loader refuses wrong value shapes', (t) => {
  const dir = scratch(t, 'shapes');
  const good = generated(dir).entry;
  const bad = commit();
  const cases = {
    'from upper case': { ...good, from: bad.toUpperCase() },
    'from short': { ...good, from: bad.slice(1) },
    'from a digest': { ...good, from: `${bad}${bad.slice(0, 24)}` },
    'from a number': { ...good, from: 7 },
    'from an array': { ...good, from: [bad] },
    'old sha256 an array': { ...good, manifest: { ...good.manifest, old: { ...good.manifest.old, sha256: [`${bad}${bad.slice(0, 24)}`] } } },
    'to short': { ...good, to: bad.slice(2) },
    'to missing': (({ to, ...rest }) => rest)(good),
    'extra key': { ...good, note: bad },
    'manifest missing': (({ manifest, ...rest }) => rest)(good),
    'manifest base short': { ...good, manifest: { ...good.manifest, base: bad.slice(1) } },
    'manifest history a commit': { ...good, manifest: { ...good.manifest, historySha256: bad } },
    'manifest sha256 a commit': { ...good, manifest: { ...good.manifest, sha256: bad } },
    'manifest extra key': { ...good, manifest: { ...good.manifest, extra: bad } },
    'manifest old missing': { ...good, manifest: (({ old, ...rest }) => rest)(good.manifest) },
    'manifest old base a digest': { ...good, manifest: { ...good.manifest, old: { ...good.manifest.old, base: digest() } } },
    'manifest old sha256 a commit': { ...good, manifest: { ...good.manifest, old: { ...good.manifest.old, sha256: bad } } },
    'manifest old extra key': { ...good, manifest: { ...good.manifest, old: { ...good.manifest.old, historySha256: digest(), note: bad } } },
  };
  for (const [name, entry] of Object.entries(cases)) {
    const env = { [variable]: pinsFile(dir, { [agentInfra]: entry }, `${name.replaceAll(' ', '-')}.json`) };
    assert.throws(() => fixtures.privatePins(env), refusedWithout(bad), name);
  }
  const env = { [variable]: pinsFile(dir, { [agentInfra]: good }, 'good.json') };
  assert.deepEqual(fixtures.privatePins(env)[agentInfra], good, 'the well-formed control loads');
});

// The full-fixture pin check of the harness, reached with a fake bundle. The fixture's configure
// step runs right after the pin check, so reaching it proves the check accepted the pair.
async function pinCheck(t, { repo, from, to }) {
  const dir = scratch(t, 'harness');
  const dist = join(dir, 'dist');
  for (const [file, body] of [['db/index.js', 'module.exports = { DatabaseConnection: { openShared() {} } };'],
    ['db/queries.js', 'module.exports = { QueryBuilder: class {} };'], ['shared/config.js', 'module.exports = { normalizeOrigin: x => x };']]) {
    mkdirSync(join(dist, file, '..'), { recursive: true });
    writeFileSync(join(dist, file), body);
  }
  const cli = join(dir, 'codegraph');
  writeFileSync(cli, '#!/bin/sh\nexit 97\n');
  chmodSync(cli, 0o755);
  // From only: the seal part checks the first pin. A pair: the graph part checks both, then asks Git
  // to verify the second one, which is where this fake fixture stops it.
  const part = to ? ['--part', 'graph', '--to', to, '--scenario', join(dir, 'not-read.json'), '--stock-cli', cli] : ['--part', 'seal'];
  const reached = new Error('the pin check accepted the pair');
  const argv = process.argv;
  const sqliteTmp = process.env.SQLITE_TMPDIR;
  process.argv = [...argv.slice(0, 2), '--cli', cli, '--dist', dist, '--scratch', dir, '--fixture', 'full',
    '--repo', join(dir, 'not-opened'), '--from', from, ...part];
  try {
    await runHarness({
      isolatedEnv: () => ({}),
      fixture: () => ({ checkout: join(dir, 'checkout'), repo, source: join(dir, 'source'), commit: from,
        git: () => { throw reached; } }),
      configure: () => { throw reached; },
    });
    return 'no error';
  } catch (error) {
    return error === reached ? 'accepted' : error;
  } finally {
    process.argv = argv;
    if (sqliteTmp === undefined) delete process.env.SQLITE_TMPDIR;
    else process.env.SQLITE_TMPDIR = sqliteTmp;
  }
}

test('the harness refuses an unpinned Agent Infrastructure fixture with the typed UNKNOWN', async (t) => {
  withEnv(t, undefined);
  const sample = generated(scratch(t, 'harness-unpinned'));
  const result = await pinCheck(t, { repo: agentInfra, from: sample.from });
  assert.notEqual(result, 'accepted');
  assert(typedUnknown(result));
});

test('the harness accepts the loaded Agent Infrastructure pair and only that pair', async (t) => {
  const sample = generated(scratch(t, 'harness-loaded'));
  withEnv(t, pinsFile(scratch(t, 'harness-file'), { [agentInfra]: sample.entry }));
  assert.equal(await pinCheck(t, { repo: agentInfra, from: sample.from }), 'accepted');
  assert.equal(await pinCheck(t, { repo: agentInfra, from: sample.from, to: sample.to }), 'accepted');
  for (const [from, to] of [[commit(), undefined], [sample.from, commit()], [sample.to, sample.from]]) {
    const refused = await pinCheck(t, { repo: agentInfra, from, to });
    assert.match(refused?.message ?? '', /UNKNOWN: checkout is not one of the full pinned repository pairs/);
  }
});

test('the harness pin check for Legion is unchanged with and without private pins', async (t) => {
  const [from, to] = fixtures.pinned[legion];
  withEnv(t, undefined);
  assert.equal(await pinCheck(t, { repo: legion, from }), 'accepted');
  assert.equal(await pinCheck(t, { repo: legion, from, to }), 'accepted');
  assert.match((await pinCheck(t, { repo: legion, from: commit() }))?.message ?? '', /not one of the full pinned repository pairs/);
  assert.match((await pinCheck(t, { repo: legion, from, to: commit() }))?.message ?? '', /not one of the full pinned repository pairs/);
  const sample = generated(scratch(t, 'harness-legion'));
  withEnv(t, pinsFile(scratch(t, 'harness-legion-file'), { [agentInfra]: sample.entry }));
  assert.equal(await pinCheck(t, { repo: legion, from }), 'accepted');
  assert.equal(await pinCheck(t, { repo: legion, from, to }), 'accepted');
});

// INFRA-6812 lead decision D8: the codegraph rehearsal passes its public canary commit through the same pins file,
// keyed by its own repository, with "from" = "to" and no c-r9 sample manifest (it runs the seal part only).
const rehearsal = 'github.com/sjawhar/codegraph';

test('the loader admits a from and to entry for a repository public source does not pin, and no c-r9 sample from it', (t) => {
  const dir = scratch(t, 'rehearsal');
  const from = commit();
  const env = { [variable]: pinsFile(dir, { [rehearsal]: { from, to: from } }) };
  assert.deepEqual(fixtures.privatePins(env), { [rehearsal]: { from, to: from } });
  assert.deepEqual(fixtures.pinnedPair(rehearsal, env), [from, from]);
  // Asking that entry for a sample is the typed UNKNOWN, with no value in it.
  assert.throws(() => fixtures.sampleManifestEntry(rehearsal, {}, env), refusedWithout(from));
  // Agent Infrastructure still needs its whole entry: the same short entry is refused for it.
  assert.throws(() => fixtures.privatePins({ [variable]: pinsFile(dir, { [agentInfra]: { from, to: commit() } }, 'short.json') }),
    refusedWithout(from));
  // The short entry keeps the value checks; an entry that gives a manifest keeps the manifest checks.
  for (const [name, entry] of Object.entries({
    'from short': { from: from.slice(1), to: from },
    'to upper case': { from, to: from.toUpperCase() },
    'to missing': { from },
    'extra key': { from, to: from, note: from },
    'manifest not whole': { from, to: from, manifest: { base: from } },
  })) {
    assert.throws(() => fixtures.privatePins({ [variable]: pinsFile(dir, { [rehearsal]: entry }, `${name.replaceAll(' ', '-')}.json`) }),
      refusedWithout(from), name);
  }
});

test('the harness seal pin check admits the rehearsal commit from the pins file and only that repository and commit', async (t) => {
  const from = commit();
  withEnv(t, pinsFile(scratch(t, 'rehearsal-file'), { [rehearsal]: { from, to: from } }));
  assert.equal(await pinCheck(t, { repo: rehearsal, from }), 'accepted');
  for (const [repo, commitId] of [[rehearsal, commit()], ['github.com/example/codegraph', from]]) {
    assert.match((await pinCheck(t, { repo, from: commitId }))?.message ?? '', /not one of the full pinned repository pairs/);
  }
});
