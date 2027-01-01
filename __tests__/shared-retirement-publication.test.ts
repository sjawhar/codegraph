import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { scanDirectory } from '../src/extraction';
import { detectLanguage } from '../src/extraction/grammars';
import { NODE_RUNTIME_FLAGS, WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import { verifyOverlayContent } from '../src/shared/content-check';
import { initShared, syncShared } from '../src/shared/init';
import { readRetirementSnapshot, RETIREMENT_GIT_IGNORE_SCOPE_KEY } from '../src/shared/retirement-content';
import { overlayPath } from '../src/shared/store';

// Only the source test's ranking loader differs from the packaged CLI.
vi.mock('../src/db/fts-scorer', () => ({
  ...require('../dist/db/fts-scorer'),
  loadFtsScorer: (db: { enableLoadExtension(enabled: boolean): void }) => db.enableLoadExtension(false),
}));

const repo = 'github.com/example/retirement-publication';
const stamp = 'codegraph:oversize:5000000';
const revisionKey = 'shared_overlay_publication_revision';
const prefix = 'codegraph:retirement-text:v1\0';
const match = { contentCheck: 'match', mismatched: [], unreadable: [] };
const mpeg = Buffer.alloc(3008, 1);
for (let i = 0; i < mpeg.length; i += 188) mpeg[i] = 0x47;
const sparseTail = Buffer.from('*/\nexport const sparseWitness = 1;\n');
const splitPrefix = Buffer.from(`\ufeff/*${' '.repeat(128 * 1024 - 7)}`);
const splitTail = Buffer.from('\0*/\nexport const splitWitness = 1;\n');
const editWithRestoredMtime = `
import json, os, sys
filename, previous, replacement = sys.argv[1:]
before = os.stat(filename)
with open(filename, 'rb') as stream:
    original = stream.read()
updated = original.replace(previous.encode(), replacement.encode(), 1)
assert updated != original and len(updated) == len(original)
fd = os.open(filename, os.O_WRONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
try:
    assert os.pwrite(fd, updated, 0) == len(updated)
    os.fsync(fd)
finally:
    os.close(fd)
os.utime(filename, ns=(before.st_atime_ns, before.st_mtime_ns))
after = os.stat(filename)
print(json.dumps({'sameFile': (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns)
                             == (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns),
                  'ctimeChanged': before.st_ctime_ns != after.st_ctime_ns}))
`;

function digest(encoded: Buffer): string {
  return createHash('sha256').update(prefix).update(encoded).digest('hex');
}

function withDatabase<T>(file: string, read: (db: ReturnType<typeof createDatabase>['db']) => T): T {
  const { db } = createDatabase(file, { readOnly: true, mustExist: true });
  try { return read(db); } finally { db.close(); }
}

function graphRows(db: ReturnType<typeof createDatabase>['db']) {
  return ['files', 'nodes', 'edges', 'unresolved_refs'].map(table => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name)
      .filter(column => !['modified_at', 'indexed_at', 'updated_at'].includes(column) &&
        (column !== 'id' || table === 'nodes'));
    return db.prepare(`SELECT ${columns.join(', ')} FROM ${table}`).all().map(row => JSON.stringify(row)).sort();
  });
}

