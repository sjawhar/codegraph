import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import * as callbackSynthesis from '../src/resolution/callback-synthesizer';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import { REACT_ROUTER_LINK_BOUNDARY, REACT_ROUTER_LINK_PASS } from '../src/resolution/react-router-synthesizer';
import * as routerEvaluator from '../src/resolution/react-router-synthesizer';
import { attachImmutableBase } from '../src/shared/attachment';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { priorDerivedReads } from '../src/shared/replay-derived-dependencies';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { planScopedReactRouterSynthesis } from '../src/shared/scoped-react-router-synthesis';
import * as routerSynthesis from '../src/shared/scoped-react-router-synthesis';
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
  const aliasConfig = 'config/paths.json';
  const changedFiles = ['worker.go', 'config.yaml'];
  const onYield = () => undefined;
  async function index(name: string, edited: boolean, options: {
    addImportTarget?: boolean; padding?: number; removeWrapperAlias?: boolean;
  } = {}): Promise<CodeGraph> {
    const checkout = path.join(root, name);
    fs.mkdirSync(path.join(checkout, 'src'), { recursive: true });
    fs.mkdirSync(path.join(checkout, 'config'));
    const write = (file: string, text: string) => fs.writeFileSync(path.join(checkout, file), text);
    write('package.json', JSON.stringify({ dependencies: { react: '18', 'react-router-dom': '6' } }));
    write('tsconfig.json', JSON.stringify({ extends: './config/paths.json' }));
    write(aliasConfig, JSON.stringify({
      compilerOptions: { baseUrl: '..', paths: { '@wrapper': [options.removeWrapperAlias ? 'src/Missing' : 'src/WrappedLink'] } },
    }));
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
    write('src/Menu.tsx', `import WrappedLink from '@wrapper';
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
    if (options.addImportTarget) write(missing, "export const paths = { nav: { href: () => '/configured' } };\n");
    for (let i = 0; i < (options.padding ?? 0); i++) {
      write(`src/Unrelated${i}.tsx`, `export function Unrelated${i}() { return <Link to="/other" />; }\n`);
    }
    const graph = await CodeGraph.init(checkout, { silent: true });
    graphs.push(graph);
    expect(await graph.indexAll({ captureRawFacts: !edited, captureReferenceWitnesses: !edited }))
      .toMatchObject({ success: true, filesErrored: 0 });
    return graph;
  }

  try {
    const before = await index('before', false);
    const after = await index('after', true);
    const withImport = await index('with-import', true, { addImportTarget: true });
    const withoutAlias = await index('without-alias', true, { removeWrapperAlias: true });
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
    expect(queryLinks(withoutAlias)).toEqual([links[1]]);
    const base = path.join(root, 'base.db');
    before['db'].getDb().prepare('VACUUM INTO ?').run(base);
    attachImmutableBase(stage, base);
    new ResolutionDependencyCapture(stage).seal();
    const priorReads = priorDerivedReads(stage, 'main');
    const context = after['resolver'].getResolutionContext();
    const untouched = {
      queries: after['queries'],
      activePasses: new Set([REACT_ROUTER_LINK_PASS]), wasActive: true, active: true,
      context: { ...context, getAllFiles() { throw new Error('Unexpected file inventory read'); },
        getNodesByKind() { throw new Error('Unexpected node population read'); } },
      priorReads, changedFiles, changedNodes: [],
      changedLookups: changedFiles.map(key => ({ kind: 'source', key })), onYield,
    };
    const retainedPlan = await planScopedReactRouterSynthesis(untouched);
    expect(retainedPlan.settledPasses).toEqual([REACT_ROUTER_LINK_PASS]);
    expect(retainedPlan.work).toEqual({ linkFiles: 0, wrapperFiles: 0, routeAnswers: 0 });
    const legacy = {
      ...untouched, priorReads: {
        ...priorReads,
        byPartition(boundary: string, pass: string, partition: string) {
          if (boundary !== REACT_ROUTER_LINK_BOUNDARY || pass !== REACT_ROUTER_LINK_PASS || partition) {
            return priorReads.byPartition(boundary, pass, partition);
          }
          return [
            { boundary, pass, partition, lookupKind: 'format', lookupKey: '1', empty: false },
            { boundary, pass, partition, lookupKind: 'route-domain', lookupKey: '', empty: false },
          ];
        },
      },
    };
    expect((await planScopedReactRouterSynthesis(legacy)).settledPasses).toEqual([REACT_ROUTER_LINK_PASS]);
    expect(await planScopedReactRouterSynthesis({ ...legacy, changedFiles: [wrapper] }))
      .toMatchObject({ settledPasses: [], incompatibleReceipt: true });

    const contact = [...priorReads.byLookup(REACT_ROUTER_LINK_BOUNDARY, REACT_ROUTER_LINK_PASS, 'path-exists', missing)];
    expect(contact).toMatchObject([{ empty: true }]);
    const affected = {
      ...untouched, context: withImport['resolver'].getResolutionContext(), queries: withImport['queries'],
      changedFiles: [...changedFiles, missing], changedNodes: withImport['queries'].getNodesByFile(missing),
      changedLookups: [...untouched.changedLookups,
        { kind: 'path-exists', key: missing }, { kind: 'source', key: missing },
        { kind: 'graph-file', key: missing }, { kind: 'source-order', key: '' }],
    };
    const recovered = await planScopedReactRouterSynthesis(affected);
    expect(recovered.proposalReplacements).toMatchObject([{ partition: 'link:src/Menu.tsx', proposals: [
      { edge: { metadata: { href: '/same' } } },
      { edge: { metadata: { href: '/other' } } },
      { edge: { metadata: { href: '/configured' } } },
    ] }]);
    const omitted = await planScopedReactRouterSynthesis({ ...affected, priorReads: {
      ...priorReads,
      byLookup(boundary, pass, kind, key) {
        return kind === 'path-exists' && key === missing ? [] : priorReads.byLookup(boundary, pass, kind, key);
      },
    } });
    expect(omitted.proposalReplacements).toEqual([]);

    expect([...priorReads.byLookup(REACT_ROUTER_LINK_BOUNDARY, REACT_ROUTER_LINK_PASS, 'source', aliasConfig)])
      .toMatchObject([{ partition: 'link:src/Menu.tsx', empty: false }]);
    const aliasChange = await planScopedReactRouterSynthesis({
      ...untouched, context: withoutAlias['resolver'].getResolutionContext(), queries: withoutAlias['queries'],
      changedFiles: [aliasConfig], changedLookups: [{ kind: 'source', key: aliasConfig }],
    });
    expect(aliasChange.proposalReplacements).toMatchObject([{ partition: 'link:src/Menu.tsx',
      proposals: [{ edge: { metadata: { href: '/other' } } }],
    }]);

    for (const padding of [8, 32]) {
      const padded = await index(`padding-${padding}`, false, { padding });
      expect(queryLinks(padded)).toHaveLength(links.length + padding);
      expect(padded['queries'].getAllFilePaths().filter(file => file.startsWith('src/Unrelated'))).toHaveLength(padding);
      const paddedStage = createDatabase(':memory:').db;
      try {
        const paddedBase = path.join(root, `base-${padding}.db`);
        padded['db'].getDb().prepare('VACUUM INTO ?').run(paddedBase);
        attachImmutableBase(paddedStage, paddedBase);
        new ResolutionDependencyCapture(paddedStage).seal();
        const keys = priorDerivedReads(paddedStage, 'main');
        const paddedRun = await planScopedReactRouterSynthesis({
          ...affected, priorReads: keys,
          context: { ...affected.context, getAllFiles() { throw new Error('Unexpected file inventory read'); },
            getNodesByKind() { throw new Error('Unexpected node population read'); } },
        });
        expect(paddedRun.work).toEqual(recovered.work);
        expect(paddedRun.proposalReplacements).toEqual(recovered.proposalReplacements);
      } finally {
        paddedStage.close();
      }
    }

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

function orderedLinkPayloads(db: SqliteDatabase, order: 'base' | 'published' | 'checkpoint' | 'fresh') {
  const logicalSchema = order === 'checkpoint' ? 'main' : order === 'published' ? 'temp' : undefined;
  const position = logicalSchema ? 'o.ordinal' : order === 'base' ? 'abs(e.id)' : 'e.id';
  const rows = db.prepare(`SELECT ${position} AS ordinal,
    e.source, e.target, s.file_path AS sourceFile, s.name AS sourceName,
    t.file_path AS targetFile, t.name AS targetName, e.kind, e.line, e.col, e.provenance, e.metadata
    FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    ${logicalSchema ? `LEFT JOIN ${logicalSchema}.logical_edge_order o ON o.id = e.id` : ''}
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
        ? vi.spyOn(routerSynthesis, 'planScopedReactRouterSynthesis').mockResolvedValue({
          settledPasses: [], derivedPartitions: [], proposalReplacements: [], registryUpdates: [],
          work: { linkFiles: 0, wrapperFiles: 0, routeAnswers: 0 },
        })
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

it.runIf(process.platform === 'linux')('publishes changed React Router inputs through keyed sync', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-react-router-inputs-'));
  const root = path.join(directory, 'checkout');
  const config = path.join(directory, 'config');
  const store = path.join(directory, 'store');
  const repo = 'github.com/example/react-router-inputs';
  const menu = `import { Link } from 'react-router-dom';
export function Menu() { return <>
  <Link to="/zulu" />
  <Link to="/alpha" />
</>; }
`;
  const routes = `import { Route, Routes } from 'react-router-dom';
export function AppRoutes() { return <Routes>
  <Route path="/alpha" element={<div />} />
  <Route path="/zulu" element={<div />} />
  <Route path="/item/:id" element={<div />} />
  <Route path="/store/:slug" element={<div />} />
</Routes>; }
`;
  const other = `import { Link } from 'react-router-dom';
export function Other() { return <Link to="/zulu" />; }
`;
  const survivor = `import { Link } from 'react-router-dom';
export function Survivor() { return <Link to="/alpha" />; }
`;
  const details = `import { Link } from 'react-router-dom';
export function Details() { return <Link to="/item/7" />; }
`;
  const files = {
    'package.json': JSON.stringify({ dependencies: { react: '18', 'react-router-dom': '6' } }),
    'Details.tsx': details, 'Menu.tsx': menu, 'Other.tsx': other, 'Survivor.tsx': survivor, 'routes.tsx': routes,
  };
  const scorer = vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const actualReplay = replay.replayOverlay;
  const runs: replay.OverlayReplay[] = [];
  const observe = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
    const result = await actualReplay({ ...options, measureReplayWork: true });
    runs.push(result);
    return result;
  });
  const fullSynthesis = vi.spyOn(callbackSynthesis, 'synthesizeCallbackEdges');
  const fullRouter = vi.spyOn(routerEvaluator, 'reactRouterLinkEdges');
  try {
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
    vi.stubEnv('XDG_CONFIG_HOME', config);
    vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
    vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
    fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
      store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
    }));
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(root, file), text);
    git(root, ['init', '-q', '--initial-branch=main']);
    git(root, ['config', 'core.autocrlf', 'false']);
    git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
    git(root, ['add', '.']);
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('Missing shared React Router checkout');
    const shared = checkout;
    const { generation } = await buildBase(repo);
    expect(await initShared(checkout)).toBe(generation);
    function reopen(differences: number) {
      const { connection, status } = openSharedIndex(shared);
      try {
        expect(status).toMatchObject({ state: 'ready', generation, differences });
        if (!connection) throw new Error('Missing published React Router graph');
        return orderedLinkPayloads(connection.getDb(), differences ? 'published' : 'base');
      } finally {
        connection?.close();
      }
    }
    const base = reopen(0);
    expect(base.map(row => [row.sourceName, row.targetName])).toEqual([
      ['Details', '/item/:id'], ['Menu', '/zulu'], ['Menu', '/alpha'], ['Other', '/zulu'], ['Survivor', '/alpha'],
    ]);

    async function publish(label: string, differences: number, targets: string[][], expectedRouterFiles: number) {
      const snapshots = fs.mkdtempSync(path.join(directory, `${label}-shared-`));
      const trace = path.join(directory, `${label}.jsonl`);
      vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', snapshots);
      vi.stubEnv('CODEGRAPH_TRACE_SHARED_PHASES', trace);
      runs.length = 0;
      fullSynthesis.mockClear();
      fullRouter.mockClear();
      try {
        expect(await syncShared(shared)).toBe(generation);
      } finally {
        vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined);
        vi.stubEnv('CODEGRAPH_TRACE_SHARED_PHASES', undefined);
      }
      expect(runs).toHaveLength(1);
      const result = runs[0]!;
      const execution = result.replayWork.dependencyExecution;
      expect(execution, execution?.reason).toMatchObject({ route: 'keyed', donorBytes: 0 });
      expect(execution!.exactAttempts).toBeGreaterThan(0);
      expect(result.publication?.kind).toBe('patched');
      expect(fullSynthesis).not.toHaveBeenCalled();
      expect(fullRouter).not.toHaveBeenCalled();
      const routerWork = fs.readFileSync(trace, 'utf8').trim().split('\n')
        .map(line => JSON.parse(line)).filter(row => row.phase === 'scoped-react-router-synthesis');
      expect(routerWork).toMatchObject([{ linkFiles: expectedRouterFiles }]);

      const published = reopen(differences);
      expect(published.map(row => [row.sourceName, row.targetName])).toEqual(targets);
      const freshRoot = fs.mkdtempSync(path.join(directory, `${label}-checkout-`));
      for (const file of Object.keys(files)) fs.copyFileSync(path.join(root, file), path.join(freshRoot, file));
      const freshSnapshots = fs.mkdtempSync(path.join(directory, `${label}-fresh-`));
      const fresh = await CodeGraph.init(freshRoot, { silent: true });
      vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', freshSnapshots);
      try {
        expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
        expect(published).toEqual(orderedLinkPayloads(fresh['db'].getDb(), 'fresh'));
        const { connection } = openSharedIndex(shared);
        try {
          compareRows(fresh['db'].getDb(), connection!.getDb(), 'temp', `${label} reopened`, { zero: ['unresolved_refs'] });
        } finally {
          connection?.close();
        }
      } finally {
        fresh.close();
        vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined);
      }
      const linked = '2-resolve-and-link.db';
      const expected = createDatabase(path.join(freshSnapshots, linked), { readOnly: true }).db;
      const actual = createDatabase(path.join(snapshots, linked), { readOnly: true }).db;
      try {
        expect(orderedLinkPayloads(actual, 'checkpoint')).toEqual(orderedLinkPayloads(expected, 'fresh'));
        compareRows(expected, actual, 'main', `${label} resolve-and-link`, { zero: ['unresolved_refs'] });
      } finally {
        actual.close();
        expected.close();
      }
    }

    fs.writeFileSync(path.join(root, 'Menu.tsx'), menu.replace('/alpha', '/pending'));
    const editedTargets = [['Details', '/item/:id'], ['Menu', '/zulu'], ['Other', '/zulu'], ['Survivor', '/alpha']];
    await publish('menu', 1, editedTargets, 1);
    fs.writeFileSync(path.join(root, 'routes.tsx'), routes.replace('/zulu', '/pending').replace('/store/:slug', '/item/:slug'));
    await publish('route', 2, [['Menu', '/pending'], ['Survivor', '/alpha']], 4);
    fs.writeFileSync(path.join(root, 'routes.tsx'), routes);
    await publish('route-revert', 1, editedTargets, 4);
    fs.writeFileSync(path.join(root, 'Menu.tsx'), menu);
    expect(await syncShared(shared)).toBe(generation);
    expect(reopen(0)).toEqual(base);
  } finally {
    observe.mockRestore();
    fullSynthesis.mockRestore();
    fullRouter.mockRestore();
    scorer.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 120_000);

