import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import CodeGraph from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import * as callbackSynthesis from '../src/resolution/callback-synthesizer';
import { REACT_ROUTER_LINK_BOUNDARY, REACT_ROUTER_LINK_PASS } from '../src/resolution/react-router-synthesizer';
import { attachImmutableBase } from '../src/shared/attachment';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { priorDerivedReads, type DerivedPartitionUpdate } from '../src/shared/replay-derived-dependencies';
import {
  listDerivedPartitions, ResolutionDependencyCapture, seekDerivedReadsByPartition,
} from '../src/shared/resolution-dependencies';
import { canRetainReactRouterSynthesis } from '../src/shared/scoped-react-router-synthesis';
import { openSharedIndex } from '../src/shared/store';

// A React Router app, a styled(Link) wrapper used from another file, and two files
// with no React Router input: an ordinary script and one that an arm deletes.
const files: Record<string, string> = {
  'package.json': JSON.stringify({ dependencies: { react: '18', 'react-router-dom': '6', 'styled-components': '6' } }),
  'src/routes.tsx': `import { Route, Routes } from 'react-router-dom';
export function AppRoutes() { return <Routes>
  <Route path="/about" element={<div />} />
  <Route path="/alpha" element={<div />} />
</Routes>; }
`,
  // No route serves /beta until the route-change control renames /alpha.
  'src/Home.tsx': `import { Link } from 'react-router-dom';
export function Home() { return <div><Link to="/about">About</Link><Link to="/beta">Beta</Link></div>; }
`,
  'src/About.tsx': `export function About() { return <div>About</div>; }
`,
  'src/NavItem.tsx': `import { Link } from 'react-router-dom';
import styled from 'styled-components';
export const NavItem = styled(Link)\`color: red;\`;
`,
  'src/Nav.tsx': `import { NavItem } from './NavItem';
export function Nav() { return <nav><NavItem to="/alpha">Alpha</NavItem></nav>; }
`,
  'scripts/tool.ts': `export function tool(): number {
  return 1;
}
`,
  'scripts/gone.ts': `export function gone(): number {
  return 3;
}
`,
};

/**
 * The same app with no styled(Link) wrapper: no link scan resolves an import, so the pass reads no
 * workspace. Its footer writes `<FooterLink to>`, which is a link only once FooterLink wraps Link.
 */
const plainFiles: Record<string, string> = {
  ...Object.fromEntries(Object.entries(files).filter(([file]) => !/^src\/Nav(?:Item)?\.tsx$/.test(file))),
  'src/FooterLink.tsx': `export const FooterLink = 'a';
`,
  'src/Footer.tsx': `import { FooterLink } from './FooterLink';
export function Footer() { return <footer><FooterLink to="/alpha">Alpha</FooterLink></footer>; }
`,
};
type Fixture = 'wrapped' | 'plain';
const fixtures: Record<Fixture, Record<string, string>> = { wrapped: files, plain: plainFiles };

type Edit = Record<string, string | null>;
const B = REACT_ROUTER_LINK_BOUNDARY;
const P = REACT_ROUTER_LINK_PASS;

function writeTree(root: string, fixture: Fixture, edit: Edit = {}): void {
  for (const [file, source] of Object.entries({ ...fixtures[fixture], ...edit })) {
    const target = path.join(root, file);
    if (source === null) { fs.rmSync(target, { force: true }); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source);
  }
}

