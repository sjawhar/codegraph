import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import * as callbackSynthesis from '../src/resolution/callback-synthesizer';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import { REACT_ROUTER_LINK_BOUNDARY, REACT_ROUTER_LINK_PASS } from '../src/resolution/react-router-synthesizer';
import { attachImmutableBase } from '../src/shared/attachment';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { priorDerivedReads } from '../src/shared/replay-derived-dependencies';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { canRetainReactRouterSynthesis } from '../src/shared/scoped-react-router-synthesis';
import * as reactRouterRetention from '../src/shared/scoped-react-router-synthesis';
import { planScopedEmitterSynthesis } from '../src/shared/scoped-synthesis';
import { openSynthesisProposalReceipt } from '../src/shared/synthesis-proposals';
import { openSharedIndex } from '../src/shared/store';

it('retains ordered React Router links across unrelated Go and YAML edits while a missed import can invalidate retention', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-react-router-'));
  const stage = createDatabase(':memory:').db;
  const graphs: CodeGraph[] = [];
  const missing = 'src/links.test.ts';
  const routeFixture = 'src/a.test.tsx';
  const wrapper = 'src/WrappedLink.tsx';
  const changedFiles = ['worker.go', 'config.yaml'];
  const onYield = () => undefined;
  async function index(name: string, edited: boolean, addImportTarget = false): Promise<CodeGraph> {
    const checkout = path.join(root, name);
    fs.mkdirSync(path.join(checkout, 'src'), { recursive: true });
    const write = (file: string, text: string) => fs.writeFileSync(path.join(checkout, file), text);
    write('package.json', JSON.stringify({ dependencies: { react: '18', 'react-router-dom': '6' } }));
    write(routeFixture, `import { Link, Route } from 'react-router-dom';
export function TestRoutes() { return <Route path="/same" element={<div />} />; }
export function TestMenu() { return <Link to="/other" />; }
`);
    write('src/routes.tsx', `import { Route, Routes } from 'react-router-dom';
export function AppRoutes() { return <Routes>
  <Route path="/same" element={<div />} />
  <Route path="/other" element={<div />} />
  <Route path="/configured" element={<div />} />
</Routes>; }
`);
    write(wrapper, `import { Link } from 'react-router-dom';
import styled from 'styled-components';
export default styled(Link);
`);
    write('src/Menu.tsx', `import WrappedLink from './WrappedLink';
import { paths } from './links.test';
const Link = WrappedLink;
export function Menu() { return <>
  <WrappedLink to="/same" />
  <Link to="/other" />
  <Link to={paths.nav.href()} />
</>; }
`);
    write('worker.go', `package worker\nfunc Worker() int { return ${edited ? '2' : '1'} }\n`);
    write('config.yaml', `worker: ${edited ? 'after' : 'before'}\n`);
    if (addImportTarget) write(missing, "export const paths = { nav: { href: () => '/configured' } };\n");
    const graph = await CodeGraph.init(checkout, { silent: true });
    graphs.push(graph);
    expect(await graph.indexAll({ captureRawFacts: !edited, captureReferenceWitnesses: !edited }))
      .toMatchObject({ success: true, filesErrored: 0 });
    return graph;
  }

  try {
    const before = await index('before', false);
    const after = await index('after', true);
    const withImport = await index('with-import', true, true);
    const queryLinks = (graph: CodeGraph) => graph['db'].getDb().prepare(`
      SELECT e.source, e.target, t.file_path AS targetFile, json_extract(e.metadata, '$.href') AS href
      FROM edges e JOIN nodes t ON t.id = e.target
      WHERE json_extract(e.metadata, '$.synthesizedBy') = 'react-router-link' ORDER BY e.rowid`).all();
    const links = queryLinks(before);
    expect(links).toMatchObject([{ targetFile: routeFixture, href: '/same' }, { href: '/other' }]);
    expect(queryLinks(after)).toEqual(links);
    expect(queryLinks(withImport)).toMatchObject([
      { targetFile: routeFixture, href: '/same' }, { href: '/other' }, { href: '/configured' },
    ]);
    const base = path.join(root, 'base.db');
    before['db'].getDb().prepare('VACUUM INTO ?').run(base);
    attachImmutableBase(stage, base);
    new ResolutionDependencyCapture(stage).seal();
    const priorReads = priorDerivedReads(stage, 'main');
    const context = after['resolver'].getResolutionContext();
    const untouched = {
      context: { ...context, getAllFiles() { throw new Error('Unexpected file inventory read'); },
        getNodesByKind() { throw new Error('Unexpected node population read'); } },
      priorReads, changedFiles, changedNodes: [],
      changedLookups: changedFiles.map(key => ({ kind: 'source', key })), onYield,
    };
    expect(await canRetainReactRouterSynthesis(untouched)).toBe(true);
    expect(await canRetainReactRouterSynthesis({ ...untouched, changedFiles: [routeFixture] })).toBe(false);
    expect(await canRetainReactRouterSynthesis({ ...untouched, changedFiles: [wrapper] })).toBe(false);

    const contact = [...priorReads.byLookup(REACT_ROUTER_LINK_BOUNDARY, REACT_ROUTER_LINK_PASS, 'path-exists', missing)];
    expect(contact).toMatchObject([{ empty: true }]);
    const affected = {
      ...untouched, context: withImport['resolver'].getResolutionContext(), changedFiles: [...changedFiles, missing],
      changedNodes: withImport['queries'].getNodesByFile(missing),
      changedLookups: [...untouched.changedLookups,
        { kind: 'path-exists', key: missing }, { kind: 'source', key: missing },
        { kind: 'graph-file', key: missing }, { kind: 'source-order', key: '' }],
    };
    expect(await canRetainReactRouterSynthesis(affected)).toBe(false);
    expect(await canRetainReactRouterSynthesis({ ...affected, priorReads: {
      ...priorReads,
      byLookup(boundary, pass, kind, key) {
        return kind === 'path-exists' && key === missing ? [] : priorReads.byLookup(boundary, pass, kind, key);
      },
    } })).toBe(true);

    const proposals = openSynthesisProposalReceipt(stage, SYNTH_PASSES.map(({ name }) => name));
    expect(proposals).toBeDefined();
    const { source, target } = links[0] as { source: string; target: string };
    const retained = proposals!.seek(source, target)?.find(proposal => proposal.pass === REACT_ROUTER_LINK_PASS);
    expect(retained?.edge.metadata?.href).toBe('/same');
    const arbitration = await planScopedEmitterSynthesis(after['queries'], context, {
      changedFiles, changedLookups: untouched.changedLookups, prior: priorReads, seekProposals: proposals!.seek,
      previousContext: before['resolver'].getResolutionContext(), competingPairs: [{ source, target }],
      registryUpdates: [{ source, target, pass: 'nextLinkEdges', proposals: [{
        ...retained!, pass: 'nextLinkEdges', edge: { ...retained!.edge, metadata: { synthesizedBy: 'next-link' } },
      }] }],
    }, onYield);
    expect(arbitration.pairs).toMatchObject([{
      source, target, beforeProposal: { pass: REACT_ROUTER_LINK_PASS }, afterProposal: { pass: 'nextLinkEdges' },
    }]);
  } finally {
    stage.close();
    for (const graph of graphs) graph.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 90_000);

function orderedLinkPayloads(db: SqliteDatabase, order: 'base' | 'published' | 'fresh') {
  const position = order === 'published' ? 'o.ordinal' : order === 'base' ? 'abs(e.id)' : 'e.id';
  const rows = db.prepare(`SELECT ${position} AS ordinal,
    e.source, e.target, s.file_path AS sourceFile, s.name AS sourceName,
    t.file_path AS targetFile, t.name AS targetName, e.kind, e.line, e.col, e.provenance, e.metadata
    FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    ${order === 'published' ? 'LEFT JOIN temp.logical_edge_order o ON o.id = e.id' : ''}
    WHERE json_extract(e.metadata, '$.synthesizedBy') = 'react-router-link'
    ORDER BY ${position}`).all();
  expect(new Set(rows.map(row => row.ordinal)).size).toBe(rows.length);
  return rows.map(({ ordinal, metadata, ...payload }) => {
    expect(Number.isSafeInteger(ordinal)).toBe(true);
    return { ...payload, metadata: JSON.parse(metadata) };
  });
}

it.runIf(process.platform === 'linux')('publishes ordered React Router links through keyed sync after an unrelated Go edit', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-react-router-sync-'));
  const root = path.join(directory, 'checkout');
  const controlRoot = path.join(directory, 'without-retention');
  const freshRoot = path.join(directory, 'fresh');
  const config = path.join(directory, 'config');
  const store = path.join(directory, 'store');
  const repo = 'github.com/example/react-router-sync';
  const files = {
    'package.json': JSON.stringify({ dependencies: { react: '18', 'react-router-dom': '6' } }),
    'routes.tsx': `import { Route, Routes } from 'react-router-dom';
export function AppRoutes() { return <Routes>
  <Route path="/alpha" element={<div />} />
  <Route path="/zulu" element={<div />} />
</Routes>; }
`,
    'Menu.tsx': `import { Link } from 'react-router-dom';
export function Menu() { return <>
  <Link to="/zulu" />
  <Link to="/alpha" />
</>; }
`,
    'go.mod': 'module example.com/worker\n\ngo 1.22\n',
    'worker.go': `package worker
func before() {}
func after() {}
func work() { before() }
`,
  };
  const edited = files['worker.go'].replace('{ before() }', '{ after() }');
  const expectedLinks = ['/zulu', '/alpha'].map((href, index) => ({
    sourceFile: 'Menu.tsx', sourceName: 'Menu', targetFile: 'routes.tsx', targetName: href,
    kind: 'navigates', line: index + 3, provenance: 'heuristic',
    metadata: { synthesizedBy: 'react-router-link', href, navMethod: 'link', registeredAt: `Menu.tsx:${index + 3}` },
  }));
  const scorer = vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    fs.mkdirSync(root);
    fs.mkdirSync(freshRoot);
    fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
    vi.stubEnv('XDG_CONFIG_HOME', config);
    vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
    vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
    fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
      store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
    }));
    for (const [file, source] of Object.entries(files)) fs.writeFileSync(path.join(root, file), source);
    git(root, ['init', '-q', '--initial-branch=main']);
    git(root, ['config', 'core.autocrlf', 'false']);
    git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
    git(root, ['add', '.']);
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
    git(root, ['worktree', 'add', '--detach', controlRoot, 'HEAD']);

    const { generation } = await buildBase(repo);
    function reopen(checkout: SharedCheckout, differences: number) {
      const { connection, status } = openSharedIndex(checkout);
      try {
        expect(status).toMatchObject({ state: 'ready', generation, differences });
        if (!connection) throw new Error('Missing published React Router graph');
        return orderedLinkPayloads(connection.getDb(), differences ? 'published' : 'base');
      } finally {
        connection?.close();
      }
    }

    async function syncEdit(location: string, disableRetention: boolean) {
      const checkout = sharedCheckout(location);
      if (!checkout) throw new Error('Missing shared React Router checkout');
      expect(await initShared(checkout)).toBe(generation);
      expect(reopen(checkout, 0)).toMatchObject(expectedLinks);
      fs.writeFileSync(path.join(location, 'worker.go'), edited);
      expect(git(location, ['diff', '--name-only']).trim()).toBe('worker.go');

      const actualReplay = replay.replayOverlay;
      const runs: replay.OverlayReplay[] = [];
      const observe = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
        const result = await actualReplay({ ...options, measureReplayWork: true });
        runs.push(result);
        return result;
      });
      const fullSynthesis = vi.spyOn(callbackSynthesis, 'synthesizeCallbackEdges');
      const retention = disableRetention
        ? vi.spyOn(reactRouterRetention, 'canRetainReactRouterSynthesis').mockResolvedValue(false)
        : undefined;
      try {
        expect(await syncShared(checkout)).toBe(generation);
        expect(runs).toHaveLength(1);
        return { checkout, result: runs[0]!, fullSyntheses: fullSynthesis.mock.calls.length };
      } finally {
        retention?.mockRestore();
        fullSynthesis.mockRestore();
        observe.mockRestore();
      }
    }

    // Disable only the retention decision. Sync still runs the actual unscoped fallback.
    const control = await syncEdit(controlRoot, true);
    expect(control.result.replayWork.dependencyExecution).toMatchObject({
      route: 'fallback', reason: `unproved-synthesis-passes: ${REACT_ROUTER_LINK_PASS}`,
    });
    expect(control.result.publication).toBeUndefined();
    expect(control.fullSyntheses).toBe(1);

    const keyed = await syncEdit(root, false);
    const execution = keyed.result.replayWork.dependencyExecution;
    expect(execution, execution?.reason).toMatchObject({ route: 'keyed', donorBytes: 0 });
    expect(execution!.producerVisits).toBeGreaterThan(0);
    expect(execution!.exactAttempts).toBeGreaterThan(0);
    expect(keyed.result.publication?.kind).toBe('patched');
    expect(keyed.fullSyntheses).toBe(0);
    const published = reopen(keyed.checkout, 1);

    for (const file of Object.keys(files)) fs.copyFileSync(path.join(root, file), path.join(freshRoot, file));
    const fresh = await CodeGraph.init(freshRoot, { silent: true });
    try {
      expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
      const standalone = orderedLinkPayloads(fresh['db'].getDb(), 'fresh');
      expect(standalone).toMatchObject(expectedLinks);
      expect(published).toEqual(standalone);
    } finally {
      fresh.close();
    }
  } finally {
    scorer.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 120_000);
