import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import type { ToolResult } from '../src/mcp/tools';
import type * as EngineModule from '../src/mcp/engine';

const { MCPEngine } = require('../dist/mcp/engine') as typeof EngineModule;
const workerPath = path.resolve(__dirname, '../dist/mcp/query-worker.js');
const cli = path.resolve(__dirname, '../dist/bin/codegraph.js');
const repo = 'github.com/example/mcp-shared-refusal';
const query = { query: 'sharedFixture' };

function guidance(result: ToolResult): string {
  expect(result.isError).toBeFalsy();
  const text = result.content[0].text;
  expect(text).toMatch(/shared/i);
  expect(text).toMatch(/\bCLI\b/);
  expect(text).not.toContain('export function sharedFixture');
  return text;
}

// Shared bases ship on Linux and require flock.
describe.runIf(process.platform === 'linux')('MCP shared checkout guidance', () => {
  let tmp: string;
  let legacy: string;
  let standalone: string;
  let noLegacy: string;

  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  const run = (cwd: string, ...args: string[]) => execFileSync(process.execPath, [cli, ...args], {
    cwd, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
  });

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-mcp-shared-'));
    legacy = path.join(tmp, 'legacy');
    standalone = path.join(tmp, 'standalone');
    noLegacy = path.join(standalone, 'checkout');
    const config = path.join(tmp, 'config', 'codegraph');
    fs.mkdirSync(config, { recursive: true });
    fs.mkdirSync(legacy);
    fs.mkdirSync(standalone);
    vi.stubEnv('XDG_CONFIG_HOME', path.dirname(config));
    vi.stubEnv('CODEGRAPH_SHARED_DIR', '');
    vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
    vi.stubEnv('CODEGRAPH_MCP_TOOLS', 'codegraph_explore');
    vi.stubEnv('CODEGRAPH_TELEMETRY', '0');
    vi.stubEnv('CODEGRAPH_NO_DAEMON', '1');
    vi.stubEnv('NO_COLOR', '1');

    git(legacy, 'init', '--initial-branch=main');
    git(legacy, 'remote', 'add', 'origin', `https://${repo}.git`);
    fs.writeFileSync(path.join(legacy, 'main.ts'), 'export function sharedFixture() { return 42; }\n');
    git(legacy, 'add', 'main.ts');
    git(legacy, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Fixture');
    run(legacy, 'init', '--yes', '--local-only');
    git(legacy, 'worktree', 'add', '--detach', noLegacy, 'HEAD');

    fs.writeFileSync(path.join(standalone, '.gitignore'), 'checkout/\n');
    fs.writeFileSync(path.join(standalone, 'local.ts'), 'export function standaloneFixture() { return 1; }\n');
    run(standalone, 'init', '--yes', '--local-only');
    fs.writeFileSync(path.join(config, 'shared.json'), JSON.stringify({
      store: path.join(tmp, 'store'), repositories: [{ repo, sourceClone: legacy, defaultBranch: 'main' }],
    }));
    vi.stubEnv('CODEGRAPH_SHARED_CONFIG', path.join(config, 'shared.json'));
    run(legacy, 'base', 'build', '--repo', repo);
    run(legacy, 'init', '--yes');
    run(noLegacy, 'init', '--yes');
    expect(fs.existsSync(path.join(legacy, '.codegraph', 'codegraph.db'))).toBe(true);
    expect(fs.existsSync(path.join(noLegacy, '.codegraph', 'codegraph.db'))).toBe(false);
  }, 90_000);

  afterAll(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it.each([true, false])('returns identical CLI guidance for default and explicit roots (readOnly=%s)', async (readOnly) => {
    const engine = new MCPEngine({ readOnly, watch: false });
    try {
      await engine.ensureInitialized(legacy);
      expect(engine.hasDefaultCodeGraph()).toBe(false);
      const handler = engine.getToolHandler();
      const expected = guidance(await handler.execute('codegraph_explore', query));
      engine.retryInitializeSync(noLegacy);
      expect(guidance(await handler.execute('codegraph_explore', query))).toBe(expected);
      for (const root of [legacy, noLegacy]) {
        expect(guidance(await handler.execute('codegraph_explore', {
          ...query, projectPath: path.join(root, 'main.ts'),
        }))).toBe(expected);
      }
      const local = await handler.execute('codegraph_explore', { query: 'standaloneFixture', projectPath: standalone });
      expect(local.isError).toBeFalsy();
      expect(local.content[0].text).toContain('export function standaloneFixture');
    } finally {
      await engine.stop();
    }
  });

  it('gives CLI guidance from a query worker with a configured default or explicit checkout', async () => {
    const worker = new Worker(workerPath, { workerData: { root: legacy } });
    try {
      const [ready] = await once(worker, 'message', { signal: AbortSignal.timeout(5_000) });
      expect(ready).toMatchObject({ type: 'ready', ok: true });
      let id = 0;
      const ask = async (args: Record<string, unknown>): Promise<ToolResult> => {
        const reply = once(worker, 'message', { signal: AbortSignal.timeout(5_000) });
        worker.postMessage({ type: 'call', id: ++id, toolName: 'codegraph_explore', args });
        const [message] = await reply;
        expect(message).toMatchObject({ type: 'result', id });
        return message.result;
      };
      const expected = guidance(await ask(query));
      expect(guidance(await ask({ ...query, projectPath: noLegacy }))).toBe(expected);
      const local = await ask({ query: 'standaloneFixture', projectPath: standalone });
      expect(local.isError).toBeFalsy();
      expect(local.content[0].text).toContain('export function standaloneFixture');
    } finally {
      await worker.terminate();
    }
  });

  it.each(['cwd', '--path', 'roots/list'])('starts MCP and answers with CLI guidance (root from %s)', async (source) => {
    const cwd = source === 'cwd' ? noLegacy : tmp;
    const args = source === '--path' ? ['--path', legacy] : [];
    const child = spawn(process.execPath, [...WASM_RUNTIME_FLAGS, cli, 'serve', '--mcp', ...args], {
      cwd, stdio: ['pipe', 'pipe', 'pipe'], timeout: 15_000,
      // Exercise normal startup so the legacy index cannot divert the server to a daemon.
      env: { ...process.env, CODEGRAPH_NO_DAEMON: '' },
    });
    const exited = once(child, 'close');
    const output = createInterface({ input: child.stdout });
    const lines = output[Symbol.asyncIterator]();
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.stdin.on('error', () => { /* Premature exit is reported with stderr below. */ });
    const request = async (id: number, method: string, params: object) => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      for (;;) {
        const line = await lines.next();
        if (line.done) throw new Error(`MCP server exited before ${method}: ${stderr}`);
        const reply = JSON.parse(line.value);
        if (reply.id === id) return reply.result;
        if (reply.method === 'roots/list' && source === 'roots/list') {
          child.stdin.write(JSON.stringify({
            jsonrpc: '2.0', id: reply.id,
            result: { roots: [{ uri: pathToFileURL(noLegacy).href }] },
          }) + '\n');
        }
      }
    };
    try {
      const initialize = await request(1, 'initialize', {
        protocolVersion: '2025-11-25',
        capabilities: source === 'roots/list' ? { roots: {} } : {},
        clientInfo: { name: 'test', version: '0' },
      });
      if (source !== 'roots/list') expect(initialize.instructions).toMatch(/\bCLI\b/);
      guidance(await request(2, 'tools/call', { name: 'codegraph_explore', arguments: query }));
    } finally {
      output.close();
      child.stdin.end();
      await exited;
    }
  });
});