function graphRows(db: SqliteDatabase) {
  return Object.fromEntries(Object.entries({
    files: ['modified_at', 'indexed_at'], nodes: ['rowid', 'updated_at'], edges: ['id'],
    unresolved_refs: ['id'], object_members: ['id'], synthesis_inputs: [],
  }).map(([table, omit]) => {
    const columns = db.prepare(`PRAGMA main.table_info(${table})`).all()
      .map(({ name }) => name as string).filter(name => !omit.includes(name)).join(', ');
    return [table, db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`).all()];
  }));
}

/** React Router links in publication order: the keyed overlay's logical order, else row order. */
function orderedLinks(db: SqliteDatabase) {
  const ordered = db.prepare("SELECT 1 FROM temp.sqlite_schema WHERE name = 'logical_edge_order'").get();
  const position = ordered ? 'o.ordinal' : 'abs(e.id)';
  return db.prepare(`SELECT s.file_path AS sourceFile, s.name AS sourceName, t.file_path AS targetFile,
    t.name AS targetName, e.kind, e.line, e.col, e.provenance, e.metadata
    FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    ${ordered ? 'LEFT JOIN temp.logical_edge_order o ON o.id = e.id' : ''}
    WHERE json_extract(e.metadata, '$.synthesizedBy') = 'react-router-link' ORDER BY ${position}`).all();
}

/** Every React Router link partition with its reads; `layered` reads a published overlay over its base. */
function linkReads(db: SqliteDatabase, layered: boolean) {
  const partitions = new Set(listDerivedPartitions(db, 'main', B, P));
  if (layered) for (const partition of listDerivedPartitions(db, 'base', B, P)) partitions.add(partition);
  const view = layered ? priorDerivedReads(db, 'main') : undefined;
  return [...partitions].sort().map(partition => [partition,
    [...(view ? view.byPartition(B, P, partition) : seekDerivedReadsByPartition(db, 'main', B, P, partition))]
      .map(read => `${read.lookupKind}|${read.lookupKey}|${read.empty ? 1 : 0}`).sort()] as const)
    .filter(([, reads]) => reads.length > 0);
}

async function freshIndex(root: string, fixture: Fixture, edit: Edit, captureRawFacts: boolean): Promise<CodeGraph> {
  fs.mkdirSync(root, { recursive: true });
  writeTree(root, fixture, edit);
  const fresh = await CodeGraph.init(root, { silent: true });
  expect(await fresh.indexAll(captureRawFacts ? { captureRawFacts: true, captureReferenceWitnesses: true } : undefined))
    .toMatchObject({ success: true, filesErrored: 0 });
  return fresh;
}

// Ordinary edits of a file with no React Router input keep the keyed route.
const keyedArms: { name: string; fixture: Fixture; edit: Edit }[] = [
  { name: 'a body edit', fixture: 'wrapped', edit: { 'scripts/tool.ts': files['scripts/tool.ts']!.replace('return 1', 'return 2') } },
  { name: 'an edit that changes its own reads', fixture: 'wrapped',
    edit: { 'scripts/tool.ts': `// not styled\n${files['scripts/tool.ts']!.replace('return 1', 'return 2')}` } },
  // With a workspace read, a deletion leaves on the gate's separate workspace rule.
  { name: 'a deletion', fixture: 'plain', edit: { 'scripts/gone.ts': null } },
];

// Controls: each edit meets the changed file's own React Router inputs, so retaining
// the old proposal stream would publish a graph that a fresh index does not have.
const controlArms: { name: string; fixture: Fixture; edit: Edit }[] = [
  { name: 'a file gains a link', fixture: 'wrapped', edit: { 'src/About.tsx': `import { Link } from 'react-router-dom';
export function About() { return <div><Link to="/alpha">Alpha</Link></div>; }
` } },
  // Home keeps its name and line, so its node ID: a retained proposal would still name it.
  { name: 'a page drops its links', fixture: 'wrapped', edit: { 'src/Home.tsx': `import { Link } from 'react-router-dom';
export function Home() { return <div>Home</div>; }
` } },
  // The renamed route is the one Home's second link names: a retained stream lacks that edge.
  { name: 'a route path changes', fixture: 'wrapped', edit: { 'src/routes.tsx': files['src/routes.tsx']!.replace('"/alpha"', '"/beta"') } },
  { name: 'a styled(Link) wrapper stops wrapping Link', fixture: 'wrapped', edit: { 'src/NavItem.tsx': `import styled from 'styled-components';
export const NavItem = styled.a\`color: red;\`;
` } },
  // The app's first wrapper: no earlier scan read the file that uses it.
  { name: 'a file becomes a styled(Link) wrapper', fixture: 'plain', edit: { 'src/FooterLink.tsx': `import { Link } from 'react-router-dom';
import styled from 'styled-components';
export const FooterLink = styled(Link)\`color: red;\`;
` } },
];

const shared: { directory?: string; bases?: Record<Fixture, { root: string; generation: string }> } = {};

beforeAll(async () => {
  const directory = shared.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-react-router-scope-'));
  const config = path.join(directory, 'config');
  const store = path.join(directory, 'store');
  const repos = { wrapped: 'github.com/example/react-router-scope', plain: 'github.com/example/react-router-plain' };
  const roots = { wrapped: path.join(directory, 'wrapped'), plain: path.join(directory, 'plain') };
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
    store, repositories: (['wrapped', 'plain'] as const).map(fixture => (
      { repo: repos[fixture], sourceClone: roots[fixture], defaultBranch: 'main' })),
  }));
  const scorer = vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    const bases = {} as Record<Fixture, { root: string; generation: string }>;
    for (const fixture of ['wrapped', 'plain'] as const) {
      const root = roots[fixture];
      fs.mkdirSync(root);
      writeTree(root, fixture);
      git(root, ['init', '-q', '--initial-branch=main']);
      git(root, ['config', 'core.autocrlf', 'false']);
      git(root, ['remote', 'add', 'origin', `https://${repos[fixture]}.git`]);
      git(root, ['add', '.']);
      git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
      bases[fixture] = { root, generation: (await buildBase(repos[fixture])).generation };
    }
    shared.bases = bases;
  } finally {
    scorer.mockRestore();
  }
}, 120_000);