it.runIf(process.platform === 'linux')('activates React Router on a checkout with no indexed JavaScript family files', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-react-router-activation-'));
  const root = path.join(directory, 'checkout');
  const config = path.join(directory, 'config');
  const store = path.join(directory, 'store');
  const repo = 'github.com/example/react-router-activation';
  const scorer = vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const replayOverlay = replay.replayOverlay;
  const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(options =>
    replayOverlay({ ...options, measureReplayWork: true }));
  try {
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
    vi.stubEnv('XDG_CONFIG_HOME', config);
    vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
    vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
    fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
      store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
    }));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ dependencies: { react: '18', 'react-router-dom': '6' } }));
    fs.writeFileSync(path.join(root, 'codegraph.json'), '{"extensions":{".mdx":"go"}}');
    fs.writeFileSync(path.join(root, 'worker.go'),
      'package worker\nfunc helper() int { return 1 }\nfunc Work() int { return helper() }\n');
    fs.writeFileSync(path.join(root, 'guide.mdx'), 'package guide\nfunc Guide() string { return `<Link to="/ready" />` }\n');
    fs.writeFileSync(path.join(root, 'late.mdx'), 'package guide\nfunc Late() string { return "Pending" }\n');
    git(root, ['init', '-q', '--initial-branch=main']);
    git(root, ['config', 'core.autocrlf', 'false']);
    git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
    git(root, ['add', '.']);
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('Missing shared React Router checkout');
    const { generation } = await buildBase(repo);
    expect(await initShared(checkout)).toBe(generation);
    const base = openSharedIndex(checkout).connection;
    try {
      const database = base!.getDb();
      expect(database.prepare('SELECT path, language FROM files ORDER BY path').all()).toEqual([
        { path: 'guide.mdx', language: 'go' }, { path: 'late.mdx', language: 'go' }, { path: 'worker.go', language: 'go' },
      ]);
      expect(orderedLinkPayloads(database, 'base')).toEqual([]);
    } finally {
      base?.close();
    }

    fs.writeFileSync(path.join(root, 'late.mdx'), 'package guide\nfunc Late() string { return `<Link to="/ready" />` }\n');
    expect(await syncShared(checkout)).toBe(generation);
    expect(observed).toHaveBeenCalledTimes(1);
    const passive = await observed.mock.results[0]!.value;
    expect(passive.replayWork.dependencyExecution, passive.replayWork.dependencyExecution?.reason)
      .toMatchObject({ route: 'keyed' });
    const inactive = openSharedIndex(checkout);
    try {
      expect(inactive.status).toMatchObject({ state: 'ready', differences: 1, generation });
      expect(orderedLinkPayloads(inactive.connection!.getDb(), 'published')).toEqual([]);
    } finally {
      inactive.connection?.close();
    }
    observed.mockClear();

    fs.writeFileSync(path.join(root, 'App.tsx'), `import { Link, Route } from 'react-router-dom';
export function AppRoutes() { return <Route path="/ready" element={<div />} />; }
export function Menu() { return <Link to="/ready" />; }
`);
    expect(await syncShared(checkout)).toBe(generation);
    expect(observed).toHaveBeenCalledTimes(1);
    const result = await observed.mock.results[0]!.value;
    const execution = result.replayWork.dependencyExecution;
    expect(execution, result.replayWork.sparsePublicationFallback ?? execution?.reason)
      .toMatchObject({ route: 'keyed', donorBytes: 0 });
    expect(result.publication?.kind).toBe('patched');
    const { connection, status } = openSharedIndex(checkout);
    try {
      expect(status).toMatchObject({ state: 'ready', differences: 2, generation });
      expect(orderedLinkPayloads(connection!.getDb(), 'published')).toMatchObject([
        { sourceFile: 'App.tsx', sourceName: 'Menu', targetFile: 'App.tsx', targetName: '/ready' },
        { sourceFile: 'guide.mdx', sourceName: 'Guide', targetFile: 'App.tsx', targetName: '/ready' },
        { sourceFile: 'late.mdx', sourceName: 'Late', targetFile: 'App.tsx', targetName: '/ready' },
      ]);
    } finally {
      connection?.close();
    }
  } finally {
    observed.mockRestore();
    scorer.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 120_000);
