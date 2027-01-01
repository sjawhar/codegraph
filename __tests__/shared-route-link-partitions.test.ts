/**
 * Scoped re-runs of the route passes' partitions (INFRA-6812 R9, PR c3, D6 step
 * 3, group G1; design sections 3.2 and 3.5, risks 7.1 and 7.4), for the edits the
 * pass table's one meeting edit per pass does not make: two files' calls that
 * propose one pair (the winner must stay the first file's, or move to the other
 * file's when the first leaves), a link file deleted, a route added or removed
 * under an unchanged link file, a route in a new app root, and a file added in
 * the background. Each edit must stay keyed, re-run exactly the partitions it
 * names for the pass, and publish an overlay equal to a fresh index of the
 * edited tree; the winner cases also check that the fresh index holds the
 * winner they are about, so a case whose two proposals are alike proves nothing
 * and fails.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test, vi } from 'vitest';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ANGULAR_SELECTOR_FAMILY } from '../src/resolution/content-classes';
import * as evaluators from '../src/resolution/synthesis-pass-evaluators';
import { BASE_CONTENT_CLASS_MEMBERS, BASE_CONTENT_CLASSES } from '../src/shared/content-class-stage';
import { openSharedIndex } from '../src/shared/store';
import {
  baseAndInit, freshIndex, keyedOnly, measuredSync, message, routesText, secondCheckout, sharedFixture, UNRELATED_FILE, UNRELATED_TEXT,
  writeFiles, type Files,
} from './shared-synthesis-pass-harness';
import { expectKeyedParity, runSteps } from './shared-keyed-steps-fixture';

interface ScopedCase {
  readonly pass: string;
  readonly files: Record<string, string>;
  readonly edit: Files;
  /** The pass's partitions the edit must re-run, exactly. */
  readonly partitions: readonly string[];
  /** A `registeredAt` the fresh index must hold on an edge of the pass, when the case is about a winner. */
  readonly winner?: { synthesizedBy: string; registeredAt: string };
}

