import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import { verifyOverlayContent } from '../src/shared/content-check';
import { initShared } from '../src/shared/init';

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
    fs.writeFileSync(path.join(root, 'codegraph.json'), '{"extensions":{".custom":"typescript"}}');
    fs.writeFileSync(path.join(root, 'override.custom'), 'export const overrideWitness = "escaped\\0";\n');
    fs.writeFileSync(path.join(root, 'target.ts'), 'export function retireTarget() { return 1; }\n');
    fs.writeFileSync(path.join(root, 'target.test.ts'), 'import { retireTarget } from "./target";\nexport function retireTest() { return retireTarget(); }\n');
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

  it('advances the revision in each sealed full replacement before rename', () => {
    const preload = path.join(temp, 'revision-witness.cjs');
    const witness = path.join(temp, 'revisions.jsonl');
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (from.endsWith('/overlay.db') && /\\/overlay-[a-f0-9]{64}\\.db$/.test(to)) {
    const db = new DatabaseSync(fs.realpathSync(from), { readOnly: true });
    try {
      const mode = db.prepare('PRAGMA journal_mode').get().journal_mode;
      if (mode !== 'delete') throw new Error('The staging database was not sealed');
      const row = db.prepare('SELECT value FROM project_metadata WHERE key = ?').get(${JSON.stringify(revisionKey)});
      fs.appendFileSync(${JSON.stringify(witness)}, JSON.stringify(row?.value ?? null) + '\\n');
    } finally { db.close(); }
  }
  rename(from, to);
};`);
    const run = (...args: string[]) => execFileSync(process.execPath, [...WASM_RUNTIME_FLAGS, '--require', preload, cli, ...args], {
      cwd: root, encoding: 'utf8', timeout: 20_000, env: { ...process.env, CODEGRAPH_TELEMETRY: '0' },
    });
    run('index', root, '--force');
    run('index', root, '--force');
    run('uninit', '--force');
    run('init', '--yes');
    const staged = fs.readFileSync(witness, 'utf8').trimEnd().split('\n').map(line => Number(JSON.parse(line)));
    expect(staged).toHaveLength(3);
    const [first, second, third] = staged;
    expect(first).toBeGreaterThan(0);
    expect(second).toBeGreaterThan(first!);
    expect(third).toBeGreaterThan(second!);
    const opened = status();
    try { expect(opened.status).toMatchObject({ publicationRevision: third }); }
    finally { opened.graph?.close(); }
  });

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

  it('preserves matching decoded content and detects changed NUL position or raw MPEG class', () => {
    initShared(checkout);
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

  it('gives the same graph and nine CLI read results as an independent fresh index', () => {
    initShared(checkout);
    const cli = path.resolve(process.env.CODEGRAPH_TEST_CONSUMER_CLI || 'dist/bin/codegraph.js');
    const run = (standalone: boolean, args: string[]) => execFileSync(process.execPath, [...WASM_RUNTIME_FLAGS, cli, ...args], {
      cwd: root, encoding: 'utf8', timeout: 20_000, env: {
        ...process.env, CODEGRAPH_TELEMETRY: '0',
        CODEGRAPH_SHARED_CONFIG: standalone ? '' : process.env.CODEGRAPH_SHARED_CONFIG,
        CODEGRAPH_DIR: standalone ? '.codegraph-fresh' : '.codegraph',
      },
    });
    run(true, ['init', '--yes', '--local-only']);
    const fresh = path.join(root, '.codegraph-fresh', 'codegraph.db');
    const freshRows = withDatabase(fresh, graphRows);
    expect(freshRows.map(rows => rows.length).slice(0, 3).every(n => n > 0)).toBe(true);
    expect(withDatabase(base, graphRows)).toEqual(freshRows);
    const reads = [
      ['query', 'retireTarget'], ['query', 'retireTarget', '--json'], ['explore', 'retireTarget'],
      ['node', 'retireTarget'], ['callers', 'retireTarget'], ['callees', 'retireTest'],
      ['impact', 'retireTarget'], ['affected', 'target.ts'], ['files', '--json'],
    ];
    for (const args of reads) {
      const expected = run(true, args);
      expect(expected.trim(), args.join(' ')).not.toBe('');
      expect(run(false, args), args.join(' ')).toBe(expected);
    }
  }, 60_000);

  it('keeps retirement proof unknown when the expected census loses an excluded row', () => {
    initShared(checkout);
    fs.chmodSync(base, 0o600);
    const { db } = createDatabase(base, { mustExist: true });
    const row = db.prepare('SELECT * FROM retirement_content WHERE path = ?').get('video.ts');
    expect(row).toMatchObject({ kind: 'excluded' });
    db.prepare('DELETE FROM retirement_content WHERE path = ?').run('video.ts');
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
      try { db.prepare('INSERT INTO retirement_content VALUES (?, ?, ?, ?)').run(row.path, row.kind, row.size, row.value); }
      finally { db.close(); fs.chmodSync(base, 0o400); }
    }
  });

  it('keeps retirement proof unknown when a prior engine supplies no typed evidence', () => {
    initShared(checkout);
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