afterAll(() => {
  vi.unstubAllEnvs();
  if (shared.directory) fs.rmSync(shared.directory, { recursive: true, force: true });
});

/** Sync one edit in its own worktree of the fixture; check the published graph against a fresh index. */
async function syncArm(name: string, fixture: Fixture, edit: Edit, keyed: boolean): Promise<void> {
  const { directory, bases } = shared;
  if (!directory || !bases) throw new Error('The fixture bases were not built');
  const { root, generation } = bases[fixture];
  const slug = name.replace(/\W+/g, '-');
  const location = path.join(directory, slug);
  git(root, ['worktree', 'add', '--detach', location, 'HEAD']);
  const checkout = sharedCheckout(location);
  if (!checkout) throw new Error(`Missing shared checkout for ${name}`);
  const scorer = vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    expect(await initShared(checkout)).toBe(generation);
    writeTree(location, fixture, edit);

    const actualReplay = replay.replayOverlay;
    const runs: replay.OverlayReplay[] = [];
    const observe = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
      const result = await actualReplay({ ...options, measureReplayWork: true });
      runs.push(result);
      return result;
    });
    const fullSynthesis = vi.spyOn(callbackSynthesis, 'synthesizeCallbackEdges');
    let fullSyntheses: number;
    try {
      expect(await syncShared(checkout)).toBe(generation);
      fullSyntheses = fullSynthesis.mock.calls.length;
    } finally {
      fullSynthesis.mockRestore();
      observe.mockRestore();
    }
    expect(runs).toHaveLength(1);

    const { connection, status } = openSharedIndex(checkout);
    if (!connection) throw new Error(`The published graph did not open (${status.state})`);
    const fresh = await freshIndex(path.join(directory, `${slug}-fresh`), fixture, edit, false);
    const captured = await freshIndex(path.join(directory, `${slug}-reads`), fixture, edit, true);
    try {
      const published = connection.getDb();
      expect(graphRows(published), 'graph').toEqual(graphRows(fresh['db'].getDb()));
      expect(orderedLinks(published), 'link order').toEqual(orderedLinks(fresh['db'].getDb()));
      if (!keyed) return;
      const execution = runs[0]!.replayWork.dependencyExecution;
      expect(execution, execution?.reason).toMatchObject({ route: 'keyed', donorBytes: 0 });
      expect(fullSyntheses, 'whole-graph syntheses').toBe(0);
      expect(runs[0]!.publication?.kind).toBe('patched');
      // The next edit's gate reads these partitions: they must be the fresh index's.
      expect(linkReads(published, true), 'link reads').toEqual(linkReads(captured['db'].getDb(), false));
    } finally {
      captured.close();
      fresh.close();
      connection.close();
    }
  } finally {
    scorer.mockRestore();
  }
}

