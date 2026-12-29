/**
 * `codegraph install --init` and `codegraph init --yes` (#1578): the one-shot,
 * non-interactive "wire agents + build this project's index" bootstrap a fresh
 * container / CI job needs.
 *
 * Exercised end-to-end against the built binary so the CLI wiring (the shared
 * `runInit` flow, the flag plumbing, exit codes) is what's covered. Every run
 * uses `--target none`, so the installer touches no agent config on the
 * machine running the suite; the only side effect is the temp project's
 * `.codegraph/`.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

/** Run the CLI with stdin closed — a prompt that blocks would hang / fail here. */
function runCodegraph(args: string[], cwd: string, env?: NodeJS.ProcessEnv): RunResult {
  const result = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf-8',
    env: {
      ...process.env,
      CODEGRAPH_NO_DAEMON: '1',
      CODEGRAPH_TELEMETRY: '0',
      ...env,
      DO_NOT_TRACK: '1',
      NO_COLOR: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr || result.error?.message || '',
  };
}

describe('codegraph install --init / init --yes (#1578)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-install-init-'));
    fs.writeFileSync(
      path.join(tempDir, 'a.ts'),
      `export function greet(name: string) { return hello(name); }\n` +
        `export function hello(n: string) { return 'hi ' + n; }\n`,
    );
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('install --yes --target none --init builds the current project\'s index in one command', () => {
    const r = runCodegraph(['install', '--yes', '--target', 'none', '--init'], tempDir);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    // The installer ran (and had nothing to wire) …
    expect(r.stdout).toContain('No agent targets selected');
    // … and the init ran afterwards, in cwd.
    expect(r.stdout).toContain(`Initialized in ${fs.realpathSync(tempDir)}`);
    expect(fs.existsSync(path.join(tempDir, '.codegraph', 'codegraph.db'))).toBe(true);
  });

  it('install --init on an already-initialized project reports that and still exits 0', () => {
    expect(runCodegraph(['init', '--yes'], tempDir).status).toBe(0);
    const r = runCodegraph(['install', '--yes', '--target', 'none', '--init'], tempDir);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Already initialized');
  });

  it('install --init refuses an unsafe root (filesystem root) with exit code 1, like init does', () => {
    // `/` (or the drive root on Windows) is the canonical unsafe root: the
    // refusal fires before anything is created, so nothing is written there.
    const root = path.parse(process.cwd()).root;
    const r = runCodegraph(['install', '--yes', '--target', 'none', '--init'], root);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('Refusing to initialize');
    expect(fs.existsSync(path.join(root, '.codegraph'))).toBe(false);
  });

  it('init --yes runs non-interactively with stdin closed and builds the index', () => {
    const r = runCodegraph(['init', '--yes'], tempDir);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Initialized in');
    expect(fs.existsSync(path.join(tempDir, '.codegraph', 'codegraph.db'))).toBe(true);
  });

  it('traces each source file once during a fresh init', () => {
    fs.mkdirSync(path.join(tempDir, 'nested'));
    fs.writeFileSync(path.join(tempDir, 'nested', 'b.ts'), 'export const b = 2;\n');
    fs.writeFileSync(path.join(tempDir, 'view.twig'), '<p>Hello</p>\n');
    const trace = path.join(tempDir, 'parse.log');
    const r = runCodegraph(['init', '--yes', '--local-only'], tempDir, {
      CODEGRAPH_TRACE_PARSE: trace,
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(trace)).toBe(true);
    expect(fs.readFileSync(trace, 'utf8').split('\n').sort())
      .toEqual(['', 'a.ts', 'nested/b.ts']);
    expect(runCodegraph(['files'], tempDir).stdout).toContain('view.twig');
  });

  it('attests the final parser trace for both parsed and unchanged runs', () => {
    const first = path.join(tempDir, 'initial.parse');
    const next = path.join(tempDir, 'unchanged.parse');
    const initial = runCodegraph(['init', '--yes', '--local-only'], tempDir, {
      CODEGRAPH_TRACE_PARSE: first,
      CODEGRAPH_TRACE_PARSE_COMPLETE: '1',
    });
    expect(initial.status, initial.stdout + initial.stderr).toBe(0);
    expect(fs.readFileSync(first, 'utf8')).toBe('a.ts\n\0codegraph-parse-complete 5\n');

    const unchanged = runCodegraph(['sync', '--quiet'], tempDir, {
      CODEGRAPH_TRACE_PARSE: next,
      CODEGRAPH_TRACE_PARSE_COMPLETE: '1',
    });
    expect(unchanged.status, unchanged.stdout + unchanged.stderr).toBe(0);
    expect(fs.readFileSync(next, 'utf8')).toBe('\0codegraph-parse-complete 0\n');
  });

  it('leaves the trace unattested when a worker record is lost before completion', () => {
    const checkout = path.join(tempDir, 'checkout');
    fs.mkdirSync(checkout);
    fs.renameSync(path.join(tempDir, 'a.ts'), path.join(checkout, 'a.ts'));
    const trace = path.join(tempDir, 'init.parse');
    const worker = path.join(tempDir, 'worker-id');
    const lost = path.join(tempDir, 'lost-record');
    const preload = path.join(tempDir, 'prefooter.cjs');
    fs.writeFileSync(preload, `
const fs = require('node:fs');
const { threadId } = require('node:worker_threads');
const { ATTEST_TEST_WORKER, ATTEST_TEST_LOST, CODEGRAPH_TRACE_PARSE } = process.env;
const append = fs.appendFileSync;
fs.appendFileSync = function (file, data, ...args) {
  if (file === CODEGRAPH_TRACE_PARSE && data === 'a.ts\\n') {
    fs.writeFileSync(ATTEST_TEST_WORKER, String(threadId), { flag: 'wx' });
  }
  return append.call(this, file, data, ...args);
};
const stat = fs.statSync;
fs.statSync = function (file, ...args) {
  if (file === CODEGRAPH_TRACE_PARSE && fs.existsSync(ATTEST_TEST_WORKER)) {
    fs.writeFileSync(ATTEST_TEST_LOST, fs.readFileSync(file), { flag: 'wx' });
    fs.truncateSync(file, 0);
  }
  return stat.call(this, file, ...args);
};
`);
    const result = runCodegraph(['init', '--yes', '--local-only'], checkout, {
      CODEGRAPH_TRACE_PARSE: trace,
      CODEGRAPH_TRACE_PARSE_COMPLETE: '1',
      CODEGRAPH_PARSE_WORKERS: '1',
      ATTEST_TEST_WORKER: worker,
      ATTEST_TEST_LOST: lost,
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(Number(fs.readFileSync(worker, 'utf8'))).toBeGreaterThan(0);
    expect(fs.readFileSync(lost, 'utf8')).toBe('a.ts\n');
    expect(result.stderr).toContain('CODEGRAPH_TRACE_PARSE is incomplete: Expected 5 parser trace bytes, found 0');
    expect(fs.readFileSync(trace, 'utf8')).toBe('');
  });

  it('traces framework-only inputs but not tracked files that no framework parses', () => {
    fs.writeFileSync(path.join(tempDir, 'composer.json'), '{"name":"drupal/fixture"}');
    fs.writeFileSync(path.join(tempDir, 'pom.xml'), '<project><artifactId>spring-boot</artifactId></project>');
    fs.mkdirSync(path.join(tempDir, 'conf'));
    fs.writeFileSync(path.join(tempDir, 'conf', 'routes'), 'GET /play controllers.App.index\n');
    // Both Drupal and Spring parse this file; the trace should list it once.
    fs.writeFileSync(path.join(tempDir, 'application-dev.routing.yml'), 'fixture.route:\n  path: /drupal\n');
    fs.writeFileSync(path.join(tempDir, 'fixture.services.yml'), 'services:\n  fixture.example:\n    class: Example\n');
    fs.writeFileSync(path.join(tempDir, 'application.yml'), 'server:\n  port: 8080\n');
    fs.writeFileSync(path.join(tempDir, 'application.properties'), 'server.address=localhost\n');
    fs.writeFileSync(path.join(tempDir, 'unused.yml'), 'unused: true\n');
    fs.writeFileSync(path.join(tempDir, 'package.json'), '{"dependencies":{"astro":"*"}}');
    fs.writeFileSync(path.join(tempDir, 'codegraph.json'), '{"extensions":{".mjs":"yaml",".java":"yaml",".php":"yaml"}}');
    fs.mkdirSync(path.join(tempDir, 'src', 'pages'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'src', 'pages', 'ping.mjs'), 'export function GET() { return new Response("ok"); }\n');
    fs.writeFileSync(path.join(tempDir, 'Ping.java'),
      'class Ping {\n@GetMapping("/ping")\npublic String ping() { return "ok"; }\n}\n');
    fs.mkdirSync(path.join(tempDir, 'src', 'Plugin', 'Block'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'src', 'Plugin', 'Block', 'A.php'),
      "<?php\n#[Block(id: 'a')]\nclass A {}\n");

    const trace = path.join(tempDir, 'parse.log');
    const r = runCodegraph(['init', '--yes', '--local-only'], tempDir, {
      CODEGRAPH_TRACE_PARSE: trace,
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const files = runCodegraph(['files', '--json'], tempDir);
    expect(files.status, files.stdout + files.stderr).toBe(0);
    const indexed: { path: string; nodeCount: number }[] = JSON.parse(files.stdout);
    const frameworkPaths = [
      'Ping.java', 'application-dev.routing.yml', 'application.properties', 'application.yml', 'conf/routes',
      'fixture.services.yml', 'src/Plugin/Block/A.php', 'src/pages/ping.mjs',
    ];
    for (const file of frameworkPaths) {
      expect(indexed.find(entry => entry.path === file)?.nodeCount, file).toBeGreaterThan(0);
    }
    expect(indexed.find(entry => entry.path === 'unused.yml')?.nodeCount).toBe(0);
    const tracedPaths = fs.readFileSync(trace, 'utf8').split('\n')
      .filter(file => file === 'conf/routes' || /\.(yml|properties|mjs|java|php)$/.test(file)).sort();
    expect(tracedPaths).toEqual(frameworkPaths);
  });

  it('preserves parsed symbols when the trace cannot be written', () => {
    const r = runCodegraph(['init', '--yes', '--local-only'], tempDir, {
      CODEGRAPH_TRACE_PARSE: tempDir,
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stderr).toContain('CODEGRAPH_TRACE_PARSE is incomplete');
    const node = runCodegraph(['node', 'greet'], tempDir);
    expect(node.stdout).toContain('return hello(name)');
  });

  it('refuses upgrade checks and points to the dotfiles pin', () => {
    const r = runCodegraph(['upgrade', '1.6.7', '--check'], tempDir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('sjawhar/dotfiles');
  });

  it('documents the new flags in --help', () => {
    expect(runCodegraph(['init', '--help'], tempDir).stdout).toMatch(/-y, --yes\b/);
    expect(runCodegraph(['install', '--help'], tempDir).stdout).toMatch(/-i, --init\b/);
  });
});

/**
 * A first index that stops partway (killed, out of memory, an error while
 * resolving) leaves `.codegraph/` behind, so a second `init` used to answer
 * "Already initialized" and point at `sync`, as if the setup worked (#3228).
 * It now says how the last run ended, with the words `status` uses, and tells
 * an interrupted run from one another process is running right now.
 */
describe('codegraph init on an index whose last run did not finish (#3228)', () => {
  let tempDir: string;
  const USUAL_HINT = 'Use "codegraph index" to re-index or "codegraph sync" to update';

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-init-unfinished-'));
    fs.writeFileSync(path.join(tempDir, 'a.ts'), 'export function a() { return b(); }\nexport function b() { return 1; }\n');
    expect(runCodegraph(['init', '--yes'], tempDir).status).toBe(0);
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /** The marker a run leaves in the index when it dies or ends badly. */
  function setIndexState(state: string): void {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(tempDir, '.codegraph', 'codegraph.db'));
    try {
      db.prepare(
        "INSERT INTO project_metadata (key, value, updated_at) VALUES ('index_state', ?, 0) " +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      ).run(state);
    } finally {
      db.close();
    }
  }

  it.each([
    ['indexing', 'The last index run never finished'],
    ['partial', 'The last index run silently dropped files'],
    ['failed', 'The last index run failed'],
  ])('says an index left %s is incomplete, and how to rebuild it', (state, words) => {
    setIndexState(state);
    for (const args of [['init', '--yes'], ['install', '--yes', '--target', 'none', '--init']]) {
      const r = runCodegraph(args, tempDir);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain('its index is incomplete');
      expect(r.stdout).toContain(words);
      expect(r.stdout).toContain('Re-run "codegraph index"');
      expect(r.stdout).not.toContain('Already initialized');
      expect(r.stdout).not.toContain(USUAL_HINT);
    }
  });

  it('keeps the usual answer for a complete index', () => {
    const r = runCodegraph(['init', '--yes'], tempDir);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Already initialized');
    expect(r.stdout).toContain(USUAL_HINT);
    expect(r.stdout).not.toContain('incomplete');
  });

  it('tells a rebuild running in another process from a run that died', () => {
    // What `codegraph index` holds while it rebuilds: its `indexing` marker and
    // the rebuild lock, here naming this (live) test process.
    setIndexState('indexing');
    const lock = JSON.stringify({ pid: process.pid, mode: 'rebuild', startedAt: Date.now(), ready: false });
    fs.writeFileSync(path.join(tempDir, '.codegraph', 'rebuild.pid'), lock);
    const r = runCodegraph(['init', '--yes'], tempDir);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Already initialized');
    expect(r.stdout).toContain('An index rebuild ("codegraph index") is running in another process');
    expect(r.stdout).not.toContain('never finished');

    // The same lock left by a process that is gone is no rebuild.
    fs.writeFileSync(path.join(tempDir, '.codegraph', 'rebuild.pid'), JSON.stringify({ pid: 2_147_483_000, mode: 'rebuild', startedAt: 0, ready: false }));
    const dead = runCodegraph(['init', '--yes'], tempDir);
    expect(dead.stdout).toContain('The last index run never finished');
  });
});
