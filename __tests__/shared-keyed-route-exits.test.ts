// D1 (R9 repair plan 1.3 and section 5, PR b1): every exit from the keyed
// route is one of three kinds. An edit-shape exit throws under vitest unless
// the pending list holds it (strict), is recorded and continues in census mode,
// and continues in production; a typed exit (ruling 136 §5) is recorded in
// every mode. Census lines go to <dir>/exits-<pid>.jsonl.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase } from '../src/db/sqlite-adapter';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import { DEPENDENCY_POSTINGS } from '../src/shared/resolution-dependencies';
import { overlayPath } from '../src/shared/store';

const repo = 'github.com/example/keyed-route-exits';
const providerPath = 'changing_provider.py';
const provider = 'def existing_action():\n    return 1\n';
const reader = 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n';
// review-controls-2 "base caller": the base already has reader.py calling new_action.
const withCall = `${provider}\ndef new_action():\n    return 2\n`;
const bodyEdit = `${provider}\ndef new_action():\n    return 3\n`;
const thisFile = '__tests__/shared-keyed-route-exits.test.ts';
// resolution-dependencies.ts keeps the seal table's name private; the check below proves it exists.
const DEPENDENCY_SEAL = 'resolution_dependency_seal';
const directories: string[] = [];

beforeEach(() => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

/** A shared checkout with an established keyed predecessor; the setup's own exits go to a census of their own. */
async function fixture(background: number, additional: Record<string, string> = {}) {
  const directory = scratch('codegraph-keyed-route-exits-');
  const root = path.join(directory, 'checkout');
  const store = path.join(directory, 'store');
  const config = path.join(directory, 'config');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', path.join(directory, 'setup-census'));
  fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
    store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
  }));
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  const files: Record<string, string> = { 'reader.py': reader, [providerPath]: provider,
    'go.mod': 'module example.com/background\n\ngo 1.22\n', ...additional };
  for (let i = 0; i < background; i++) {
    files[`background${i}.go`] = `package background\nfunc background${i}() { unrelatedTarget${i}() }\n`;
  }
  for (const [file, source] of Object.entries(files)) fs.writeFileSync(path.join(root, file), source);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  for (let i = 0; i < background; i++) {
    fs.writeFileSync(path.join(root, `established${i}.go`), `package background\nfunc unrelatedTarget${i}() {}\n`);
  }
  expect(await syncShared(checkout)).toBe(generation);
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', undefined);
  return { checkout, generation, root, directory };
}

interface CensusLine {
  version: number; class: string; reason: string; condition: string | null; site: string | null;
  sink: string | null; testFile: string | null; testName: string | null; pid: number; inSharedSync: boolean;
}

function census(directory: string): CensusLine[] {
  const file = path.join(directory, `exits-${process.pid}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as CensusLine);
}

test.runIf(process.platform === 'linux')('strict mode throws for the base caller edit shape', async () => {
  const { checkout, root } = await fixture(4, { [providerPath]: withCall });
  expect(process.env.CODEGRAPH_EDIT_SHAPE_CENSUS).toBeUndefined();
  fs.writeFileSync(path.join(root, providerPath), bodyEdit);
  await expect(syncShared(checkout)).rejects.toThrow(/EditShapeFallback: unselected-incident-edge at src\/shared\/replay-dependency-publication\.ts:\d+/);
}, 90_000);

test.runIf(process.platform === 'linux')('a pending entry for the running test silences the throw', async () => {
  const { checkout, generation, root, directory } = await fixture(4, { [providerPath]: withCall });
  // The setup sets these from edit-shape-pending.json; this test stands in for an entry.
  const reached = path.join(directory, 'reached');
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_PENDING', JSON.stringify(['unselected-incident-edge']));
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_REACHED', reached);
  fs.writeFileSync(path.join(root, providerPath), bodyEdit);
  expect(await syncShared(checkout)).toBe(generation);
  expect(fs.readFileSync(reached, 'utf8').split('\n').filter(Boolean)).toContain('unselected-incident-edge');
}, 90_000);

test.runIf(process.platform === 'linux')('census mode records the base caller edit shape and continues', async () => {
  const { checkout, generation, root, directory } = await fixture(4, { [providerPath]: withCall });
  const exits = path.join(directory, 'census');
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', exits);
  fs.writeFileSync(path.join(root, providerPath), bodyEdit);
  expect(await syncShared(checkout)).toBe(generation);
  const lines = census(exits);
  expect(lines.filter(line => line.reason === 'unselected-incident-edge')).toEqual([expect.objectContaining({
    version: 1, class: 'edit-shape', condition: null,
    site: expect.stringMatching(/^src\/shared\/replay-dependency-publication\.ts:\d+$/),
    testFile: thisFile, testName: 'census mode records the base caller edit shape and continues',
    pid: process.pid, inSharedSync: true,
  })]);
}, 90_000);

test.runIf(process.platform === 'linux')('census records a damaged prior dependency receipt as IncompatibleOrDamaged', async () => {
  const { checkout, generation, root, directory } = await fixture(4);
  const overlay = createDatabase(overlayPath(checkout)).db;
  try {
    // Damage: the prior overlay keeps one of its two dependency receipt tables.
    const present = overlay.prepare(`SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name IN (?, ?)
      ORDER BY name`).all(DEPENDENCY_POSTINGS, DEPENDENCY_SEAL) as { name: string }[];
    expect(present.map(row => row.name), 'the established overlay has both receipt tables').toEqual(
      [DEPENDENCY_POSTINGS, DEPENDENCY_SEAL].sort());
    overlay.exec(`DROP TABLE ${DEPENDENCY_SEAL}`);
  } finally { overlay.close(); }
  const exits = path.join(directory, 'census');
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', exits);
  fs.writeFileSync(path.join(root, providerPath), `${provider}\ndef new_action():\n    return 2\n`);
  expect(await syncShared(checkout)).toBe(generation);
  const lines = census(exits).filter(line => line.reason === 'damaged-prior-dependency-receipt');
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    expect(line).toMatchObject({ class: 'IncompatibleOrDamaged', condition: 'verified-corruption',
      site: expect.stringMatching(/^src\/shared\/replay-predecessor-proof\.ts:\d+$/), inSharedSync: true });
  }
}, 90_000);