for (const arm of keyedArms) {
  it.runIf(process.platform === 'linux')(`keeps an unrelated file's edit keyed in a React Router project: ${arm.name}`,
    () => syncArm(arm.name, arm.fixture, arm.edit, true), 120_000);
}

for (const arm of controlArms) {
  it.runIf(process.platform === 'linux')(`matches a fresh index when an edit meets a file's own React Router inputs: ${arm.name}`,
    () => syncArm(arm.name, arm.fixture, arm.edit, false), 120_000);
}

it('re-derives only the changed file\'s own wrapper and link reads, with no whole scan', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-react-router-scope-unit-'));
  const stage = createDatabase(':memory:').db;
  const graphs: CodeGraph[] = [];
  const edit: Edit = {
    'scripts/tool.ts': `// not styled\n${files['scripts/tool.ts']!.replace('return 1', 'return 2')}`,
    'scripts/gone.ts': null,
  };
  try {
    // The plain app: with no workspace read, the gate's separate workspace rule keeps out of a deletion.
    const before = await freshIndex(path.join(directory, 'before'), 'plain', {}, true);
    graphs.push(before);
    const after = await freshIndex(path.join(directory, 'after'), 'plain', edit, true);
    graphs.push(after);
    const base = path.join(directory, 'base.db');
    before['db'].getDb().prepare('VACUUM INTO ?').run(base);
    attachImmutableBase(stage, base);
    new ResolutionDependencyCapture(stage).seal();
    const priorReads = priorDerivedReads(stage, 'main');
    const context = after['resolver'].getResolutionContext();
    const changedFiles = Object.keys(edit);
    const collected: DerivedPartitionUpdate[] = [];
    expect(await canRetainReactRouterSynthesis({
      context: { ...context, getAllFiles() { throw new Error('Unexpected file inventory read'); },
        getNodesByKind() { throw new Error('Unexpected node population read'); } },
      priorReads, changedFiles, changedNodes: [],
      changedLookups: changedFiles.map(key => ({ kind: 'source', key })), onYield: () => undefined,
      collect: update => collected.push(update),
    })).toBe(true);

    const expected = linkReads(after['db'].getDb(), false);
    const actual = new Map(linkReads(before['db'].getDb(), false));
    for (const update of collected) {
      expect(update).toMatchObject({ boundary: B, pass: P });
      expect(changedFiles.some(file => update.partition === `wrapper:${file}` || update.partition === `link:${file}`),
        update.partition).toBe(true);
      actual.set(update.partition, update.reads.map(read => `${read.lookupKind}|${read.lookupKey}|${read.empty ? 1 : 0}`).sort());
    }
    expect([...actual].filter(([, reads]) => reads.length > 0).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      .toEqual(expected);
    // The retained proof changed some reads: the deleted file's and the new 'styled' word.
    expect(collected.map(update => update.partition).sort()).toEqual(expect.arrayContaining([
      'wrapper:scripts/gone.ts', 'wrapper:scripts/tool.ts',
    ]));
  } finally {
    stage.close();
    for (const graph of graphs) graph.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 120_000);
