import { execFileSync, spawn, spawnSync } from 'node:child_process';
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
import type * as CodeGraphModule from '../src/index';
import type * as AdapterModule from '../src/db/sqlite-adapter';
import type * as ScorerModule from '../src/db/fts-scorer';

const { MCPEngine } = require('../dist/mcp/engine') as typeof EngineModule;
const { CodeGraph } = require('../dist/index') as typeof CodeGraphModule;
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

  it('refuses to cache a default graph that became listed during a read-only open', async () => {
    const config = process.env.CODEGRAPH_SHARED_CONFIG!;
    const listed = fs.readFileSync(config, 'utf8');
    const settings = JSON.parse(listed);
    const unlisted = JSON.stringify({ ...settings, repositories: [] });
    const repository = path.join(settings.store, repo);
    const generation = fs.readFileSync(path.join(repository, 'newest'), 'utf8').trim();
    const lease = path.join(repository, 'bases', generation, 'lease');
    const probe = () => spawnSync('flock', ['-xn', lease, 'true']).status;
    const scorerModule = require('../dist/db/fts-scorer') as typeof ScorerModule;
    const scorer = fs.existsSync(path.resolve(__dirname, '../dist/db/codegraph-fts-scorer.so'))
      ? undefined : vi.spyOn(scorerModule, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
    const normal = new MCPEngine({ readOnly: true });
    const raced = new MCPEngine({ readOnly: true });
    const open = CodeGraph.open;
    const mockedOpen = vi.spyOn(CodeGraph, 'open');
    try {
      fs.writeFileSync(config, unlisted);
      await normal.ensureInitialized(legacy);
      expect(normal.hasDefaultCodeGraph()).toBe(true);
      const good = await normal.getToolHandler().execute('codegraph_explore', query);
      expect(good.isError).toBeFalsy();
      expect(good.content[0].text).toContain('export function sharedFixture');

      let duringOpen: number | null | undefined;
      mockedOpen.mockImplementationOnce(async (...args) => {
        fs.writeFileSync(config, listed);
        try {
          const graph = await open.apply(CodeGraph, args);
          duringOpen = probe();
          return graph;
        } finally {
          fs.writeFileSync(config, unlisted);
        }
      });
      await raced.ensureInitialized(legacy);
      expect(duringOpen).toBe(1);
      guidance(await raced.getToolHandler().execute('codegraph_explore', query));
      expect(raced.hasDefaultCodeGraph()).toBe(false);
      expect(probe()).toBe(0);
    } finally {
      fs.writeFileSync(config, listed);
      mockedOpen.mockRestore();
      scorer?.mockRestore();
      await normal.stop();
      await raced.stop();
    }
  });

  it.each(['database symlink', 'database hard link', 'symlinked database parent', 'database copy'])(
    'refuses a withdrawn generation through a legacy %s', async (alias) => {
      const root = path.join(tmp, alias.replaceAll(' ', '-'));
      const index = path.join(root, '.codegraph');
      const repository = path.join(tmp, 'store', repo);
      const generation = fs.readFileSync(path.join(repository, 'newest'), 'utf8').trim();
      const base = path.join(repository, 'bases', generation);
      const baseDb = path.join(base, 'codegraph.db');
      const aliasDb = path.join(index, 'codegraph.db');
      fs.mkdirSync(root);
      fs.copyFileSync(path.join(legacy, 'main.ts'), path.join(root, 'main.ts'));

      const read = (cwd: string, symbol: string) => spawnSync(process.execPath, [
        ...WASM_RUNTIME_FLAGS, '--disable-warning=ExperimentalWarning', cli, 'query', symbol, '--json',
      ], { cwd, encoding: 'utf8', timeout: 30_000 });
      const liveBase = read(legacy, query.query);
      expect(liveBase.status, liveBase.stderr).toBe(0);
      expect(JSON.parse(liveBase.stdout)).toContainEqual(expect.objectContaining({
        node: expect.objectContaining({ name: query.query, filePath: 'main.ts' }),
      }));

      const withdrawn = path.join(repository, 'withdrawn');
      fs.mkdirSync(withdrawn, { recursive: true });
      const marker = path.join(withdrawn, generation);
      const aliased = new MCPEngine({ readOnly: true, watch: false });
      const local = new MCPEngine({ readOnly: true, watch: false });
      fs.writeFileSync(marker, '', { flag: 'wx' });
      try {
        const withdrawnBase = read(legacy, query.query);
        expect(withdrawnBase.status, withdrawnBase.stderr).toBe(1);
        expect(withdrawnBase.stderr).toContain('base-withdrawn');
        expect(withdrawnBase.stdout).toBe('');
        if (alias === 'symlinked database parent') {
          fs.symlinkSync(base, index, 'dir');
        } else {
          fs.mkdirSync(index);
          if (alias === 'database hard link') fs.linkSync(baseDb, aliasDb);
          else if (alias === 'database copy') fs.copyFileSync(baseDb, aliasDb);
          else fs.symlinkSync(baseDb, aliasDb, 'file');
        }
        const { dev, ino } = fs.statSync(baseDb);
        if (alias === 'database copy') expect(fs.statSync(aliasDb).ino).not.toBe(ino);
        else expect(fs.statSync(aliasDb)).toMatchObject({ dev, ino });

        const localRead = read(standalone, 'standaloneFixture');
        expect(localRead.status, localRead.stderr).toBe(0);
        expect(JSON.parse(localRead.stdout)).toContainEqual(expect.objectContaining({
          node: expect.objectContaining({ name: 'standaloneFixture', filePath: 'local.ts' }),
        }));
        const aliasedRead = read(root, query.query);
        expect(aliasedRead.error).toBeUndefined();
        expect.soft(aliasedRead.status, 'CLI exit status for the aliased database').toBe(1);
        expect.soft(aliasedRead.stdout, 'CLI response for the aliased database').toBe('');

        const toolName = 'codegraph_explore';
        const fileCount = /\bfiles indexed\b/;
        await local.ensureInitialized(standalone);
        const localHandler = local.getToolHandler();
        const localReply = await localHandler.execute(toolName, { query: 'standaloneFixture' });
        expect(localReply.isError).toBeFalsy();
        expect(localReply.content[0].text).toContain('export function standaloneFixture');
        expect(localHandler.getTools().find(tool => tool.name === toolName)?.description).toMatch(fileCount);

        await aliased.ensureInitialized(root);
        const aliasHandler = aliased.getToolHandler();
        expect.soft(aliased.hasDefaultCodeGraph(), 'MCP default cache').toBe(false);
        // tools/list publishes these descriptions, including the file count of a loaded default graph.
        expect.soft(aliasHandler.getTools(), 'MCP tools/list').toContainEqual(expect.objectContaining({
          name: toolName,
          description: expect.not.stringMatching(fileCount),
        }));
        const defaultReply = await aliasHandler.execute(toolName, query);
        expect.soft(defaultReply.content.map(({ text }) => text).join('\n'), 'MCP default query')
          .not.toMatch(/\bmain\.ts\b|export function sharedFixture/);

        const explicitReply = await localHandler.execute(toolName, { ...query, projectPath: root });
        expect.soft(explicitReply.content.map(({ text }) => text).join('\n'), 'MCP explicit query')
          .not.toMatch(/\bmain\.ts\b|export function sharedFixture/);
        expect.soft(localHandler['projectCache'].size, 'MCP explicit cache').toBe(0);

        const explicitLocal = await aliasHandler.execute(toolName, {
          query: 'standaloneFixture', projectPath: standalone,
        });
        expect(explicitLocal.isError).toBeFalsy();
        expect(explicitLocal.content[0].text).toContain('export function standaloneFixture');
        expect(aliasHandler['projectCache'].size).toBe(1);
      } finally {
        try {
          await Promise.all([aliased.stop(), local.stop()]);
        } finally {
          fs.unlinkSync(marker);
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
    },
  );

  it.each(['swap and restore', 'attachment'])('rejects a connection opened with a legacy %s', (fault) => {
    const target = path.join(standalone, '.codegraph', 'codegraph.db');
    const parked = path.join(tmp, 'parked.db');
    const candidate = path.join(tmp, 'candidate.db');
    fs.copyFileSync(target, candidate);
    const adapter = require('../dist/db/sqlite-adapter') as typeof AdapterModule;
    const originalOpen = adapter.createDatabase;
    const repoDir = path.join(tmp, 'store', repo);
    const generation = fs.readFileSync(path.join(repoDir, 'newest'), 'utf8').trim();
    const baseDb = path.join(repoDir, 'bases', generation, 'codegraph.db');
    const baseUrl = pathToFileURL(baseDb);
    baseUrl.searchParams.set('immutable', '1');
    const native = fs.existsSync(path.resolve(__dirname, '../dist/db/codegraph-fts-scorer.so'));
    const live = CodeGraph.openSync(standalone, { readOnly: true });
    try {
      expect(live.getFiles().map(file => file.path)).toContain('local.ts');
      if (native) expect(live['db'].getDb().hasMovedFromPath?.()).toBe(false);
    } finally {
      live.close();
    }

    let injected = false;
    let moved: boolean | undefined;
    let openRefused = false;
    const spy = vi.spyOn(adapter, 'createDatabase').mockImplementation((filename, options) => {
      if (filename !== target) return originalOpen(filename, options);
      injected = true;
      if (fault === 'attachment') {
        const connection = originalOpen(filename, options);
        connection.db.prepare('ATTACH DATABASE ? AS donor').run(baseUrl.href);
        expect(connection.db.prepare('SELECT path FROM donor.files').get().path).toBe('main.ts');
        return connection;
      }
      fs.renameSync(target, parked);
      fs.renameSync(candidate, target);
      let connection: { db: AdapterModule.SqliteDatabase; backend: AdapterModule.SqliteBackend };
      try {
        connection = originalOpen(filename, options);
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(/Cannot verify the per-checkout CodeGraph database/);
        openRefused = true;
        throw error;
      } finally {
        fs.renameSync(target, candidate);
        fs.renameSync(parked, target);
      }
      moved = connection.db.hasMovedFromPath?.();
      return connection;
    });
    try {
      expect(() => {
        const graph = CodeGraph.openSync(standalone, { readOnly: true });
        graph.close();
      }).toThrow(/Cannot verify the per-checkout CodeGraph database/);
      expect(injected).toBe(true);
      if (native && fault === 'swap and restore') expect(openRefused || moved === true).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it.each(['default', 'explicit'])('refuses a replaced database on the cached %s root', async (route) => {
    const root = path.join(tmp, `cached-${route}`);
    const index = path.join(root, '.codegraph');
    const filename = path.join(index, 'codegraph.db');
    const parked = path.join(tmp, `cached-${route}.db`);
    const repository = path.join(tmp, 'store', repo);
    const generation = fs.readFileSync(path.join(repository, 'newest'), 'utf8').trim();
    fs.mkdirSync(index, { recursive: true });
    fs.copyFileSync(path.join(standalone, 'local.ts'), path.join(root, 'local.ts'));
    fs.copyFileSync(path.join(standalone, '.codegraph', 'codegraph.db'), filename);

    const engine = new MCPEngine({ readOnly: true, watch: false });
    const toolName = 'codegraph_explore';
    const args = route === 'default' ? {} : { projectPath: root };
    try {
      await engine.ensureInitialized(route === 'default' ? root : standalone);
      const handler = engine.getToolHandler();
      const ask = () => handler.execute(toolName, { ...args, query: 'standaloneFixture' });
      expect((await ask()).content[0].text).toContain('export function standaloneFixture');
      const description = () => handler.getTools().find(tool => tool.name === toolName)?.description;
      expect(description()).toMatch(/files indexed/);

      fs.renameSync(filename, parked);
      fs.copyFileSync(path.join(repository, 'bases', generation, 'codegraph.db'), filename);
      try {
        const refused = guidance(await ask());
        expect(refused).not.toContain('export function standaloneFixture');
        if (route === 'default') expect(description()).not.toMatch(/files indexed/);
      } finally {
        fs.renameSync(parked, filename);
      }

      expect((await ask()).content[0].text).toContain('export function standaloneFixture');
      expect(description()).toMatch(/files indexed/);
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