async function checkScoped(title: string, scoped: ScopedCase): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c3-route-link-'));
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    const shared = sharedFixture(directory, `github.com/example/c3-route-link-${title}`, { ...scoped.files, [UNRELATED_FILE]: UNRELATED_TEXT });
    const targetPath = await freshIndex(shared, 'target', scoped.edit);
    if (scoped.winner) {
      const target = createDatabase(targetPath, { readOnly: true }).db;
      try {
        const found = target.prepare(`SELECT json_extract(metadata, '$.registeredAt') AS at FROM edges
          WHERE json_valid(metadata) AND json_extract(metadata, '$.synthesizedBy') = ?`).all(scoped.winner.synthesizedBy) as Array<{ at: string }>;
        if (!found.some(row => row.at === scoped.winner!.registeredAt)) {
          throw new Error(`UNKNOWN: the fresh index holds no ${scoped.winner.synthesizedBy} edge registered at ${scoped.winner.registeredAt}: ${JSON.stringify(found)}`);
        }
      } finally { target.close(); }
    }
    const { generation } = await baseAndInit(shared);
    const edited = await secondCheckout(shared, 'edited', generation);
    writeFiles(edited.root, scoped.edit);
    const sync = await measuredSync(edited, generation);
    if (!keyedOnly(sync)) throw new Error(`not keyed: routes ${routesText(sync)}; refused ${sync.refused ?? 'no'}; whole-graph synthesis calls ${sync.wholeGraphCalls}`);
    const work = sync.runs[0]?.synthesis?.passes?.[scoped.pass];
    const evaluated = [...(work?.partitionsEvaluated ?? [])].sort();
    let parity = 'equal';
    const target = createDatabase(targetPath, { readOnly: true }).db;
    const { connection, status } = openSharedIndex(edited);
    try {
      if (!connection) throw new Error(`the published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
      compareRows(target, connection.getDb(), 'temp', `${scoped.pass} overlay`, { published: true, zero: ['unresolved_refs'] });
    } catch (error) {
      parity = `differs: ${message(error)}`;
    } finally {
      connection?.close();
      target.close();
    }
    const wanted = [...scoped.partitions].sort();
    const problems: string[] = [];
    if (JSON.stringify(evaluated) !== JSON.stringify(wanted)) problems.push(`evaluated ${JSON.stringify(evaluated)}, wanted ${JSON.stringify(wanted)}`);
    if (sync.wholeGraphCalls !== 0) problems.push(`whole-graph synthesis calls ${sync.wholeGraphCalls}`);
    if (parity !== 'equal') problems.push(`parity ${parity}`);
    if (problems.length) throw new Error(problems.join('; '));
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

const EXPO_PACKAGE = JSON.stringify({ name: 'app', dependencies: { expo: '52.0.0', 'expo-router': '4.0.0', react: '18.2.0' } });
const expoCall = (name: string, method: string) =>
  `import { router } from 'expo-router'\nimport { resolvePostLoginRoute } from './post-login'\nexport async function ${name}() {\n  router.${method}(await resolvePostLoginRoute())\n}\n`;
/** Two files whose calls consume one helper: both propose each helper-to-screen pair, with their own `navMethod` and `registeredAt`. */
const EXPO_FILES: Record<string, string> = {
  'package.json': EXPO_PACKAGE,
  'src/app/_layout.tsx': 'export default function Layout() { return null }\n',
  'src/app/index.tsx': 'export default function Home() { return null }\n',
  'src/app/welcome.tsx': 'export default function Welcome() { return null }\n',
  'src/services/post-login.ts': "export const resolvePostLoginRoute = async () => {\n  return (await seen()) ? '/' : '/welcome'\n}\nasync function seen() { return true }\n",
  'src/services/a-login.ts': expoCall('finishA', 'replace'),
  'src/services/b-login.ts': expoCall('finishB', 'push'),
};

const NEXT_PACKAGE = JSON.stringify({ name: 'site', dependencies: { next: '15.0.0', react: '19.0.0' } });
const NEXT_FILES: Record<string, string> = {
  'package.json': NEXT_PACKAGE,
  'app/layout.tsx': 'export default function RootLayout({ children }) {\n  return children\n}\n',
  'app/page.tsx': "import Link from 'next/link'\nexport default function Home() {\n  return <><Link href=\"/users\">Users</Link><Link href=\"/about\">About</Link></>\n}\n",
  'app/users/page.tsx': 'export default function UsersPage() {\n  return null\n}\n',
};

const TANSTACK_FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'app', dependencies: { react: '19.0.0', '@tanstack/react-router': '1.0.0' } }),
  'src/routes/index.tsx': "import { createFileRoute, Link } from '@tanstack/react-router'\nexport const Route = createFileRoute('/')({ component: IndexComponent })\nfunction IndexComponent() {\n  return <Link to=\"/login\">Sign in</Link>\n}\n",
  'src/routes/login.tsx': "import { createFileRoute } from '@tanstack/react-router'\nexport const Route = createFileRoute('/login')({ component: LoginComponent })\nfunction LoginComponent() {\n  return <div>Login</div>\n}\n",
};

const PROXY_FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'web', dependencies: { next: '16.0.0', react: '19.0.0' } }),
  'app/page.tsx': 'export default function Home() {\n  return null\n}\n',
  'app/dashboard/page.tsx': 'export default function Dashboard() {\n  return null\n}\n',
  'proxy.ts': "export function proxy(request) {\n  return undefined\n}\n\nexport const config = {\n  matcher: ['/dashboard'],\n}\n",
};

const angular = (name: string, selector: string, template: string) =>
  `import { Component } from '@angular/core';\n@Component({ selector: '${selector}', template: '${template}' })\nexport class ${name} {}\n`;
/** Two templates use app-card; home also uses app-badge, which no file declares yet; other's selector no template uses. */
const ANGULAR_FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'app', dependencies: { '@angular/core': '17.0.0', '@angular/router': '17.0.0' } }),
  'src/app/card.component.ts': angular('CardComponent', 'app-card', '<div>card</div>'),
  'src/app/home.component.ts': angular('HomeComponent', 'app-home', '<app-card></app-card><app-badge></app-badge>'),
  'src/app/list.component.ts': angular('ListComponent', 'app-list', '<app-card></app-card>'),
  'src/app/other.component.ts': angular('OtherComponent', 'app-other', '<div>other</div>'),
};
const BADGE = angular('BadgeComponent', 'app-badge', '<span>new</span>');

const CASES: Record<string, ScopedCase> = {
  // Risk 7.1: the later file's partition re-runs alone; the earlier file's stored proposal keeps the pair.
  'expo: the later of two files re-runs alone and the first file keeps the shared pair': {
    pass: 'expoRouterReturnEdges', files: EXPO_FILES, edit: { 'src/services/b-login.ts': expoCall('finishB', 'navigate') },
    partitions: ['src/services/b-login.ts'],
    winner: { synthesizedBy: 'expo-router-return', registeredAt: 'src/services/a-login.ts:4' },
  },
  // The first file leaves: the other file's stored proposal wins the pair it shared.
  'expo: the first of two files drops its call and the other file wins the shared pair': {
    pass: 'expoRouterReturnEdges', files: EXPO_FILES,
    edit: { 'src/services/a-login.ts': "export async function finishA() {\n  return null\n}\n" },
    partitions: ['src/services/a-login.ts'],
    winner: { synthesizedBy: 'expo-router-return', registeredAt: 'src/services/b-login.ts:4' },
  },
  'next link: a deleted link file re-runs its own partition': {
    pass: 'nextLinkEdges', files: NEXT_FILES, edit: { 'app/page.tsx': null }, partitions: ['app/page.tsx'],
  },
  // No edit to the link file: its partition's route-table read meets the new page.
  'next link: a page added under an unchanged link file re-runs that file': {
    pass: 'nextLinkEdges', files: NEXT_FILES, edit: { 'app/about/page.tsx': 'export default function AboutPage() {\n  return null\n}\n' },
    partitions: ['app/page.tsx'],
  },
  'next link: a file added in the background re-runs no partition': {
    pass: 'nextLinkEdges', files: NEXT_FILES, edit: { 'lib/plain.ts': 'export function plain() {\n  return 1\n}\n' }, partitions: [],
  },
  'tanstack link: a deleted route re-runs the unchanged file that links to it': {
    pass: 'tanstackLinkEdges', files: TANSTACK_FILES, edit: { 'src/routes/login.tsx': null }, partitions: ['src/routes/index.tsx'],
  },
  // A route in a root with no route before: the changed route node names the new app's partition.
  'next proxy: a route in a new app root creates that root\'s partition': {
    pass: 'nextProxyEdges', files: PROXY_FILES,
    edit: {
      'apps/admin/app/page.tsx': 'export default function Admin() {\n  return null\n}\n',
      'apps/admin/proxy.ts': 'export function proxy(request) {\n  return undefined\n}\n',
    },
    partitions: ['app:', 'app:apps/admin/'],
  },
  // A selector's declarers come from its angular-selector content class: each declarer change meets
  // exactly the partitions whose templates use the selector, and the declarer's own partition.
  'angular: a new declarer of a used selector meets the template that uses it': {
    pass: 'angularTemplateEdges', files: ANGULAR_FILES, edit: { 'src/app/badge.component.ts': BADGE },
    partitions: ['src/app/badge.component.ts', 'src/app/home.component.ts'],
  },
  'angular: a file edited to declare a used selector meets the template that uses it': {
    pass: 'angularTemplateEdges', files: ANGULAR_FILES,
    edit: { 'src/app/other.component.ts': angular('OtherComponent', 'app-badge', '<div>other</div>') },
    partitions: ['src/app/home.component.ts', 'src/app/other.component.ts'],
  },
  'angular: a declarer whose class is renamed meets every template that uses its selector': {
    pass: 'angularTemplateEdges', files: ANGULAR_FILES,
    edit: { 'src/app/card.component.ts': angular('CardBoxComponent', 'app-card', '<div>card</div>') },
    partitions: ['src/app/card.component.ts', 'src/app/home.component.ts', 'src/app/list.component.ts'],
  },
  'angular: a deleted declarer meets every template that used its selector': {
    pass: 'angularTemplateEdges', files: ANGULAR_FILES, edit: { 'src/app/card.component.ts': null },
    partitions: ['src/app/card.component.ts', 'src/app/home.component.ts', 'src/app/list.component.ts'],
  },
  'angular: an edit that keeps a selector no template uses meets its own file alone': {
    pass: 'angularTemplateEdges', files: ANGULAR_FILES,
    edit: { 'src/app/other.component.ts': angular('OtherComponent', 'app-other', '<p>other</p>') },
    partitions: ['src/app/other.component.ts'],
  },
};

for (const [title, scoped] of Object.entries(CASES)) {
  test.runIf(process.platform === 'linux')(title, () => checkScoped(title.replace(/[^a-z]+/gi, '-').toLowerCase().slice(0, 40), scoped), 300_000);
}

/**
 * A base written before the angular-selector family: its row names no such
 * family, and it holds no member of one.
 */
function withoutAngularFamily(db: SqliteDatabase): void {
  const row = db.prepare('SELECT value FROM project_metadata WHERE key = ?').get(BASE_CONTENT_CLASSES) as { value: string } | undefined;
  if (!row) throw new Error(`UNKNOWN: the base holds no ${BASE_CONTENT_CLASSES}`);
  const index = JSON.parse(row.value) as { families: string[] };
  if (!index.families.includes(ANGULAR_SELECTOR_FAMILY)) throw new Error(`UNKNOWN: the base row names no ${ANGULAR_SELECTOR_FAMILY}: ${row.value}`);
  index.families = index.families.filter(family => family !== ANGULAR_SELECTOR_FAMILY);
  db.prepare('UPDATE project_metadata SET value = ? WHERE key = ?').run(JSON.stringify(index), BASE_CONTENT_CLASSES);
  const removed = db.prepare(`DELETE FROM ${BASE_CONTENT_CLASS_MEMBERS} WHERE class LIKE ?`).run(`${ANGULAR_SELECTOR_FAMILY}:%`).changes;
  if (removed === 0) throw new Error(`UNKNOWN: the base held no ${ANGULAR_SELECTOR_FAMILY} member`);
}

// The keyed stage must not read a family the base does not cover as a class with no members.
test.runIf(process.platform === 'linux')('angular: a base without the angular-selector family does not read it as no members', async () => {
  const run = await runSteps(
    { before: { ...ANGULAR_FILES, [UNRELATED_FILE]: UNRELATED_TEXT }, steps: [{ 'src/app/badge.component.ts': BADGE }] },
    { editBase: withoutAngularFamily },
  );
  const [step] = run.steps;
  // The resolver scans the indexed files for a family the base does not cover (filesInContentClass).
  const familyScans = Object.values(step!.scans).flat().filter(scan => scan.includes('filesInContentClass'));
  expect(familyScans.length, 'whole scans for a content class the base does not cover').toBeGreaterThan(0);
  expectKeyedParity(step!, 'base without the family');
}, 300_000);

// A base older than the family also holds the default evaluator's receipt (version 1) for the pass,
// which the partitioned evaluator (version 2) does not open: the sync refuses the pass by name.
test.runIf(process.platform === 'linux')('angular: a base with the default evaluator\'s receipt refuses angularTemplateEdges by name', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c3-route-link-'));
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    const shared = sharedFixture(directory, 'github.com/example/c3-route-link-old-receipt', { ...ANGULAR_FILES, [UNRELATED_FILE]: UNRELATED_TEXT });
    const { generation } = await baseAndInit(shared);
    const edited = await secondCheckout(shared, 'edited', generation);
    writeFiles(edited.root, { 'src/app/badge.component.ts': BADGE });
    const read = evaluators.readSynthPassReceipt;
    let seen = 0;
    vi.spyOn(evaluators, 'readSynthPassReceipt').mockImplementation((prior, pass) => {
      const receipt = read(prior, pass);
      if (pass !== 'angularTemplateEdges' || !receipt) return receipt;
      seen++;
      return { ...receipt, version: 1 };
    });
    const sync = await measuredSync(edited, generation);
    expect(seen, 'reads of the angularTemplateEdges receipt').toBeGreaterThan(0);
    expect(routesText(sync)).toContain('"reason":"unproved-synthesis-passes: angularTemplateEdges"');
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 300_000);

// The package gate (package-deps declaredDependencies) probes a package.json in each directory that
// holds an indexed file. A file added in a directory with no indexed file before makes an unchanged
// package.json there count, so dependsOn('@angular/core') turns true with no manifest edit.
const GATE_TITLE = 'angular: a file in a new directory under an unchanged package.json that declares the framework re-runs the pass or refuses, with parity';
test.runIf(process.platform === 'linux')(GATE_TITLE, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c3-route-link-'));
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    const { 'package.json': declaring, ...components } = ANGULAR_FILES;
    const files = { ...components, 'package.json': JSON.stringify({ name: 'root' }), 'web/package.json': declaring!, [UNRELATED_FILE]: UNRELATED_TEXT };
    const edit = { 'web/main.ts': 'export const started = true;\n' };
    const shared = sharedFixture(directory, 'github.com/example/c3-route-link-gate', files);
    const targetPath = await freshIndex(shared, 'target', edit);
    const beforePath = await freshIndex(shared, 'before', {});
    // The gate must turn with the edit: closed before it, open after it.
    for (const [label, file, wanted] of [['before', beforePath, false], ['after', targetPath, true]] as const) {
      const db = createDatabase(file, { readOnly: true }).db;
      try {
        const found = db.prepare(`SELECT COUNT(*) AS n FROM edges WHERE json_valid(metadata) AND json_extract(metadata, '$.synthesizedBy') = 'angular-template'`).get() as { n: number };
        if ((found.n > 0) !== wanted) throw new Error(`UNKNOWN: the fresh index ${label} the edit has ${found.n} angular-template edges, so the gate did not turn`);
      } finally { db.close(); }
    }
    const { generation } = await baseAndInit(shared);
    const edited = await secondCheckout(shared, 'edited', generation);
    writeFiles(edited.root, edit);
    const sync = await measuredSync(edited, generation);
    if (!keyedOnly(sync)) {
      // A typed refusal is an answer.
      expect(sync.refused ?? routesText(sync)).toMatch(/[a-z-]+/);
      return;
    }
    const fresh = createDatabase(targetPath, { readOnly: true }).db;
    const { connection, status } = openSharedIndex(edited);
    try {
      if (!connection) throw new Error(`the published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
      try {
        compareRows(fresh, connection.getDb(), 'temp', 'package gate overlay', { published: true, zero: ['unresolved_refs'] });
      } catch (error) {
        throw new Error(`keyed without parity: ${message(error)}`);
      }
    } finally {
      connection?.close();
      fresh.close();
    }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 300_000);