describe.runIf(process.platform === 'linux')('shared retirement publication', () => {
  let temp = '';
  let root: string;
  let base: string;
  let checkout: NonNullable<ReturnType<typeof sharedCheckout>>;

  beforeAll(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-retirement-publication-'));
    root = path.join(temp, 'checkout');
    const store = path.join(temp, 'store');
    const config = path.join(temp, 'shared.json');
    fs.mkdirSync(root);
    vi.stubEnv('CODEGRAPH_SHARED_CONFIG', config);
    vi.stubEnv('CODEGRAPH_SHARED_DIR', undefined);
    vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
    fs.writeFileSync(config, JSON.stringify({ store, repositories: [{ repo, defaultBranch: 'main', sourceClone: root }] }));
    fs.writeFileSync(path.join(root, 'stamp.ts'), stamp);
    fs.writeFileSync(path.join(root, 'oversize.ts'), '');
    fs.truncateSync(path.join(root, 'oversize.ts'), 5_000_000);
    fs.writeFileSync(path.join(root, 'video.ts'), mpeg);
    fs.writeFileSync(path.join(root, 'zeros.ts'), '/* first\0\0second */\nexport function zeroWitness() {}\n');
    fs.writeFileSync(path.join(root, 'invalid.ts'), Buffer.concat([
      Buffer.from('\ufeff/*'), Buffer.from([0x80]), Buffer.from('*/\nexport function invalidWitness() {}\n'),
    ]));
    fs.writeFileSync(path.join(root, 'split.ts'), Buffer.concat([splitPrefix, Buffer.from([0xf0, 0x9f]), splitTail]));
    const sparse = fs.openSync(path.join(root, 'sparse.ts'), 'w');
    try {
      fs.writeSync(sparse, '/*');
      fs.writeSync(sparse, sparseTail, 0, sparseTail.length, 8194);
    } finally { fs.closeSync(sparse); }
    fs.writeFileSync(path.join(root, 'utf16.ts'), Buffer.from('\ufeff/* UTF-16 */\n', 'utf16le'));
    fs.writeFileSync(path.join(root, 'target.h'), 'class HeaderWitness { public: int method(); };\n');
    fs.writeFileSync(path.join(root, 'flow.js'), '// @flow\nexport function flowWitness(x: number): number { return x; }\n');
    fs.writeFileSync(path.join(root, 'pascal.inc'), '{$DEFINE RETIREMENT_WITNESS}\n');
    fs.writeFileSync(path.join(root, 'codegraph.json'), '{"extensions":{".custom":"typescript"}}');
    fs.writeFileSync(path.join(root, 'override.custom'), 'export const overrideWitness = "escaped\\0";\n');
    fs.writeFileSync(path.join(root, 'target.ts'), 'export function retireTarget() { return 1; }\n');
    fs.writeFileSync(path.join(root, 'target.test.ts'), 'import { retireTarget } from "./target";\nexport function retireTest() { return retireTarget(); }\n');
    fs.writeFileSync(path.join(root, 'duplicate-a.ts'), 'export function retireDuplicate() { return 1; }\n');
    fs.writeFileSync(path.join(root, 'duplicate-b.ts'), '\nexport function retireDuplicate() { return 2; }\n');
    fs.symlinkSync('target.ts', path.join(root, 'alias.ts'));
    git(root, ['init', '-q', '--initial-branch=main']);
    git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
    git(root, ['add', '.']);
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
    const { generation } = await buildBase(repo);
    base = path.join(store, repo, 'bases', generation, 'codegraph.db');
    const configured = sharedCheckout(root);
    if (!configured) throw new Error('Missing shared retirement test fixture');
    checkout = configured;
  });

  beforeEach(async () => {
    if (fs.statfsSync(root).type !== 0xef53) return;
    // The native verifier refuses reads in the file's ctime tick. Fixtures
    // restored by the previous case must be old enough for a positive control.
    const latest = Math.max(...fs.readdirSync(root, { withFileTypes: true })
      .filter(file => file.isFile())
      .map(file => fs.statSync(path.join(root, file.name)).ctimeMs));
    const waitMs = Math.ceil(latest + 1100 - Date.now());
    if (waitMs > 0) await delay(waitMs);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
  });

  function status() {
    const opened = CodeGraph.openShared(checkout);
    expect(opened.status.state).toBe('ready');
    if (!opened.graph) throw new Error('Missing shared graph');
    return opened;
  }

  function runNative(
    authorized: string, preload?: string, requestRoot = root, env?: NodeJS.ProcessEnv, fields: Record<string, unknown> = {},
  ) {
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    // The ext4 fixture is this caller's own native view unless a test names another route.
    const request = JSON.stringify({ checkout: requestRoot, directory: '.codegraph', budgetMS: 30_000, route: 'microvm', ...fields });
    const fd = fs.openSync(authorized, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      const result = spawnSync(process.execPath, [
        ...WASM_RUNTIME_FLAGS, ...(preload ? ['--require', preload] : []), cli, 'retirement-verifier', '--native-root-fd', '3',
      ], {
        cwd: requestRoot, encoding: 'utf8', input: `${request}\n`, stdio: ['pipe', 'pipe', 'pipe', fd], timeout: 40_000,
        env: { ...process.env, CODEGRAPH_TELEMETRY: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ...env },
      });
      expect(result.error).toBeUndefined();
      return result;
    } finally { fs.closeSync(fd); }
  }

  function nativeStatus(authorized: string, preload?: string, requestRoot = root, fields: Record<string, unknown> = {}) {
    const result = runNative(authorized, preload, requestRoot, undefined, fields);
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  }

  async function withGitPolicy<T>(env: NodeJS.ProcessEnv, action: () => Promise<T>) {
    const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    const apply = (values: NodeJS.ProcessEnv) => {
      for (const [key, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    };
    apply(env);
    try { return await action(); }
    finally { apply(previous); }
  }

  function publishWithGitPolicy(env: NodeJS.ProcessEnv) {
    return withGitPolicy(env, () => initShared(checkout, { force: true }));
  }

  it('refuses remote URLs reached through an inactive Git hasconfig include', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout);
    const pod = fs.mkdtempSync(path.join(temp, 'invalid-pod-policy-'));
    const config = path.join(pod, 'config');
    const inactive = path.join(pod, 'inactive');
    fs.writeFileSync(config, '[includeIf "hasconfig:remote.*.url:https://unmatched.example/**"]\n path = inactive\n');
    fs.writeFileSync(inactive, '[include]\n path = nested\n');
    const nested = path.join(pod, 'nested');
    fs.writeFileSync(nested, '# This does not change effective Git settings\n');
    const env = { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
    expect(JSON.parse(runNative(root, undefined, root, env).stdout)).toMatchObject(match);
    fs.appendFileSync(nested, '[remote "other"]\n url = https://example.com/not-allowed\n');
    const ordinary = spawnSync('/usr/bin/git', ['ls-files', '--others'], {
      cwd: root, env: { ...process.env, ...env }, encoding: 'utf8',
    });
    expect(ordinary.status, ordinary.stderr).toBe(128);
    expect(ordinary.stderr).toContain('remote URLs cannot be configured');
    const native = runNative(root, undefined, root, env);
    expect(JSON.parse(native.stdout), native.stderr).toMatchObject({ contentCheck: 'unknown' });
  }, 120_000);

  it('refuses empty fetch URLs even in nonordinary remote subsections', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout);
    expect(nativeStatus(root)).toMatchObject(match);
    const config = path.join(root, '.git/config');
    const before = fs.readFileSync(config);
    try {
      for (const name of ['odd\u2028name', '']) {
        fs.writeFileSync(config, before);
        fs.appendFileSync(config, `[remote "${name}"]\n url =\n`);
        expect(git(root, ['config', '--null', '--list'])).toContain(`remote.${name}.url\n\0`);
        const native = runNative(root);
        expect(JSON.parse(native.stdout), native.stderr).toMatchObject({ contentCheck: 'unknown' });
        expect(native.stderr).toContain('Empty Git remote URL');
      }
    } finally { fs.writeFileSync(config, before); }
  }, 120_000);

  it('uses the configured origin fallback after the longest Git URL rewrite', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout, { force: true });
    const config = path.join(root, '.git/config');
    const savedConfig = fs.readFileSync(config);
    const list = process.env.CODEGRAPH_SHARED_CONFIG!;
    const savedList = fs.readFileSync(list);
    const settings = JSON.parse(savedList.toString('utf8'));
    const other = 'github.com/example/publication';
    const url = `https://${repo}.git`;
    const longer = 'https://example.test/owner/odd\u2028name.git';
    settings.repositories.push({ repo: other, defaultBranch: 'main' });
    fs.writeFileSync(list, JSON.stringify(settings));
    try {
      git(root, ['config', '--add', 'url.https://github.com/example/.insteadOf', 'https://github.com/example/retirement-']);
      expect(git(root, ['remote', 'get-url', 'origin']).trimEnd()).toBe(`https://${other}.git`);
      git(root, ['config', '--add', `url.${longer}.insteadOf`, url]);
      expect(git(root, ['remote', 'get-url', 'origin']).trimEnd()).toBe(longer);
      expect(sharedCheckout(root)?.repository.repo).toBe(repo);
      expect(nativeStatus(root)).toMatchObject({ ...match, repo });
    } finally {
      fs.writeFileSync(config, savedConfig);
      fs.writeFileSync(list, savedList);
    }
  }, 120_000);

  it('refuses a verifier-only Git ignore that hides a source added after publication', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout);
    const xdg = fs.mkdtempSync(path.join(temp, 'verifier-only-policy-'));
    const subject = 'verifier-only-ignore.ts';
    const added = path.join(root, subject);
    fs.mkdirSync(path.join(xdg, 'git'));
    fs.writeFileSync(path.join(xdg, 'git/ignore'), `${subject}\n`);
    fs.writeFileSync(added, 'export const addedAfterPublish = true;\n');
    try {
      expect(git(root, ['ls-files', '--others', '--exclude-standard'])).toContain(subject);
      expect(nativeStatus(root)).toMatchObject({ contentCheck: 'mismatch', mismatched: [subject] });
      const native = runNative(root, undefined, root, { XDG_CONFIG_HOME: xdg });
      expect(JSON.parse(native.stdout), native.stderr).toMatchObject({ contentCheck: 'unknown', unreadable: ['.'] });
    } finally { fs.unlinkSync(added); }
  }, 120_000);

  it.for(['\ufeff!7.ts', '![[:digit:]].ts'])('sees a source restored by Git ignore negation %j', async (rule, ctx) => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    const xdg = fs.mkdtempSync(path.join(temp, 'wildmatch-policy-'));
    const gitignore = path.join(root, '.gitignore');
    const oldGitignore = fs.existsSync(gitignore) ? fs.readFileSync(gitignore) : undefined;
    const added = path.join(root, '7.ts');
    const env = { XDG_CONFIG_HOME: xdg, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    fs.mkdirSync(path.join(xdg, 'git'));
    fs.writeFileSync(path.join(xdg, 'git/ignore'), '7.ts\n');
    await publishWithGitPolicy(env);
    fs.writeFileSync(gitignore, `${rule}\n`);
    fs.writeFileSync(added, 'export const restoredByGitNegation = true;\n');
    try {
      const listed = execFileSync('/usr/bin/git', ['ls-files', '--others', '--exclude-standard'], {
        cwd: root, env: { ...process.env, ...env }, encoding: 'utf8',
      });
      expect(listed.split('\n')).toContain('7.ts');
      const native = runNative(root, undefined, root, env);
      expect(JSON.parse(native.stdout), native.stderr).toMatchObject({
        contentCheck: 'mismatch', mismatched: ['7.ts'], unreadable: [],
      });
    } finally {
      fs.unlinkSync(added);
      if (oldGitignore === undefined) fs.unlinkSync(gitignore);
      else fs.writeFileSync(gitignore, oldGitignore);
      await initShared(checkout, { force: true });
    }
  }, 120_000);

  it.for([
    { rules: '*.gen.ts\n', localRules: '# Generated source exceptions\n!keep.gen.ts\n', added: 'keep.gen.ts' },
    { rules: '?.ts\n', localRules: '', added: 'é.ts' },
    { rules: '*.ignored.ts\n', localRules: '', added: ':(glob)literal.ts' },
  ])('keeps Git-visible $added in the native census', async ({ rules, localRules, added }, ctx) => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    const xdg = fs.mkdtempSync(path.join(temp, 'git-census-policy-'));
    const env = { XDG_CONFIG_HOME: xdg, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    fs.mkdirSync(path.join(xdg, 'git'));
    fs.writeFileSync(path.join(xdg, 'git/ignore'), rules);
    const local = path.join(root, '.git/info/exclude');
    const prior = fs.readFileSync(local);
    const source = path.join(root, added);
    try {
      await publishWithGitPolicy(env);
      const clean = runNative(root, undefined, root, env);
      expect(JSON.parse(clean.stdout), clean.stderr).toMatchObject(match);
      fs.writeFileSync(local, localRules);
      fs.writeFileSync(source, 'export const addedAfterPublication = true;\n');
      const gitListed = execFileSync('/usr/bin/git', ['ls-files', '--others', '--exclude-standard', '-z'], {
        cwd: root, env: { ...process.env, ...env }, encoding: 'utf8',
      });
      expect(gitListed.split('\0')).toContain(added);
      const native = runNative(root, undefined, root, env);
      expect(JSON.parse(native.stdout), native.stderr).toMatchObject({
        contentCheck: 'mismatch', mismatched: [added], unreadable: [],
      });
    } finally {
      fs.rmSync(source, { force: true });
      fs.writeFileSync(local, prior);
      await initShared(checkout, { force: true });
    }
  }, 120_000);

  it('refuses a Git-visible nested repo behind the root project ignore filter', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout, { force: true });
    const nested = path.join(root, 'nested');
    const rootIgnore = path.join(root, '.gitignore');
    const infoIgnore = path.join(root, '.git/info/exclude');
    const beforeRoot = fs.existsSync(rootIgnore) ? fs.readFileSync(rootIgnore) : undefined;
    const beforeInfo = fs.readFileSync(infoIgnore);
    try {
      fs.writeFileSync(rootIgnore, '!/nested/\n');
      fs.writeFileSync(infoIgnore, '/nested/\n');
      expect(nativeStatus(root)).toMatchObject(match);
      fs.mkdirSync(nested);
      fs.writeFileSync(path.join(nested, 'added.ts'), 'export const addedInNestedRepo = true;\n');
      git(nested, ['init', '-q']);
      git(nested, ['add', 'added.ts']);
      git(nested, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
      expect(git(root, ['ls-files', '-z', '--others', '--exclude-standard']).split('\0')).toContain('nested/');
      expect(scanDirectory(root)).toContain('nested/added.ts');
      const refused = runNative(root);
      expect(JSON.parse(refused.stdout), refused.stderr).toMatchObject({ contentCheck: 'unknown' });
    } finally {
      fs.rmSync(nested, { recursive: true, force: true });
      if (beforeRoot === undefined) fs.rmSync(rootIgnore, { force: true });
      else fs.writeFileSync(rootIgnore, beforeRoot);
      fs.writeFileSync(infoIgnore, beforeInfo);
    }
  }, 120_000);

  it('keeps source files with names reserved only for CodeGraph directories', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout, { force: true });
    const subject = '.codegraph-fixture.ts';
    const filename = path.join(root, subject);
    const directory = path.join(root, '.codegraph-fixture');
    expect(nativeStatus(root)).toMatchObject(match);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'metadata.ts'), 'export const ignoredMetadata = true;\n');
    try {
      expect(nativeStatus(root)).toMatchObject(match);
      fs.writeFileSync(filename, 'export const visibleSource = true;\n');
      expect(scanDirectory(root)).toContain(subject);
      const native = runNative(root);
      expect(JSON.parse(native.stdout), native.stderr).toMatchObject({ contentCheck: 'mismatch', mismatched: [subject] });
      await syncShared(checkout);
      const opened = status();
      try { expect(opened.graph!.getNodesInFile(subject).map(node => node.name)).toContain('visibleSource'); }
      finally { opened.graph?.close(); }
    } finally {
      fs.rmSync(filename, { force: true });
      fs.rmSync(directory, { recursive: true, force: true });
      await initShared(checkout, { force: true });
    }
  }, 120_000);

  it('republishes the external Git ignore scope when only its bytes change', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    const xdg = fs.mkdtempSync(path.join(temp, 'ignore-only-sync-'));
    const env = { XDG_CONFIG_HOME: xdg, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const rules = path.join(xdg, 'git/ignore');
    fs.mkdirSync(path.dirname(rules));
    fs.writeFileSync(rules, '# Before the policy-only edit\n');
    const verify = () => {
      const native = runNative(root, undefined, root, env);
      return JSON.parse(native.stdout);
    };
    try {
      await publishWithGitPolicy(env);
      const before = verify();
      expect(before).toMatchObject(match);
      expect(before.publicationRevision).toEqual(expect.any(Number));
      fs.writeFileSync(rules, '# Only the external ignore bytes changed\n');
      expect(verify()).toMatchObject({ contentCheck: 'unknown', publicationRevision: before.publicationRevision });
      await withGitPolicy(env, () => syncShared(checkout));
      const after = verify();
      expect(after).toMatchObject(match);
      expect(after.publicationRevision).toBeGreaterThan(before.publicationRevision);
    } finally { await initShared(checkout, { force: true }); }
  }, 120_000);

  it('refuses Git include conditions containing literal control characters', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout);
    const pod = fs.mkdtempSync(path.join(temp, 'control-character-policy-'));
    const config = path.join(pod, 'config');
    fs.writeFileSync(config, '[includeIf "hasconfig:remote.*.url:https://unmatched.example/a\tb"]\n path = included\n');
    fs.writeFileSync(path.join(pod, 'included'), '# No effective settings\n');
    const rows = execFileSync('/usr/bin/git', ['config', '--file', config, '--no-includes', '--null', '--list'], {
      cwd: root, encoding: 'utf8',
    });
    expect(rows).toContain('a\tb.path\n');
    const native = runNative(root, undefined, root, { GIT_CONFIG_GLOBAL: config });
    expect(JSON.parse(native.stdout), native.stderr).toMatchObject({ contentCheck: 'unknown' });
  }, 120_000);

  it('does not read an external include selected by checkout Git config', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout);
    const config = path.join(root, '.git/config');
    const before = fs.readFileSync(config);
    const outside = path.join(temp, 'outside-git-include');
    const log = path.join(temp, 'outside-git-include-read');
    const preload = path.join(temp, 'trace-include.cjs');
    fs.writeFileSync(outside, '[retirement]\n probe = external-policy\n', { mode: 0o600 });
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const open = fs.openSync;
fs.openSync = (...args) => {
  const fd = open(...args);
  if (fs.readlinkSync('/proc/self/fd/' + fd) === ${JSON.stringify(outside)}
      && (Number(args[1]) & 0o10000000) === 0) fs.appendFileSync(${JSON.stringify(log)}, 'read\\n');
  return fd;
};
`);
    const authorized = runNative(root, preload, root, { GIT_CONFIG_GLOBAL: outside });
    expect(JSON.parse(authorized.stdout), authorized.stderr).toMatchObject(match);
    expect(fs.readFileSync(log, 'utf8')).toContain('read');
    fs.unlinkSync(log);
    try {
      fs.appendFileSync(config, `[include]\n path = ${JSON.stringify(outside)}\n`);
      expect(git(root, ['config', '--includes', '--get', 'retirement.probe']).trim()).toBe('external-policy');
      const refused = runNative(root, preload);
      expect(JSON.parse(refused.stdout), refused.stderr).toMatchObject({ contentCheck: 'unknown' });
      expect(fs.existsSync(log)).toBe(false);
    } finally { fs.writeFileSync(config, before); }
  }, 120_000);

  it('disables a configured fsmonitor in Git ignore queries', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout);
    const config = path.join(root, '.git/config');
    const previousConfig = fs.readFileSync(config);
    const index = path.join(root, '.git/index');
    const previousIndex = fs.readFileSync(index);
    const policy = path.join(root, '.gitignore');
    const previousPolicy = fs.existsSync(policy) ? fs.readFileSync(policy) : undefined;
    const hook = path.join(temp, 'retirement-fsmonitor');
    const marker = `${hook}.calls`;
    const preload = path.join(temp, 'check-ignore-with-live-index.cjs');
    fs.writeFileSync(hook, '#!/bin/sh\nprintf "called\\n" >> "$0.calls"\nprintf "token\\000"\n', { mode: 0o700 });
    // Exercise the command-line monitor override with a populated index and
    // monitor config. The normal verifier also isolates both from check-ignore.
    fs.writeFileSync(preload, `
const cp = require('node:child_process');
const spawn = cp.spawnSync;
cp.spawnSync = (file, args, options) => args.includes('check-ignore')
  ? spawn(file, args.filter(arg => arg !== '--no-index'), { ...options, cwd: ${JSON.stringify(root)} })
  : spawn(file, args, options);
`);
    try {
      fs.appendFileSync(policy, '\nmonitor-ignored.ts\n');
      git(root, ['config', 'core.fsmonitor', hook]);
      git(root, ['update-index', '--fsmonitor']);
      fs.rmSync(marker, { force: true });
      const ordinary = spawnSync('/usr/bin/git', ['check-ignore', '--stdin', '-z'], {
        cwd: root, input: './monitor-ignored.ts\0', env: process.env, encoding: 'utf8',
      });
      expect(ordinary.status, ordinary.stderr).toBe(0);
      expect(fs.readFileSync(marker, 'utf8')).toBe('called\n');
      fs.unlinkSync(marker);
      for (const preloaded of [undefined, preload]) {
        const native = runNative(root, preloaded);
        expect(JSON.parse(native.stdout), native.stderr).toMatchObject(match);
        expect(fs.existsSync(marker)).toBe(false);
      }
    } finally {
      fs.writeFileSync(config, previousConfig);
      fs.writeFileSync(index, previousIndex);
      if (previousPolicy === undefined) fs.rmSync(policy, { force: true });
      else fs.writeFileSync(policy, previousPolicy);
    }
  }, 120_000);

  it('checks the type of codegraph.json before opening its payload', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout);
    const policy = path.join(root, 'codegraph.json');
    const original = fs.readFileSync(policy);
    const preload = path.join(temp, 'observe-policy-open.cjs');
    const opens = path.join(temp, 'policy-payload-open');
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    const sourceWitness = path.resolve(path.dirname(cli), '../shared/source-witness-linux.js');
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const native = require(${JSON.stringify(sourceWitness)});
const openAt = native.openScopeAt;
const open = fs.openSync;
const path = ${JSON.stringify(policy)};
const log = ${JSON.stringify(opens)};
native.openScopeAt = (dir, name, flags) => {
  if (name === 'codegraph.json' && (flags & native.O_PATH) === 0) fs.appendFileSync(log, 'direct\\n');
  return openAt(dir, name, flags);
};
fs.openSync = (name, ...args) => {
  if (typeof name === 'string' && /^\\/proc\\/self\\/fd\\/\\d+$/.test(name)) {
    if (fs.readlinkSync(name) === path) fs.appendFileSync(log, 'pinned\\n');
  }
  return open(name, ...args);
};
`);
    expect(nativeStatus(root, preload)).toMatchObject(match);
    expect(fs.readFileSync(opens, 'utf8')).toMatch(/^pinned\n(?:pinned\n)*$/);
    fs.unlinkSync(opens);
    fs.unlinkSync(policy);
    try {
      execFileSync('mkfifo', [policy]);
      expect(fs.lstatSync(policy).isFIFO()).toBe(true);
      expect(nativeStatus(root, preload)).toMatchObject({ contentCheck: 'unknown' });
      expect(fs.existsSync(opens)).toBe(false);
    } finally {
      fs.unlinkSync(policy);
      fs.writeFileSync(policy, original);
    }
  }, 120_000);

  it('applies the ordered pod Git includes and effective global ignore', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    const pod = fs.mkdtempSync(path.join(temp, 'pod-policy-'));
    const config = path.join(pod, 'actual-config');
    const included = path.join(pod, 'included-config');
    const ignored = path.join(root, 'pod-ignored.ts');
    const ignore = path.join(pod, 'rules');
    const defaultIgnore = path.join(pod, 'git/ignore');
    fs.mkdirSync(path.dirname(defaultIgnore));
    fs.symlinkSync('actual-config', path.join(pod, '.gitconfig'));
    fs.symlinkSync('../rules', defaultIgnore);
    fs.writeFileSync(config, `[core]\n excludesFile = /dev/null\n[include]\n path = included-config\n` +
      `[includeIf "hasconfig:remote.*.url:https://unmatched.example/**"]\n path = inactive-config\n`);
    fs.writeFileSync(path.join(pod, 'inactive-config'), '# No changes to effective settings\n');
    fs.writeFileSync(included, `[includeIf "hasconfig:remote.*.url:https://github.com/example/**"]\n path = active-config\n`);
    fs.writeFileSync(path.join(pod, 'active-config'), `[core]\n excludesFile = "${ignore}"\n`);
    fs.writeFileSync(ignore, 'pod-ignored.ts\n');
    fs.writeFileSync(ignored, 'export const podIgnored = 1;\n');
    const env = { HOME: pod, XDG_CONFIG_HOME: pod, GIT_CONFIG_GLOBAL: undefined, GIT_CONFIG_NOSYSTEM: '1' };
    try {
      expect(execFileSync('/usr/bin/git', ['check-ignore', 'pod-ignored.ts'], {
        cwd: root, env: { ...process.env, ...env, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8',
      }).trim()).toBe('pod-ignored.ts');
      await publishWithGitPolicy(env);
      const live = runNative(root, undefined, root, env);
      expect(live.status, live.stderr).toBe(0);
      expect(JSON.parse(live.stdout), live.stderr).toMatchObject(match);
      const defaultEnv = { ...env, GIT_CONFIG_GLOBAL: '/dev/null' };
      await publishWithGitPolicy(defaultEnv);
      const defaults = runNative(root, undefined, root, defaultEnv);
      expect(JSON.parse(defaults.stdout), defaults.stderr).toMatchObject(match);
      const overrideEnv = {
        ...env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.excludesFile', GIT_CONFIG_VALUE_0: '/dev/null',
      };
      fs.unlinkSync(ignored);
      await publishWithGitPolicy(overrideEnv);
      const overriddenClean = runNative(root, undefined, root, overrideEnv);
      expect(JSON.parse(overriddenClean.stdout), overriddenClean.stderr).toMatchObject(match);
      fs.writeFileSync(ignored, 'export const podIgnored = 1;\n');
      const overridden = runNative(root, undefined, root, overrideEnv);
      expect(JSON.parse(overridden.stdout), overridden.stderr).toMatchObject({
        contentCheck: 'mismatch', mismatched: ['pod-ignored.ts'], unreadable: [],
      });
      await publishWithGitPolicy(env);

      const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
      const native = path.resolve(path.dirname(cli), '../shared/retirement-native-check.js');
      const preload = path.join(pod, 'change-policy-at-release.cjs');
      fs.writeFileSync(preload, `
const fs = require('node:fs');
const native = require(${JSON.stringify(native)});
const verify = native.verifyNativeRetirementContent;
native.verifyNativeRetirementContent = (...args) => {
  const result = verify(...args);
  if (result.contentCheck === 'match') fs.appendFileSync(${JSON.stringify(ignore)}, '# Change the policy receipt, but not the paths\\n');
  return result;
};
`);
      const late = runNative(root, preload, root, env);
      expect(fs.readFileSync(ignore, 'utf8')).toContain('# Change the policy receipt');
      expect(JSON.parse(late.stdout), late.stderr).toMatchObject({ contentCheck: 'unknown', unreadable: ['.'] });

      fs.writeFileSync(ignore, '# A source previously excluded is now in the census\n');
      const changed = runNative(root, undefined, root, env);
      expect(JSON.parse(changed.stdout), changed.stderr).toMatchObject({ contentCheck: 'unknown', unreadable: ['.'] });
    } finally {
      fs.rmSync(ignored, { force: true });
      await initShared(checkout, { force: true });
    }
  }, 120_000);

  it('refuses unsafe pod policy files before opening their payload', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout);
    const pod = fs.mkdtempSync(path.join(temp, 'unsafe-pod-policy-'));
    const config = path.join(pod, 'gitconfig');
    const outside = path.join(pod, 'policy-target');
    const inside = path.join(root, '.git', 'policy-target');
    const preload = path.join(pod, 'trace-policy.cjs');
    const opens = path.join(pod, 'policy-opens');
    fs.writeFileSync(outside, '# Only the clean arm may read these bytes\n');
    fs.writeFileSync(inside, '# A fixed pod link cannot reach this checkout file\n');
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const open = fs.openSync;
fs.openSync = (...args) => {
  const fd = open(...args);
  const filename = fs.readlinkSync('/proc/self/fd/' + fd);
  if ([${JSON.stringify(outside)}, ${JSON.stringify(inside)}].includes(filename)
      && (Number(args[1]) & 0o10000000) === 0) {
    fs.appendFileSync(${JSON.stringify(opens)}, filename + '\\n');
  }
  return fd;
};
`);
    const env = { GIT_CONFIG_SYSTEM: config, GIT_CONFIG_NOSYSTEM: '0' };
    fs.symlinkSync(outside, config);
    try {
      const clean = runNative(root, preload, root, env);
      expect(JSON.parse(clean.stdout), clean.stderr).toMatchObject(match);
      expect(fs.readFileSync(opens, 'utf8').trim().split('\n')).toContain(outside);
      fs.unlinkSync(opens);
      fs.chmodSync(outside, 0o664);
      const writable = runNative(root, preload, root, env);
      expect(JSON.parse(writable.stdout), writable.stderr).toMatchObject({ contentCheck: 'unknown' });
      expect(fs.existsSync(opens)).toBe(false);
      expect(writable.stderr).toContain('Unsafe ownership or permissions on pod Git policy');
      fs.chmodSync(outside, 0o644);
      fs.unlinkSync(config);
      fs.symlinkSync(inside, config);
      const linked = runNative(root, preload, root, env);
      expect(JSON.parse(linked.stdout), linked.stderr).toMatchObject({ contentCheck: 'unknown' });
      expect(fs.existsSync(opens)).toBe(false);
      expect(linked.stderr).toContain('Pod Git policy enters the held checkout');
      fs.unlinkSync(config);
      fs.symlinkSync(`/proc/self/cwd/../${path.basename(pod)}/${path.basename(outside)}`, config);
      const magic = runNative(root, preload, root, env);
      expect(JSON.parse(magic.stdout), magic.stderr).toMatchObject({ contentCheck: 'unknown' });
      expect(fs.existsSync(opens)).toBe(false);
      expect(magic.stderr).toContain('Unqualified pod Git policy link');
      fs.unlinkSync(config);
      fs.writeFileSync(config, '[includeIf "hasconfig:remote.*.url:https://unmatched.example/**"]\n' +
        ' path = /proc/self/cwd/.git/policy-target\n');
      const conditional = runNative(root, preload, root, env);
      expect(JSON.parse(conditional.stdout), conditional.stderr).toMatchObject({ contentCheck: 'unknown' });
      expect(fs.existsSync(opens)).toBe(false);
    } finally { fs.unlinkSync(inside); }
  }, 120_000);

  it('requires a revision-bound ignore scope only for native retirement', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout, { force: true });
    const overlay = overlayPath(checkout);
    expect(nativeStatus(root)).toMatchObject(match);
    const { db } = createDatabase(overlay, { mustExist: true });
    try {
      const stale = db.prepare("UPDATE project_metadata SET value = '0:' || substr(value, instr(value, ':') + 1) WHERE key = ?");
      expect(stale.run(RETIREMENT_GIT_IGNORE_SCOPE_KEY).changes).toBe(1);
      expect(nativeStatus(root)).toMatchObject({ state: 'ready', contentCheck: 'unknown', unreadable: ['.'] });
      const removed = db.prepare('DELETE FROM project_metadata WHERE key = ?').run(RETIREMENT_GIT_IGNORE_SCOPE_KEY);
      expect(removed.changes).toBe(1);
      expect(nativeStatus(root)).toMatchObject({ state: 'ready', contentCheck: 'unknown', unreadable: ['.'] });
      const opened = status();
      try { expect(verifyOverlayContent(opened.graph!)).toMatchObject(match); }
      finally { opened.graph?.close(); }
    } finally {
      db.close();
      await initShared(checkout, { force: true });
    }
  }, 120_000);

  it('refuses retirement without fd 3 before payload opens or removals', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout);
    const overlay = overlayPath(checkout);
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    const sourceWitness = path.resolve(path.dirname(cli), '../shared/source-witness-linux.js');
    const log = path.join(temp, 'unauthorized-retirement-access');
    const preload = path.join(temp, 'trace-descriptor-admission.cjs');
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const sqlite = require('node:sqlite');
const native = require(${JSON.stringify(sourceWitness)});
const root = ${JSON.stringify(root)};
const log = event => fs.appendFileSync(${JSON.stringify(log)}, event + '\\n');
const tracked = filename => typeof filename === 'string' && (
  filename.startsWith(root + '/') || filename.startsWith('/proc/self/fd/') || filename === ${JSON.stringify(base)}
);
const open = fs.openSync;
fs.openSync = (name, flags, ...args) => {
  if (tracked(name) && (Number(flags) & (native.O_PATH | fs.constants.O_DIRECTORY)) === 0) log('open ' + name);
  return open(name, flags, ...args);
};
for (const method of ['openScopeAt', 'openSourceAt']) {
  const original = native[method];
  native[method] = (dir, name, flags) => {
    if ((flags & (native.O_PATH | fs.constants.O_DIRECTORY)) === 0) log('open ' + name);
    return original(dir, name, flags);
  };
}
sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
  constructor(name, ...args) {
    log('sqlite ' + name);
    super(name, ...args);
  }
};
for (const method of ['unlinkSync', 'rmSync']) {
  const original = fs[method];
  fs[method] = (name, ...args) => {
    log(method + ' ' + name);
    return original(name, ...args);
  };
}
`);
    const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      const verify = (flags: string[], inherited: (number | 'ignore')[]) => {
        const result = spawnSync(process.execPath, [
          ...WASM_RUNTIME_FLAGS, '--require', preload, cli, 'retirement-verifier', ...flags,
        ], {
          cwd: root, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe', ...inherited], timeout: 40_000,
          input: JSON.stringify({ checkout: root, directory: '.codegraph', budgetMS: 30_000, route: 'microvm' }) + '\n',
          env: { ...process.env, CODEGRAPH_TELEMETRY: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
        });
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
        return JSON.parse(result.stdout);
      };
      expect(verify(['--native-root-fd', '3'], [fd])).toMatchObject(match);
      const observed = fs.readFileSync(log, 'utf8');
      expect(observed).toContain('open /proc/self/fd/');
      expect(observed).toContain('sqlite ');
      expect(observed).toContain('rmSync ');
      fs.unlinkSync(log);
      const before = fs.lstatSync(overlay, { bigint: true });
      for (const [flags, inherited] of [
        [[], ['ignore']], [[], [fd]], [['--native-root-fd', '3'], ['ignore']], [['--native-root-fd', '4'], ['ignore', fd]],
      ] as Array<[string[], (number | 'ignore')[]]>) {
        expect(verify(flags, inherited)).toMatchObject({ mode: 'unknown', contentCheck: 'unknown' });
        expect(fs.existsSync(log)).toBe(false);
      }
      const after = fs.lstatSync(overlay, { bigint: true });
      expect([after.ino, after.ctimeNs]).toEqual([before.ino, before.ctimeNs]);
    } finally { fs.closeSync(fd); }
  }, 120_000);

  it('serves the owner’s native retirement command using its inherited checkout directory', async ctx => {
    await initShared(checkout);
    expect(nativeStatus(temp)).toMatchObject({ contentCheck: 'unknown', mode: 'unknown' });
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    const old = nativeStatus(root);
    expect(old).toMatchObject({
      ...match, mode: 'shared', state: 'ready', publicationRevision: expect.any(Number),
    });
    const { count } = withDatabase(base, db => db.prepare('SELECT COUNT(*) AS count FROM retirement_content').get());
    expect(count).toBeGreaterThan(0);
    expect(old.verificationStats).toEqual({ finalPathStats: count });
    const target = path.join(root, 'target.ts');
    const original = fs.readFileSync(target);
    try {
      fs.writeFileSync(target, original.toString().replace('return 1', 'return 2'));
      expect(nativeStatus(root)).toMatchObject({
        contentCheck: 'mismatch', mismatched: ['alias.ts', 'target.ts'], unreadable: [],
        publicationRevision: old.publicationRevision,
      });
    } finally { fs.writeFileSync(target, original); }
  }, 120_000);

  it('rechecks withdrawal after final native source validation and releases the lease', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout);
    const generationDir = path.dirname(base);
    const lease = path.join(generationDir, 'lease');
    const probeLease = () => spawnSync('flock', ['-n', '-x', '-E', '72', lease, 'true']).status;
    expect(probeLease()).toBe(0);
    expect(nativeStatus(root)).toMatchObject(match);
    expect(probeLease()).toBe(0);
    const tombstone = path.join(checkout.repoDir, 'withdrawn', path.basename(generationDir));
    fs.mkdirSync(path.dirname(tombstone), { recursive: true });
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    const verifier = path.resolve(path.dirname(cli), '../shared/retirement-native-check.js');
    const preload = path.join(temp, 'withdraw-during-validation.cjs');
    const receipt = path.join(temp, 'withdraw-during-validation.json');
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const native = require(${JSON.stringify(verifier)});
const verify = native.verifyNativeRetirementContent;
native.verifyNativeRetirementContent = (...args) => {
  const result = verify(...args);
  const validate = result.validate;
  if (validate) result.validate = () => {
    const held = spawnSync('flock', ['-n', '-x', '-E', '72', ${JSON.stringify(lease)}, 'true']).status;
    fs.writeFileSync(${JSON.stringify(tombstone)}, '');
    const checked = validate();
    fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ held, ...checked }));
    return checked;
  };
  return result;
};
`);
    try {
      const result = runNative(root, preload);
      const observed = JSON.parse(fs.readFileSync(receipt, 'utf8'));
      expect(observed).toMatchObject({ held: 72, unreadable: [] });
      expect(observed.pathStats).toBeGreaterThan(0);
      expect(probeLease()).toBe(0);
      expect(result.stdout).toBe('');
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('base-withdrawn');
    } finally { fs.rmSync(tombstone, { force: true }); }
  }, 120_000);

  it('keeps native reads inside the inherited checkout when another tree takes its path', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout);
    expect(nativeStatus(root)).toMatchObject(match);
    const replacement = path.join(temp, 'replacement');
    const parked = path.join(temp, 'held-checkout');
    fs.cpSync(root, replacement, {
      recursive: true, verbatimSymlinks: true,
      filter: filename => filename !== path.join(root, '.codegraph'),
    });
    await delay(1100);
    const original = fs.statSync(path.join(root, 'stamp.ts'), { bigint: true });
    const other = fs.statSync(path.join(replacement, 'stamp.ts'), { bigint: true });
    expect(other.dev).toBe(original.dev);
    expect(other.ino).not.toBe(original.ino);
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    const engine = path.resolve(path.dirname(cli), '../index.js');
    const sourceWitness = path.resolve(path.dirname(cli), '../shared/source-witness-linux.js');
    const preload = path.join(temp, 'swap-native-root.cjs');
    const receipt = path.join(temp, 'swap-native-root.json');
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const CodeGraph = require(${JSON.stringify(engine)}).default;
const native = require(${JSON.stringify(sourceWitness)});
const open = CodeGraph.openShared;
const observe = native.readWithSourceWitness;
const visible = ${JSON.stringify(root)};
let swapped = false;
const replacementReads = [];
CodeGraph.openShared = function (...args) {
  const result = open.apply(this, args);
  if (result.graph && !swapped) {
    fs.renameSync(visible, ${JSON.stringify(parked)});
    fs.renameSync(${JSON.stringify(replacement)}, visible);
    swapped = true;
  }
  return result;
};
native.readWithSourceWitness = (fd, read) => observe(fd, () => {
  const filename = fs.readlinkSync('/proc/self/fd/' + fd);
  if (swapped && filename.startsWith(visible + '/')) replacementReads.push(filename);
  return read();
});
process.once('exit', () => fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ swapped, replacementReads })));
`);
    try {
      const result = runNative(root, preload);
      const observed = JSON.parse(fs.readFileSync(receipt, 'utf8'));
      expect(observed.swapped).toBe(true);
      expect(fs.statSync(path.join(root, 'stamp.ts'), { bigint: true }).ino).toBe(other.ino);
      expect(observed.replacementReads).toEqual([]);
      if (result.stdout !== '') expect(JSON.parse(result.stdout).contentCheck).not.toBe('match');
    } finally {
      if (fs.existsSync(parked)) {
        fs.renameSync(root, replacement);
        fs.renameSync(parked, root);
      }
    }
  }, 120_000);

  it('refuses an external ignore policy before reading any of its bytes', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout);
    const ignore = path.join(root, '.gitignore');
    const outside = path.join(temp, 'outside-dot-gitignore');
    const preload = path.join(temp, 'outside-dot-gitignore.cjs');
    const reads = path.join(temp, 'outside-dot-gitignore-reads');
    fs.writeFileSync(outside, '# Discardable policy sentinel\n');
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const read = fs.readFileSync;
fs.readFileSync = (input, ...args) => {
  if (typeof input === 'number' && fs.readlinkSync('/proc/self/fd/' + input) === ${JSON.stringify(outside)}) {
    fs.appendFileSync(${JSON.stringify(reads)}, 'read\\n');
  }
  return read(input, ...args);
};
require('node:module').syncBuiltinESMExports();
`);
    expect(nativeStatus(root, preload)).toMatchObject(match);
    expect(fs.existsSync(reads)).toBe(false);
    fs.symlinkSync(outside, ignore);
    try {
      const response = nativeStatus(root, preload);
      expect(fs.existsSync(reads), 'the verifier read a file outside the inherited directory').toBe(false);
      expect(response.contentCheck).toBe('unknown');
    } finally { fs.unlinkSync(ignore); }
  }, 60_000);

  it('refuses an oversized alias outside the checkout without opening its payload', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout);
    expect(nativeStatus(root).contentCheck).toBe('match');
    const local = path.join(root, 'oversize.ts');
    const outside = path.join(temp, 'outside-oversize.ts');
    const preload = path.join(temp, 'outside-oversize.cjs');
    const attempts = path.join(temp, 'outside-oversize-opens.log');
    const metadata = path.join(temp, 'outside-oversize-metadata.log');
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    const sourceWitness = path.resolve(path.dirname(cli), '../shared/source-witness-linux.js');
    fs.writeFileSync(outside, '');
    fs.truncateSync(outside, fs.statSync(local).size);
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const native = require(${JSON.stringify(sourceWitness)});
const open = native.openSourceAt;
native.openSourceAt = (rootFd, name, flags) => {
  if (name === 'oversize.ts') {
    if ((flags & native.O_PATH) === 0) {
      fs.appendFileSync(${JSON.stringify(attempts)}, 'opened\\n');
      throw new Error('The oversized payload was opened');
    }
    fs.appendFileSync(${JSON.stringify(metadata)}, 'metadata\\n');
  }
  return open(rootFd, name, flags);
};
`);
    expect(nativeStatus(root, preload)).toMatchObject(match);
    expect(fs.readFileSync(metadata, 'utf8')).toBe('metadata\nmetadata\n');
    expect(fs.existsSync(attempts)).toBe(false);
    fs.renameSync(local, `${local}.held`);
    try {
      fs.symlinkSync(outside, local);
      const linked = nativeStatus(root, preload, root, { route: 'native-runc', roleMounts: [] });
      expect(linked).toMatchObject({
        contentCheck: 'sandbox-required', sandboxOnly: ['oversize.ts'], unreadable: [], route: 'native-runc',
      });
      expect(linked.records.length).toBeGreaterThan(0);
      expect(linked.records.map((record: { path: string }) => record.path)).not.toContain('oversize.ts');
      expect(fs.existsSync(attempts)).toBe(false);
    } finally {
      fs.unlinkSync(local);
      fs.renameSync(`${local}.held`, local);
    }
  }, 60_000);

  it('never opens the payload of an oversized replacement after source metadata was observed', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout);
    const file = path.join(root, 'target.ts');
    const saved = `${file}.held`;
    const replaced = path.join(temp, 'oversize-replacement');
    const opens = path.join(temp, 'oversize-replacement-opens');
    const preload = path.join(temp, 'oversize-replacement.cjs');
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    const sourceWitness = path.resolve(path.dirname(cli), '../shared/source-witness-linux.js');
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const native = require(${JSON.stringify(sourceWitness)});
const read = native.readWithSourceWitness;
for (const [module, method] of [[native, 'openSourceAt'], [fs, 'openSync']]) {
  const original = module[method];
  module[method] = (...args) => {
    const fd = original(...args);
    const flags = args[method === 'openSourceAt' ? 2 : 1];
    if ((flags & native.O_PATH) === 0 && fs.readlinkSync('/proc/self/fd/' + fd) === ${JSON.stringify(file)}
        && fs.fstatSync(fd).size === 5_000_000) {
      fs.appendFileSync(${JSON.stringify(opens)}, 'oversized replacement opened\\n');
    }
    return fd;
  };
}
native.readWithSourceWitness = (fd, callback) => {
  const answer = read(fd, callback);
  if (process.env.REPLACE_AFTER_INITIAL_CENSUS === '1' && !fs.existsSync(${JSON.stringify(replaced)})
      && fs.readlinkSync('/proc/self/fd/' + fd) === ${JSON.stringify(path.join(root, 'video.ts'))}) {
    fs.renameSync(${JSON.stringify(file)}, ${JSON.stringify(saved)});
    fs.writeFileSync(${JSON.stringify(file)}, '');
    fs.truncateSync(${JSON.stringify(file)}, 5_000_000);
    fs.writeFileSync(${JSON.stringify(replaced)}, 'oversized replacement installed\\n');
  }
  return answer;
};
require('node:module').syncBuiltinESMExports();
`);
    expect(nativeStatus(root, preload)).toMatchObject(match);
    process.env.REPLACE_AFTER_INITIAL_CENSUS = '1';
    try {
      const result = nativeStatus(root, preload);
      expect(fs.readFileSync(replaced, 'utf8')).toBe('oversized replacement installed\n');
      expect(fs.existsSync(opens), 'the verifier opened the oversized replacement for reading').toBe(false);
      expect(result.contentCheck).toBe('unknown');
    } finally {
      delete process.env.REPLACE_AFTER_INITIAL_CENSUS;
      if (fs.existsSync(saved)) fs.renameSync(saved, file);
    }
  }, 90_000);

  it('revalidates language when an excluded Shopify marker disappears during verification', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    const theme = path.join(temp, 'theme');
    const themeStore = path.join(temp, 'theme-store');
    const themeConfig = path.join(temp, 'theme-shared.json');
    const input = 'templates/index.json';
    const template = path.join(theme, input);
    const marker = path.join(theme, 'layout/theme.liquid');
    const preload = path.join(temp, 'shopify-marker.cjs');
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    fs.mkdirSync(path.dirname(template), { recursive: true });
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(template, '{"sections":{}}');
    fs.writeFileSync(marker, '{{ content_for_layout }}');
    fs.writeFileSync(path.join(theme, 'codegraph.json'), JSON.stringify({ extensions: { '.json': 'javascript' }, exclude: ['layout/'] }));
    fs.writeFileSync(themeConfig, JSON.stringify({ store: themeStore, repositories: [{ repo, defaultBranch: 'main', sourceClone: theme }] }));
    git(theme, ['init', '-q', '--initial-branch=main']);
    git(theme, ['remote', 'add', 'origin', `https://${repo}.git`]);
    git(theme, ['add', '.']);
    git(theme, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Theme']);
    const previousConfig = process.env.CODEGRAPH_SHARED_CONFIG;
    process.env.CODEGRAPH_SHARED_CONFIG = themeConfig;
    try {
      const { generation } = await buildBase(repo);
      await initShared(sharedCheckout(theme)!);
      withDatabase(path.join(themeStore, repo, 'bases', generation, 'codegraph.db'), db => {
        expect(db.prepare('SELECT language FROM files WHERE path = ?').get(input)).toEqual({ language: 'liquid' });
        expect(db.prepare("SELECT path FROM files WHERE path = 'layout/theme.liquid'").get()).toBeUndefined();
      });
      await delay(1100);
      const overrides = { '.json': 'javascript' } as const;
      expect(detectLanguage(input, undefined, overrides, theme)).toBe('liquid');
      expect(nativeStatus(theme, undefined, theme)).toMatchObject(match);
      fs.writeFileSync(preload, `
const fs = require('node:fs');
const native = require(${JSON.stringify(path.resolve(path.dirname(cli), '../shared/source-witness-linux.js'))});
const read = native.readWithSourceWitness;
native.readWithSourceWitness = (fd, callback) => {
  const answer = read(fd, callback);
  if (fs.readlinkSync('/proc/self/fd/' + fd) === ${JSON.stringify(template)}) {
    fs.unlinkSync(${JSON.stringify(marker)});
  }
  return answer;
};
`);
      const before = fs.statSync(template, { bigint: true });
      const result = nativeStatus(theme, preload, theme);
      const after = fs.statSync(template, { bigint: true });
      expect([after.ino, after.size, after.mtimeNs, after.ctimeNs]).toEqual([before.ino, before.size, before.mtimeNs, before.ctimeNs]);
      expect(detectLanguage(input, undefined, overrides, theme)).toBe('javascript');
      expect(result).toMatchObject({ contentCheck: 'mismatch', mismatched: [input], unreadable: [] });
    } finally {
      if (previousConfig === undefined) delete process.env.CODEGRAPH_SHARED_CONFIG;
      else process.env.CODEGRAPH_SHARED_CONFIG = previousConfig;
    }
  }, 120_000);

  it('rejects a same-size source edited after its lease closed and before a later read', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout);
    const original = nativeStatus(root);
    expect(original.contentCheck).toBe('match');
    const subject = path.join(root, 'stamp.ts');
    const later = path.join(root, 'zeros.ts');
    const preload = path.join(temp, 'late-source-edit.cjs');
    const receipt = path.join(temp, 'late-source-edit.json');
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const subject = ${JSON.stringify(subject)};
const later = ${JSON.stringify(later)};
const close = fs.closeSync;
let edit;
let laterObserved = false;
fs.closeSync = fd => {
  let filename;
  try {
    const flags = /^flags:\\s+([0-7]+)/m.exec(fs.readFileSync('/proc/self/fdinfo/' + fd, 'utf8'));
    if ((parseInt(flags[1], 8) & 0o10000000) === 0) filename = fs.readlinkSync('/proc/self/fd/' + fd);
  } catch {}
  close(fd);
  if (filename === subject && !edit) {
    edit = JSON.parse(execFileSync('python3', ['-c', ${JSON.stringify(editWithRestoredMtime)}, subject, '5000000', '5000001'],
      { encoding: 'utf8', timeout: 5000 }));
  } else if (edit && filename === later) {
    laterObserved = true;
  }
};
require('node:module').syncBuiltinESMExports();
process.once('exit', () => fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ edit, laterObserved })));
`);
    try {
      const result = nativeStatus(root, preload);
      expect(JSON.parse(fs.readFileSync(receipt, 'utf8'))).toEqual({
        edit: { sameFile: true, ctimeChanged: true }, laterObserved: true,
      });
      expect(nativeStatus(root)).toMatchObject({ contentCheck: 'mismatch', mismatched: ['stamp.ts'] });
      expect(result).toMatchObject({
        contentCheck: 'unknown', unreadable: ['stamp.ts'], verificationStats: original.verificationStats,
      });
    } finally {
      fs.writeFileSync(subject, stamp);
    }
  }, 120_000);

  it('rejects a source added under the observed policy after the first census', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout);
    expect(nativeStatus(root)).toMatchObject(match);
    const subject = path.join(root, 'stamp.ts');
    const added = path.join(root, 'late.custom');
    const preload = path.join(temp, 'late-source-add.cjs');
    const content = 'export const lateSource = 1;\n';
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const close = fs.closeSync;
let added = false;
fs.closeSync = fd => {
  let filename;
  try {
    const flags = /^flags:\\s+([0-7]+)/m.exec(fs.readFileSync('/proc/self/fdinfo/' + fd, 'utf8'));
    if ((parseInt(flags[1], 8) & 0o10000000) === 0) filename = fs.readlinkSync('/proc/self/fd/' + fd);
  } catch {}
  close(fd);
  if (filename === ${JSON.stringify(subject)} && !added) {
    fs.writeFileSync(${JSON.stringify(added)}, ${JSON.stringify(content)});
    added = true;
  }
};
require('node:module').syncBuiltinESMExports();
`);
    try {
      const result = nativeStatus(root, preload);
      expect(fs.readFileSync(added, 'utf8')).toBe(content);
      expect(nativeStatus(root)).toMatchObject({ contentCheck: 'mismatch', mismatched: ['late.custom'] });
      expect(result).toMatchObject({ contentCheck: 'unknown', unreadable: ['late.custom'] });
    } finally {
      fs.rmSync(added, { force: true });
    }
  }, 120_000);

  it('returns unknown for a source whose ctime falls in the read timestamp tick', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout);
    expect(nativeStatus(root).contentCheck).toBe('match');
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    const sourceWitness = path.resolve(path.dirname(cli), '../shared/source-witness-linux.js');
    const subject = path.join(root, 'stamp.ts');
    const preload = path.join(temp, 'racy-source.cjs');
    const receipt = path.join(temp, 'racy-source.log');
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const native = require(${JSON.stringify(sourceWitness)});
const observe = native.readWithSourceWitness;
native.readWithSourceWitness = (fd, read) => {
  const result = observe(fd, read);
  if (result.witness && fs.readlinkSync('/proc/self/fd/' + fd) === ${JSON.stringify(subject)}) {
    result.witness.startRealtimeNs = fs.fstatSync(fd, { bigint: true }).ctimeNs + 1n;
    fs.appendFileSync(${JSON.stringify(receipt)}, 'qualified racy read\\n');
  }
  return result;
};
`);
    const result = nativeStatus(root, preload);
    expect(fs.readFileSync(receipt, 'utf8')).toBe('qualified racy read\n');
    expect(result).toMatchObject({ contentCheck: 'unknown', unreadable: ['stamp.ts'] });
    expect(nativeStatus(root).contentCheck).toBe('match');
  }, 60_000);

  it('sync detects a same-size source edit with its original mtime after the legacy index is absent', async () => {
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    const run = (args: string[]) => spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, cli, ...args], {
      cwd: root, encoding: 'utf8', timeout: 20_000, env: { ...process.env, CODEGRAPH_TELEMETRY: '0' },
    });
    await initShared(checkout);
    expect(fs.existsSync(path.join(root, '.codegraph', 'codegraph.db'))).toBe(false);
    const target = path.join(root, 'target.ts');
    const original = fs.readFileSync(target);
    const before = run(['query', 'retireTarget', '--json']);
    expect(before.status, before.stderr).toBe(0);
    expect(before.stdout).toContain('"name": "retireTarget"');
    try {
      const edited = execFileSync('python3', ['-c', editWithRestoredMtime, target, 'retireTarget', 'retireEdited'], { encoding: 'utf8' });
      expect(JSON.parse(edited)).toEqual({ sameFile: true, ctimeChanged: true });
      const synced = run(['sync']);
      const current = run(['query', 'retireEdited', '--json']);
      if (synced.status === 0) {
        expect(current.status, current.stderr).toBe(0);
        expect(current.stdout).toContain('"name": "retireEdited"');
        const obsolete = run(['query', 'retireTarget', '--json']);
        expect(obsolete.status, obsolete.stderr).toBe(0);
        expect(obsolete.stdout).not.toContain('"name": "retireTarget"');
        if (fs.statfsSync(root).type === 0xef53) {
          const retired = nativeStatus(root);
          expect(retired).toMatchObject({ contentCheck: 'unknown' });
          expect(retired.differences).toBeGreaterThan(0);
        }
      } else {
        expect(synced.status, synced.stderr + synced.stdout).toBe(1);
        expect(run(['query', 'retireTarget', '--json'])).toMatchObject({ status: 1, stdout: '' });
      }
    } finally {
      fs.writeFileSync(target, original);
      await initShared(checkout, { force: true });
    }
  }, 90_000);

  it('keeps a nonzero retirement delta unknown when the extraction policy changes', async ctx => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout);
    expect(nativeStatus(root)).toMatchObject(match);
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    const added = path.join(root, 'new-retirement-delta.ts');
    const policy = path.join(root, 'codegraph.json');
    const original = fs.readFileSync(policy);
    try {
      fs.writeFileSync(added, 'export const newRetirementDelta = 1;\n');
      const synced = spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, cli, 'sync', '--quiet'], {
        cwd: root, encoding: 'utf8', timeout: 30_000, env: { ...process.env, CODEGRAPH_TELEMETRY: '0' },
      });
      expect(synced.status, synced.stderr).toBe(0);
      const live = nativeStatus(root);
      expect(live).toMatchObject({ state: 'ready', contentCheck: 'unknown' });
      expect(live.differences).toBeGreaterThan(0);
      fs.writeFileSync(policy, '{"extensions":{".custom":"javascript"}}');
      await delay(1100);
      expect(nativeStatus(root)).toMatchObject({
        state: 'ready', contentCheck: 'unknown', differences: live.differences,
      });
    } finally {
      fs.writeFileSync(policy, original);
      fs.rmSync(added, { force: true });
      await initShared(checkout, { force: true });
    }
  }, 120_000);

  it('reads retirement evidence on an exact-base handle and none when the same handle counts a delta', async () => {
    await initShared(checkout);
    const opened = status();
    try {
      // The graph's own leased connection, as getRetirementSnapshot reads it.
      const connection = (opened.graph as unknown as {
        db: { getDb(): ReturnType<typeof createDatabase>['db']; sharedDifferenceCount: number | null };
      }).db;
      expect(connection.sharedDifferenceCount).toBe(0);
      const published = withDatabase(base, db => db.prepare('SELECT COUNT(*) AS count FROM retirement_content').get().count);
      expect(published).toBeGreaterThan(0);
      const exact = readRetirementSnapshot(connection.getDb(), 0);
      expect(exact).toMatchObject({ publicationRevision: opened.status.publicationRevision });
      expect(exact?.records).toHaveLength(published);
      // Only the difference count changes: the same rows on the same handle give no evidence for a delta.
      expect(readRetirementSnapshot(connection.getDb(), 1)).toBeNull();
      expect(readRetirementSnapshot(connection.getDb(), 0)).toEqual(exact);
    } finally { opened.graph?.close(); }
  });

  it.for([
    ['target.h', 'cpp', 'c'],
    ['flow.js', 'tsx', 'javascript'],
    ['pascal.inc', 'pascal', 'php'],
  ])('rejects the wrong language in %s with the captured config unchanged', async ([file, correct, wrong], ctx) => {
    if (fs.statfsSync(root).type !== 0xef53) ctx.skip();
    await initShared(checkout);
    expect(nativeStatus(root).contentCheck).toBe('match');
    fs.chmodSync(base, 0o600);
    const setLanguage = (language: string, includeRetirementRecord = false) => {
      const { db } = createDatabase(base, { mustExist: true });
      try {
        db.prepare('UPDATE files SET language = ? WHERE path = ?').run(language, file);
        if (includeRetirementRecord) db.prepare('UPDATE retirement_content SET language = ? WHERE path = ?').run(language, file);
      } finally { db.close(); }
    };
    try {
      withDatabase(base, db => expect(db.prepare('SELECT language FROM files WHERE path = ?').get(file)).toEqual({ language: correct }));
      setLanguage(wrong);
      expect(nativeStatus(root).contentCheck).not.toBe('match');
      setLanguage(wrong, true);
      withDatabase(base, db => expect(db.prepare(`
        SELECT f.language AS fileLanguage, r.language AS retirementLanguage
        FROM files AS f JOIN retirement_content AS r ON r.path = f.path WHERE f.path = ?
      `).get(file)).toEqual({ fileLanguage: wrong, retirementLanguage: wrong }));
      expect(nativeStatus(root)).toMatchObject({ contentCheck: 'mismatch', mismatched: [file] });
    } finally {
      setLanguage(correct, true);
      fs.chmodSync(base, 0o400);
    }
  }, 60_000);

  it('extracts with the witnessed policy even when ignored codegraph.json changes mid-build', () => {
    const source = path.join(temp, 'config-race-checkout');
    const store = path.join(temp, 'config-race-store');
    const donor = path.join(store, repo, 'source');
    const configFile = path.join(donor, 'codegraph.json');
    const sharedConfig = path.join(temp, 'config-race-shared.json');
    const c = '{"extensions":{".h":"c"}}';
    const cpp = '{"extensions":{".h":"cpp"}}';
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, '.gitignore'), 'codegraph.json\n');
    fs.writeFileSync(path.join(source, 'witness.h'), 'int witness(void);\n');
    git(source, ['init', '-q', '--initial-branch=main']);
    git(source, ['remote', 'add', 'origin', `https://${repo}.git`]);
    git(source, ['add', '.']);
    git(source, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Witness']);
    fs.mkdirSync(path.dirname(donor), { recursive: true });
    git(source, ['worktree', 'add', '--detach', donor, 'HEAD']);
    fs.writeFileSync(configFile, c);
    expect(git(donor, ['status', '--porcelain'])).toBe('');
    fs.writeFileSync(sharedConfig, JSON.stringify({
      store, repositories: [{ repo, defaultBranch: 'main', sourceClone: source }],
    }));
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    const preload = path.join(temp, 'config-race.cjs');
    const reads = path.join(temp, 'config-race-reads');
    const witnesses = path.resolve(path.dirname(cli), '../shared/witnesses.js');
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const read = fs.readFileSync;
fs.readFileSync = (input, ...args) => {
  if (typeof input === 'number' && fs.readlinkSync('/proc/self/fd/' + input) === ${JSON.stringify(configFile)}) {
    fs.appendFileSync(${JSON.stringify(reads)}, 'read\\n');
  }
  return read(input, ...args);
};
const witnesses = require(${JSON.stringify(witnesses)});
const open = witnesses.openInputRecording;
witnesses.openInputRecording = (...args) => {
  const recording = open(...args);
  if (!recording) return recording;
  const record = recording.record;
  recording.record = witness => {
    record(witness);
    if (witness.op.op === 'readText' && witness.op.path === 'codegraph.json' && witness.op.profile === 'detection') {
      const file = ${JSON.stringify(configFile)};
      const before = fs.statSync(file);
      fs.writeFileSync(file, ${JSON.stringify(cpp)});
      fs.utimesSync(file, before.atimeMs / 1000, before.mtimeMs / 1000 - 1);
    }
  };
  return recording;
};
`);
    const built = spawnSync(process.execPath, [
      ...WASM_RUNTIME_FLAGS, '--require', preload, cli, 'base', 'build', '--repo', repo,
    ], {
      cwd: source, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, CODEGRAPH_SHARED_CONFIG: sharedConfig, CODEGRAPH_TELEMETRY: '0' },
    });
    expect(built.status, built.stderr).toBe(0);
    expect(fs.readFileSync(configFile, 'utf8')).toBe(cpp);
    expect(fs.readFileSync(reads, 'utf8')).toBe('read\n');
    const generation = fs.readFileSync(path.join(store, repo, 'newest'), 'utf8').trim();
    const sealed = path.join(store, repo, 'bases', generation);
    const manifest = JSON.parse(fs.readFileSync(path.join(sealed, 'manifest.json'), 'utf8'));
    expect(manifest.resolutionInputs).toContainEqual({
      op: { op: 'readText', path: 'codegraph.json', profile: 'detection' },
      digest: createHash('sha256').update('text\0').update(c).digest('hex'),
    });
    withDatabase(path.join(sealed, 'codegraph.db'), db => {
      expect(db.prepare("SELECT language FROM files WHERE path = 'witness.h'").get()).toEqual({ language: 'c' });
    });
  }, 120_000);

  it('advances the sealed revision on publication and preserves the prior snapshot when stopped before rename', async () => {
    const preload = path.join(temp, 'revision-witness.cjs');
    const witness = path.join(temp, 'revisions.jsonl');
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (from.endsWith('/overlay.db') && /\\/overlay-[a-f0-9]{64}\\.db$/.test(to)) {
    const db = new DatabaseSync(fs.realpathSync(from), { readOnly: true });
    try {
      const mode = db.prepare('PRAGMA journal_mode').get().journal_mode;
      if (mode !== 'delete') throw new Error('The staging database was not sealed');
      const row = db.prepare('SELECT value FROM project_metadata WHERE key = ?').get(${JSON.stringify(revisionKey)});
      const owner = fs.readFileSync(path.join(path.dirname(to), '.shared-overlay-owner'), 'utf8');
      const floor = JSON.parse(owner.slice(3)).publicationRevisionFloor;
      fs.appendFileSync(${JSON.stringify(witness)}, JSON.stringify({ revision: Number(row?.value ?? 0), floor }) + '\\n');
    } finally { db.close(); }
    if (process.env.FIXTURE_STOP_BEFORE_RENAME === '1') process.kill(process.pid, 'SIGKILL');
  }
  rename(from, to);
};`);
    const run = (...args: string[]) => execFileSync(process.execPath, [...WASM_RUNTIME_FLAGS, '--require', preload, cli, ...args], {
      cwd: root, encoding: 'utf8', timeout: 20_000, env: { ...process.env, CODEGRAPH_TELEMETRY: '0' },
    });
    run('index', root, '--force');
    run('index', root, '--force');
    const readPublication = () => {
      const opened = status();
      try {
        return { generation: opened.status.generation, snapshot: opened.graph!.getRetirementSnapshot() };
      } finally { opened.graph?.close(); }
    };
    const prior = readPublication();
    const initialGeneration = path.basename(path.dirname(base));
    const record = (publication: ReturnType<typeof readPublication>) =>
      publication.snapshot?.records.find(row => row.path === 'target.ts');
    const nextText = 'export function retirementSuccessor() { return 2; }\n';
    const initialText = fs.readFileSync(path.join(root, 'target.ts'), 'utf8');
    git(root, ['checkout', '-qb', 'replacement']);
    try {
      fs.writeFileSync(path.join(root, 'target.ts'), nextText);
      git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qam', 'Replacement']);
      const sharedConfig = process.env.CODEGRAPH_SHARED_CONFIG!;
      const nextConfig = path.join(temp, 'replacement.json');
      const nextStore = path.join(temp, 'replacement-store');
      fs.writeFileSync(nextConfig, JSON.stringify({
        store: nextStore, repositories: [{ repo, defaultBranch: 'replacement', sourceClone: root }],
      }));
      process.env.CODEGRAPH_SHARED_CONFIG = nextConfig;
      let successor: string;
      try { successor = (await buildBase(repo)).generation; }
      finally { process.env.CODEGRAPH_SHARED_CONFIG = sharedConfig; }
      const relative = path.join(repo, 'bases', successor);
      fs.cpSync(path.join(nextStore, relative), path.join(checkout.store, relative), { recursive: true });

      const args = ['init', '--yes', '--force', '--base', successor];
      const stopped = spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, '--require', preload, cli, ...args], {
        cwd: root, encoding: 'utf8', timeout: 20_000, env: {
          ...process.env, CODEGRAPH_TELEMETRY: '0', FIXTURE_STOP_BEFORE_RENAME: '1',
        },
      });
      expect(stopped.signal, stopped.stderr + stopped.stdout).toBe('SIGKILL');
      expect(readPublication()).toEqual(prior);

      run(...args);
      const next = readPublication();
      expect(next.generation).toBe(successor);
      expect(record(next)).toMatchObject({ kind: 'text', value: digest(Buffer.from(`${nextText}\0\0`)) });
      expect(prior.generation).toBe(initialGeneration);
      expect(record(prior)).toMatchObject({ kind: 'text', value: digest(Buffer.from(`${initialText}\0\0`)) });
      expect(next.snapshot?.publicationRevision).toBeGreaterThan(prior.snapshot!.publicationRevision);
    } finally { git(root, ['checkout', '-q', 'main']); }
    run('uninit', '--force');
    run('init', '--yes', '--base', initialGeneration);
    const publications: Array<{ revision: number; floor?: number }> =
      fs.readFileSync(witness, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    const staged = publications.map(({ revision }) => revision);
    expect(staged).toHaveLength(5);
    expect(staged[0]).toBeGreaterThan(0);
    expect(staged[1]).toBe(prior.snapshot?.publicationRevision);
    for (let i = 1; i < staged.length; i++) expect(staged[i]).toBeGreaterThan(staged[i - 1]!);
    expect(publications.map(({ floor }) => floor)).toEqual(staged);
    expect(readPublication()).toMatchObject({
      generation: initialGeneration,
      snapshot: { publicationRevision: staged[4], records: prior.snapshot!.records },
    });
  }, 120_000);

  it('keeps a refused predecessor refused until a killed private publication renames its replacement', async () => {
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    const xdg = fs.mkdtempSync(path.join(temp, 'refused-publication-'));
    const rules = path.join(xdg, 'git/ignore');
    fs.mkdirSync(path.dirname(rules));
    fs.writeFileSync(rules, '# Published policy\n');
    const policy = { XDG_CONFIG_HOME: xdg, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const stops = path.join(xdg, 'stops.log');
    const preload = path.join(xdg, 'stop-publication.cjs');
    // Each seam ends the writer with SIGKILL, so no exception handler or rollback runs.
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const seam = process.env.FIXTURE_STOP_AT;
const stop = where => {
  fs.appendFileSync(${JSON.stringify(stops)}, where + '\\n');
  process.kill(process.pid, 'SIGKILL');
};
globalThis[Symbol.for('codegraph.harness.verification-window')] = ({ window, route, edge }) => {
  if (seam === 'verified' && window === 'late-revalidation' && route === 'private-swap' && edge === 'end') stop(seam);
};
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  const swap = String(from).endsWith('/overlay.db') && /\\/overlay-[a-f0-9]{64}\\.db$/.test(String(to));
  if (swap && seam === 'before-rename') stop(seam);
  const result = rename(from, to);
  if (swap && seam === 'after-rename') stop(seam);
  return result;
};`);
    const run = (args: string[], seam = '') => spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, '--require', preload, cli, ...args], {
      cwd: root, encoding: 'utf8', timeout: 60_000,
      env: {
        ...process.env, ...policy, CODEGRAPH_TELEMETRY: '0', FIXTURE_STOP_AT: seam,
        CODEGRAPH_HARNESS_FAULT: JSON.stringify({ receipts: path.join(xdg, 'windows.jsonl') }),
      },
    });
    const state = () => {
      const result = run(['status', '--json']);
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    const query = () => run(['query', 'retireTarget', '--json']);
    const reason = 'planted predecessor refusal';
    const marker = `${overlayPath(checkout)}.refusal`;
    try {
      await publishWithGitPolicy(policy);
      const published = state();
      expect(published).toMatchObject({ state: 'ready' });
      expect(published.publicationRevision).toEqual(expect.any(Number));
      expect(query().status).toBe(0);
      const head = git(root, ['rev-parse', 'HEAD']).trim();
      for (const [seam, replaced] of [['verified', false], ['before-rename', false], ['after-rename', true]] as const) {
        fs.writeFileSync(marker, JSON.stringify({ generation: published.generation, head, reason }), { mode: 0o600 });
        expect(query(), `${seam}: the planted refusal refuses reads`).toMatchObject({ status: 1, stdout: '' });
        expect(state()).toMatchObject({ state: 'needs-rebase', refusal: reason });
        // A policy-only edit makes sync replace the overlay through the private rename.
        fs.writeFileSync(rules, `# Policy-only edit before ${seam}\n`);
        fs.rmSync(stops, { force: true });
        const stopped = run(['sync'], seam);
        expect(stopped.signal, stopped.stderr + stopped.stdout).toBe('SIGKILL');
        expect(fs.readFileSync(stops, 'utf8'), seam).toBe(`${seam}\n`);
        const current = state();
        const read = query();
        if (replaced) {
          expect(read.status, `${seam}: ${read.stderr}`).toBe(0);
          expect(read.stdout).toContain('"name": "retireTarget"');
          expect(current).toMatchObject({ state: 'ready', generation: published.generation });
          expect(current.refusal).toBeUndefined();
          expect(current.publicationRevision).toBeGreaterThan(published.publicationRevision);
        } else {
          expect(read, `${seam}: the refused predecessor became readable`).toMatchObject({ status: 1, stdout: '' });
          expect(current, seam).toMatchObject({ state: 'needs-rebase', refusal: expect.any(String) });
          // Late verification has ended at both seams. Only the second has handed the planted refusal back.
          if (seam === 'before-rename') {
            expect(read.stderr).toContain(reason);
            expect(current.refusal).toBe(reason);
          }
        }
      }
      const settled = run(['sync']);
      expect(settled.status, settled.stderr + settled.stdout).toBe(0);
      expect(state()).toMatchObject({ state: 'ready' });
      expect(fs.existsSync(marker)).toBe(false);
    } finally { await initShared(checkout, { force: true }); }
  }, 240_000);

  it('leaves a forced replacement readable when init stops between its rename and the refusal removal', async () => {
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    const xdg = fs.mkdtempSync(path.join(temp, 'forced-publication-'));
    const rules = path.join(xdg, 'git/ignore');
    fs.mkdirSync(path.dirname(rules));
    fs.writeFileSync(rules, '# Published policy\n');
    const policy = { XDG_CONFIG_HOME: xdg, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const stops = path.join(xdg, 'stops.log');
    const preload = path.join(xdg, 'stop-forced-publication.cjs');
    // Each seam ends the writer with SIGKILL, so no exception handler or rollback runs.
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const seam = process.env.FIXTURE_STOP_AT;
const stop = where => {
  fs.appendFileSync(${JSON.stringify(stops)}, where + '\\n');
  process.kill(process.pid, 'SIGKILL');
};
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  const swap = String(from).endsWith('/overlay.db') && /\\/overlay-[a-f0-9]{64}\\.db$/.test(String(to));
  if (swap && seam === 'before-rename') stop(seam);
  const result = rename(from, to);
  if (swap && seam === 'after-rename') stop(seam);
  return result;
};`);
    const run = (args: string[], seam = '') => spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, '--require', preload, cli, ...args], {
      cwd: root, encoding: 'utf8', timeout: 180_000,
      env: { ...process.env, ...policy, CODEGRAPH_TELEMETRY: '0', FIXTURE_STOP_AT: seam },
    });
    const state = () => {
      const result = run(['status', '--json']);
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    const query = () => run(['query', 'retireTarget', '--json']);
    const stopAt = (seam: string, args: string[]) => {
      fs.rmSync(stops, { force: true });
      const stopped = run(args, seam);
      expect(stopped.signal, stopped.stderr + stopped.stdout).toBe('SIGKILL');
      expect(fs.readFileSync(stops, 'utf8'), seam).toBe(`${seam}\n`);
    };
    const reason = 'planted refusal before a forced rebuild';
    const marker = `${overlayPath(checkout)}.refusal`;
    const initial = path.basename(path.dirname(base));
    const refuse = (generation: string) => {
      const head = git(root, ['rev-parse', 'HEAD']).trim();
      fs.writeFileSync(marker, JSON.stringify({ generation, head, reason }), { mode: 0o600 });
      expect(query(), 'the planted refusal refuses reads').toMatchObject({ status: 1, stdout: '' });
      expect(state()).toMatchObject({ state: 'needs-rebase', generation, refusal: reason });
    };
    const expectReadable = (generation: string, after: number) => {
      const read = query();
      expect(read.status, read.stderr).toBe(0);
      expect(read.stdout).toContain('"name": "retireTarget"');
      const current = state();
      expect(current).toMatchObject({ state: 'ready', generation });
      expect(current.refusal).toBeUndefined();
      expect(current.publicationRevision).toBeGreaterThan(after);
      return current.publicationRevision as number;
    };
    try {
      await publishWithGitPolicy(policy);
      const published = state();
      expect(published).toMatchObject({ state: 'ready', generation: initial });
      expect(published.publicationRevision).toEqual(expect.any(Number));

      refuse(initial);
      stopAt('before-rename', ['init', '--yes', '--force']);
      const kept = query();
      expect(kept, 'before-rename: the refused predecessor became readable').toMatchObject({ status: 1, stdout: '' });
      expect(kept.stderr).toContain(reason);
      expect(state()).toMatchObject({ state: 'needs-rebase', generation: initial, refusal: reason });

      // The same generation: the kept refusal must not refuse the forced replacement.
      stopAt('after-rename', ['init', '--yes', '--force']);
      const forced = expectReadable(initial, published.publicationRevision);

      // Another generation: the kept refusal must not make the replacement incompatible.
      git(root, ['checkout', '-qb', 'forced-successor']);
      git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-q', '--allow-empty', '-m', 'Successor']);
      const sharedConfig = process.env.CODEGRAPH_SHARED_CONFIG!;
      const nextConfig = path.join(xdg, 'successor.json');
      const nextStore = path.join(xdg, 'successor-store');
      fs.writeFileSync(nextConfig, JSON.stringify({
        store: nextStore, repositories: [{ repo, defaultBranch: 'forced-successor', sourceClone: root }],
      }));
      process.env.CODEGRAPH_SHARED_CONFIG = nextConfig;
      let successor: string;
      try { successor = (await buildBase(repo)).generation; }
      finally { process.env.CODEGRAPH_SHARED_CONFIG = sharedConfig; }
      expect(successor).not.toBe(initial);
      const relative = path.join(repo, 'bases', successor);
      fs.cpSync(path.join(nextStore, relative), path.join(checkout.store, relative), { recursive: true });
      refuse(initial);
      stopAt('after-rename', ['init', '--yes', '--force', '--base', successor]);
      expectReadable(successor, forced);

      const settled = run(['sync']);
      expect(settled.status, settled.stderr + settled.stdout).toBe(0);
      expect(state()).toMatchObject({ state: 'ready', generation: successor });
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      git(root, ['checkout', '-q', 'main']);
      await initShared(checkout, { force: true, base: initial });
    }
  }, 900_000);

  it('publishes distinct kinds for the stamp text, real oversize file, and MPEG exclusion', () => {
    expect(Buffer.byteLength(stamp)).toBe(26);
    withDatabase(base, db => {
      const hash = db.prepare('SELECT content_hash FROM files WHERE path = ?');
      expect(hash.get('stamp.ts')).toEqual(hash.get('oversize.ts'));
      expect(hash.get('video.ts')).toBeUndefined();
      const evidence = db.prepare('SELECT kind, value FROM retirement_content WHERE path = ?');
      expect(evidence.get('stamp.ts')).toEqual({ kind: 'text', value: digest(Buffer.from(`${stamp}\0\0`)) });
      expect(evidence.get('oversize.ts')).toEqual({ kind: 'oversize', value: stamp });
      expect(evidence.get('video.ts')).toEqual({ kind: 'excluded', value: 'mpeg-ts' });
      expect(evidence.get('zeros.ts')).toEqual({ kind: 'text', value: digest(Buffer.concat([
        Buffer.from('/* first'), Buffer.from([0, 2]), Buffer.from('second */\nexport function zeroWitness() {}\n\0\0'),
      ])) });
      expect(evidence.get('invalid.ts')).toEqual({ kind: 'text', value: digest(Buffer.from(
        '\ufeff/*\ufffd*/\nexport function invalidWitness() {}\n\0\0',
      )) });
      expect(evidence.get('sparse.ts')).toEqual({ kind: 'text', value: digest(Buffer.concat([
        Buffer.from('/*'), Buffer.from([0, 128, 64]), sparseTail, Buffer.from([0, 0]),
      ])) });
      expect(evidence.get('split.ts')).toEqual({ kind: 'text', value: digest(Buffer.concat([
        splitPrefix, Buffer.from('\ufffd'), Buffer.from([0, 1]), splitTail.subarray(1), Buffer.from([0, 0]),
      ])) });
    });
  });

  it('preserves matching decoded content and detects changed NUL position or raw MPEG class', async () => {
    await initShared(checkout);
    const opened = status();
    const invalid = path.join(root, 'invalid.ts');
    const zeros = path.join(root, 'zeros.ts');
    const video = path.join(root, 'video.ts');
    const originalInvalid = fs.readFileSync(invalid);
    const originalZeros = fs.readFileSync(zeros);
    try {
      expect(verifyOverlayContent(opened.graph!)).toEqual(match);
      const changedInvalid = Buffer.from(originalInvalid);
      changedInvalid[changedInvalid.indexOf(0x80)] = 0x81;
      fs.writeFileSync(invalid, changedInvalid);
      expect(verifyOverlayContent(opened.graph!)).toEqual(match);
      expect(fs.statSync(path.join(root, 'sparse.ts')).blocks * 512)
        .toBeLessThan(fs.statSync(path.join(root, 'sparse.ts')).size);
      fs.writeFileSync(path.join(root, 'sparse.ts'), Buffer.concat([Buffer.from('/*'), Buffer.alloc(8192), sparseTail]));
      expect(fs.statSync(path.join(root, 'sparse.ts')).blocks * 512)
        .toBeGreaterThanOrEqual(fs.statSync(path.join(root, 'sparse.ts')).size);
      fs.writeFileSync(path.join(root, 'split.ts'), Buffer.concat([splitPrefix, Buffer.from([0xf1, 0x9f]), splitTail]));
      expect(verifyOverlayContent(opened.graph!)).toEqual(match);
      fs.unlinkSync(video);
      expect(verifyOverlayContent(opened.graph!)).toEqual({ contentCheck: 'mismatch', mismatched: ['video.ts'], unreadable: [] });
      fs.writeFileSync(zeros, '/* firsts\0\0econd */\nexport function zeroWitness() {}\n');
      const changedMpeg = Buffer.from(mpeg);
      changedMpeg[188] = 0x46;
      fs.writeFileSync(video, changedMpeg);
      expect(verifyOverlayContent(opened.graph!)).toEqual({
        contentCheck: 'mismatch', mismatched: ['video.ts', 'zeros.ts'], unreadable: [],
      });
    } finally {
      opened.graph?.close();
      fs.writeFileSync(invalid, originalInvalid);
      fs.writeFileSync(zeros, originalZeros);
      fs.writeFileSync(path.join(root, 'split.ts'), Buffer.concat([splitPrefix, Buffer.from([0xf0, 0x9f]), splitTail]));
      fs.writeFileSync(video, mpeg);
    }
  });

  it('matches the graph and R2 CLI reads from an independent fresh index', async () => {
    await initShared(checkout);
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    // Both runs start as the launcher starts the CLI, so Node 22's per-process
    // SQLite warning, which carries the PID, is not in either stderr.
    const run = (standalone: boolean, args: string[]) => spawnSync(process.execPath, [
      ...WASM_RUNTIME_FLAGS, ...NODE_RUNTIME_FLAGS, cli, ...args,
    ], {
      cwd: root, timeout: 20_000, env: {
        ...process.env, CODEGRAPH_TELEMETRY: '0', NO_COLOR: '1',
        CODEGRAPH_SHARED_CONFIG: standalone ? '' : process.env.CODEGRAPH_SHARED_CONFIG,
        CODEGRAPH_DIR: standalone ? '.codegraph-fresh' : '.codegraph',
      },
    });
    const initialized = run(true, ['init', '--yes', '--local-only']);
    expect(initialized.status, initialized.stderr.toString()).toBe(0);
    const fresh = path.join(root, '.codegraph-fresh', 'codegraph.db');
    const freshRows = withDatabase(fresh, graphRows);
    expect(freshRows.map(rows => rows.length).slice(0, 3).every(n => n > 0)).toBe(true);
    expect(withDatabase(base, graphRows)).toEqual(freshRows);
    function compare(args: string[]) {
      const label = args.join(' ');
      const fresh = run(true, args);
      const shared = run(false, args);
      expect(fresh.status, label).toBe(0);
      expect(fresh.stdout.length, label).toBeGreaterThan(0);
      expect(shared.status, label).toBe(fresh.status);
      expect(shared.stderr, label).toEqual(fresh.stderr);
      expect(shared.stdout, label).toEqual(fresh.stdout);
      return fresh.stdout.toString('utf8');
    }
    for (const args of [
      ['files', '--format', 'flat'], ['files', '--json'], ['cycles', '--json'],
      ['explore', 'retireTarget'], ['context', 'retireTarget'], ['context', 'retireTarget', '--format', 'json'],
      ['node', 'retireTarget'], ['node', 'retireTarget', '--file', 'target.ts'],
      ['node', '--file', 'target.ts', '--limit', '20'],
      ['query', 'retireTarget'], ['callers', 'retireTarget'], ['callees', 'retireTest'], ['impact', 'retireTarget'],
      ['callers', 'retireTarget', '--file', 'target.ts'], ['callees', 'retireTest', '--file', 'target.test.ts'],
      ['impact', 'retireTarget', '--file', 'target.ts'], ['implementations', 'HeaderWitness', '--file', 'target.h'],
    ]) compare(args);
    expect(JSON.parse(compare(['query', 'retireTarget', '--json']))).toContainEqual(expect.objectContaining({
      node: expect.objectContaining({ name: 'retireTarget', filePath: 'target.ts' }),
    }));
    expect(compare(['callers', 'retireTarget', '--file', 'target.ts', '--json'])).toContain('retireTest');
    expect(compare(['callees', 'retireTest', '--file', 'target.test.ts', '--json'])).toContain('retireTarget');
    expect(JSON.parse(compare(['impact', 'retireDuplicate', '--json']))).toMatchObject({
      ambiguous: true,
      targets: expect.arrayContaining([
        expect.objectContaining({ filePath: 'duplicate-a.ts', startLine: 1 }),
        expect.objectContaining({ filePath: 'duplicate-b.ts', startLine: 2 }),
      ]),
    });
    expect(JSON.parse(compare(['affected', 'target.ts', '--json'])).affectedTests).toContain('target.test.ts');

    const statusArgs = ['status', '--json'];
    const freshStatus = run(true, statusArgs);
    const sharedStatus = run(false, statusArgs);
    expect(freshStatus.status, freshStatus.stderr.toString()).toBe(0);
    expect(sharedStatus.status, sharedStatus.stderr.toString()).toBe(freshStatus.status);
    expect(sharedStatus.stderr).toEqual(freshStatus.stderr);
    const stableStatus = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).filter(([key]) => ![
      'projectPath', 'indexPath', 'lastIndexed', 'dbSizeBytes', 'walSizeBytes', 'journalMode',
      'mode', 'repo', 'store', 'engine', 'generation', 'differences', 'state', 'publicationRevision',
    ].includes(key)));
    const sharedStatusJson = JSON.parse(sharedStatus.stdout.toString('utf8'));
    expect(sharedStatusJson).toMatchObject({
      mode: 'shared', repo, store: checkout.store, generation: path.basename(path.dirname(base)),
      differences: 0, state: 'ready', publicationRevision: expect.any(Number),
    });
    expect(stableStatus(sharedStatusJson)).toEqual(stableStatus(JSON.parse(freshStatus.stdout.toString('utf8'))));
  }, 120_000);

  it('removes a stale overlay without writing its revision floor when refusal storage is full', async () => {
    await initShared(checkout, { force: true });
    const before = status();
    const revision = before.status.publicationRevision!;
    before.graph?.close();
    const preload = path.join(temp, 'refusal-full.cjs');
    const witness = path.join(temp, 'refusal-full.log');
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    const adapterPath = path.resolve(path.dirname(cli), '../db/sqlite-adapter.js');
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const witness = ${JSON.stringify(witness)};
function full(step) {
  fs.appendFileSync(witness, step + '\\n');
  throw Object.assign(new Error('fixture ENOSPC: ' + step), { code: 'ENOSPC' });
}
// A pending marker that cannot be written fails the sync and stores no refusal
// (ruling 220), so the pending marker is written and only the refusal's marker fails.
function pendingMarker(data) {
  try { return JSON.parse(String(data)).pending === true; } catch { return false; }
}
const write = fs.writeFileSync;
fs.writeFileSync = (file, ...args) => {
  if (typeof file === 'string' && file.endsWith('.tmp')) {
    if (file.includes('.db.refusal.') && !pendingMarker(args[0])) full('marker');
    if (file.includes('.shared-overlay-owner.')) full('owner');
  }
  return write(file, ...args);
};
const adapter = require(${JSON.stringify(adapterPath)});
const create = adapter.createDatabase;
adapter.createDatabase = (file, options) => {
  const open = create(file, options);
  if (options?.mustExist && !options.readOnly && file.includes('/overlay-')) {
    const prepare = open.db.prepare.bind(open.db);
    open.db.prepare = sql => sql.includes('ON CONFLICT(key) DO UPDATE SET value') ? full('sqlite') : prepare(sql);
  }
  return open;
};
`);
    const source = path.join(root, 'zeros.ts');
    const content = fs.readFileSync(source);
    // The stale input links out of the checkout, so verification refuses it.
    const outside = path.join(temp, 'outside-zeros.ts');
    fs.writeFileSync(outside, Buffer.concat([content, Buffer.from('// stale\n')]));
    fs.rmSync(source);
    fs.symlinkSync(outside, source);
    const overlay = overlayPath(checkout);
    expect(fs.existsSync(overlay)).toBe(true);
    const run = (...args: string[]) => spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, ...args], {
      cwd: root, encoding: 'utf8', timeout: 20_000, env: { ...process.env, CODEGRAPH_TELEMETRY: '0' },
    });
    try {
      const refusal = run('--require', preload, cli, 'sync');
      expect(refusal.status, refusal.stderr).toBe(1);
      const failures = fs.readFileSync(witness, 'utf8').trimEnd().split('\n');
      expect(failures).toContain('sqlite');
      expect(failures).toContain('marker');
      expect(refusal.stderr).toContain('zeros.ts');
      expect(fs.existsSync(overlay), refusal.stderr).toBe(false);
      const query = run(cli, 'query', 'retireTarget', '--json');
      expect({ status: query.status, stdout: query.stdout }, refusal.stderr).toEqual({ status: 1, stdout: '' });
      expect(refusal.stderr).toContain('removed the overlay because the refusal could not be stored');
      expect(failures).not.toContain('owner');
    } finally {
      fs.rmSync(source, { force: true });
      fs.writeFileSync(source, content);
    }
    await initShared(checkout);
    const rebuilt = status();
    try { expect(rebuilt.status.publicationRevision).toBeGreaterThan(revision); }
    finally { rebuilt.graph?.close(); }
  }, 120_000);

  it.each([false, true])('keeps an omitted excluded row unknown (changed base census=%s)', async changeCount => {
    await initShared(checkout);
    fs.chmodSync(base, 0o600);
    const { db } = createDatabase(base, { mustExist: true });
    const row = db.prepare('SELECT * FROM retirement_content WHERE path = ?').get('video.ts');
    expect(row).toMatchObject({ kind: 'excluded' });
    db.prepare('DELETE FROM retirement_content WHERE path = ?').run('video.ts');
    const countKey = 'shared_retirement_content_count';
    const count = db.prepare('SELECT value FROM project_metadata WHERE key = ?').get(countKey).value as string;
    if (changeCount) db.prepare('UPDATE project_metadata SET value = ? WHERE key = ?').run(String(Number(count) - 1), countKey);
    db.close();
    fs.chmodSync(base, 0o400);
    fs.unlinkSync(path.join(root, 'video.ts'));
    const opened = status();
    try {
      expect(verifyOverlayContent(opened.graph!).contentCheck).toBe('unknown');
    } finally {
      opened.graph?.close();
      fs.writeFileSync(path.join(root, 'video.ts'), mpeg);
      fs.chmodSync(base, 0o600);
      const { db } = createDatabase(base, { mustExist: true });
      try {
        db.prepare('INSERT INTO retirement_content VALUES (?, ?, ?, ?, ?)').run(row.path, row.kind, row.size, row.value, row.language);
        db.prepare('UPDATE project_metadata SET value = ? WHERE key = ?').run(count, countKey);
      } finally { db.close(); fs.chmodSync(base, 0o400); }
    }
  });

  it('publishes the extracted text of a generated regular file with stat size zero', async () => {
    const generated = '/proc/sys/kernel/ostype';
    expect(fs.statSync(generated)).toMatchObject({ size: 0 });
    expect(fs.readFileSync(generated, 'utf8')).toBe('Linux\n');
    const source = path.join(temp, 'generated-checkout');
    const config = path.join(temp, 'generated-shared.json');
    const store = path.join(temp, 'generated-store');
    fs.mkdirSync(source);
    fs.symlinkSync(generated, path.join(source, 'generated.ts'));
    git(source, ['init', '-q', '--initial-branch=main']);
    git(source, ['remote', 'add', 'origin', `https://${repo}.git`]);
    git(source, ['add', 'generated.ts']);
    git(source, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Generated source']);
    fs.writeFileSync(config, JSON.stringify({
      store, repositories: [{ repo, defaultBranch: 'main', sourceClone: source }],
    }));
    const originalConfig = process.env.CODEGRAPH_SHARED_CONFIG!;
    process.env.CODEGRAPH_SHARED_CONFIG = config;
    try {
      const { generation } = await buildBase(repo);
      const built = path.join(store, repo, 'bases', generation, 'codegraph.db');
      withDatabase(built, db => {
        const row = db.prepare("SELECT kind, size, value FROM retirement_content WHERE path='generated.ts'").get();
        expect(row).toEqual({ kind: 'text', size: 0, value: digest(Buffer.from('Linux\n\0\0')) });
      });
    } finally { process.env.CODEGRAPH_SHARED_CONFIG = originalConfig; }
  }, 60_000);

  it('keeps retirement proof unknown when a prior engine supplies no typed evidence', async () => {
    await initShared(checkout);
    fs.chmodSync(base, 0o600);
    const { db } = createDatabase(base, { mustExist: true });
    try { db.exec('DROP TABLE IF EXISTS retirement_content'); }
    finally { db.close(); fs.chmodSync(base, 0o400); }
    const opened = status();
    try {
      expect(opened.graph?.getFiles().some(file => file.path === 'zeros.ts')).toBe(true);
      expect(verifyOverlayContent(opened.graph!).contentCheck).toBe('unknown');
    } finally { opened.graph?.close(); }
  });
});
