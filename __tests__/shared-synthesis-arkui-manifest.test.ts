/**
 * The workspace-module input of arkuiEmitter (INFRA-6812 R9, D6, PR c4). A named
 * bucket is `name:<scope>:<token>`, where the scope is the workspace module
 * directory that holds the site's file (or '' outside every module), and the
 * module directories come from every workspace manifest (`getWorkspacePackages`:
 * `file:` dependencies of oh-package.json5, package.json and workspace globs).
 * An `oh-package.json5` edit that moves one module directory moves exactly the
 * buckets with a site under the old or the new directory, and it can change an
 * unchanged file's edges: here the cart module's bucket splits in two, so the
 * emit in one unchanged file no longer reaches the handler in another.
 * - growth (red with pr c4 until the module-directory lookup lands, the
 *   architect's ruling on a posting kind; the PR that adds it deletes the
 *   entry): the keyed sync selects the cart bucket and none of the other
 *   modules' buckets, with no whole-graph synthesis and with parity. Once the
 *   c4 entries reach the driver, today's `candidates` (every named bucket on a
 *   manifest edit, tail-synthesis/channel.ts) fails it.
 * - parity (green): the published overlay equals a fresh index after the same
 *   edit, on whatever route the sync takes. Its guard: the edit changes the
 *   unchanged cart files' edges in fresh indexes.
 * The checkout syncs an unrelated edit first, so the measured sync has a prior
 * overlay, as most syncs do. Today neither sync order reaches the keyed attempt:
 * the manifest is a resolver input of the base, so the edit fails an inherited
 * input witness and init forces an exact replay (`changed-inherited-resolver-input`,
 * src/shared/init.ts), the B6 review control's red (pr b3,
 * shared-r9-review-controls.test.ts). The growth row reads that from the keyed
 * attempt's options, so its reason names the blocker; once B6 is fixed, its
 * reason moves to the c4 refusal, then to the candidates.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase } from '../src/db/sqlite-adapter';
import * as dependencyPatch from '../src/shared/replay-dependency-patch';
import { openSharedIndex } from '../src/shared/store';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';
import {
  baseAndInit, freshIndex, measuredSync, message, routesText, secondCheckout, sharedFixture,
  synthesizedEdges, UNRELATED_EDIT, UNRELATED_FILE, UNRELATED_TEXT, writeFiles, type Files, type MeasuredSync,
} from './shared-synthesis-pass-harness';
import { keyedWork } from './shared-synthesis-route-table-rows';

const PASS = 'arkuiEmitter';

/** An ArkTS class whose methods emit or subscribe to the named event `token`. */
function bus(name: string, token: string, methods: { readonly emit?: string; readonly on?: string }): string {
  return `${[
    "import emitter from '@ohos.events.emitter';",
    `export class ${name} {`,
    ...(methods.emit ? [`  ${methods.emit}(): void {`, `    emitter.emit(${token});`, '  }'] : []),
    ...(methods.on ? [`  ${methods.on}(): void {`, `    emitter.on(${token}, () => {});`, '  }'] : []),
    '}',
  ].join('\n')}\n`;
}

/** The entry module's manifest: each other module is a `file:` dependency, so its directory is a module directory. */
const entryManifest = (cart: string): string =>
  `{\n  "name": "entry",\n  "dependencies": {\n    "cart": "file:../${cart}",\n    "user": "file:../feature/user",\n    "utils": "file:../common/utils"\n  }\n}\n`;

/**
 * Three modules with a named bucket each (cart, user, utils), and the entry's own
 * bucket in scope ''. The cart bucket's emit and handler are in two files under
 * feature/cart, in two subdirectories.
 */
const BASE: Files = {
  'entry/oh-package.json5': entryManifest('feature/cart'),
  'entry/src/main/ets/common/AppBus.ets': bus('AppBus', 'AppEvents.READY', { emit: 'announceReady', on: 'onReady' }),
  'feature/cart/oh-package.json5': '{\n  "name": "cart"\n}\n',
  'feature/cart/core/src/main/ets/CartStore.ets': bus('CartStore', 'CartEvents.ADD', { emit: 'addItem' }),
  'feature/cart/ui/src/main/ets/CartBadge.ets': bus('CartBadge', 'CartEvents.ADD', { on: 'onItemAdded' }),
  'feature/user/oh-package.json5': '{\n  "name": "user"\n}\n',
  'feature/user/src/main/ets/UserBus.ets': bus('UserBus', 'UserEvents.LOGIN', { emit: 'logIn', on: 'onLogIn' }),
  'common/utils/oh-package.json5': '{\n  "name": "utils"\n}\n',
  'common/utils/src/main/ets/LogBus.ets': bus('LogBus', 'LogEvents.WRITE', { emit: 'write', on: 'onWrite' }),
  [UNRELATED_FILE]: UNRELATED_TEXT,
};

/**
 * The cart module directory moves from feature/cart to feature/cart/core: the
 * emit (CartStore.ets) stays in the module, the handler (CartBadge.ets) leaves it
 * for scope '', so the bucket splits and its edge goes. No .ets file changes.
 */
const MOVE_EDIT: Files = { 'entry/oh-package.json5': entryManifest('feature/cart/core') };

/** The bucket the edit reaches (its sites are under the old and the new module directory). */
const CART_BUCKET = 'bucket:name:feature/cart:CartEvents.ADD';
/** The buckets with no site under either directory: the other modules' and the entry's. */
const OTHER_BUCKETS = [
  'bucket:name::AppEvents.READY',
  'bucket:name:common/utils:LogEvents.WRITE',
  'bucket:name:feature/user:UserEvents.LOGIN',
];
/** The cart edge, between the two unchanged cart files, as `source>target` node names. */
const CART_EDGE = 'addItem>onItemAdded';

const ROWS = {
  growth: `${PASS} workspace modules: an oh-package.json5 edit that moves one module directory selects its bucket and no other module's buckets, keyed, with parity`,
  parity: `${PASS} workspace modules: after an oh-package.json5 edit that moves one module directory, the published overlay equals a fresh index`,
} as const;

// Expected-red table (INFRA-6812 R9 repair plan, section 1). The growth row is
// red first because the manifest edit forces an exact replay before any keyed
// attempt (B6, pr b3); then because every c4 pass is refused by name until the
// c4 registry entries reach the driver; then until the module-directory lookup
// replaces arkuiEmitter's manifest candidates (pr c4 turns it green).
const EXPECTED_RED: ExpectedRedTable = {
  // Today's reason, read in Jobs c4-wcb4-red2 (`route none; routes [{}]; parity equal`)
  // and c4-wcb4-red3 (the keyed attempt's options).
  [ROWS.growth]: { pr: 'c4', reason: /^no keyed attempt: forced exact replay, changed-inherited-resolver-input \(prior overlay\); routes \[\{\}\]; parity equal$/ },
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

/** The options of one keyed attempt (`tryDependencyPatch`), read as shared-memo-deps-c.test.ts reads them. */
interface PatchAttempt {
  readonly forced: boolean;
  readonly reason?: string;
  readonly prior: boolean;
}

interface Scenario {
  readonly sync: MeasuredSync;
  /** The keyed attempts of the measured sync. */
  readonly attempts: readonly PatchAttempt[];
  readonly parity: string;
  /** arkuiEmitter edges (`source>target` node names) in a fresh index of the base and of the edited tree. */
  readonly edges: { readonly base: readonly string[]; readonly edited: readonly string[] };
}

function emitterEdges(dbPath: string): string[] {
  const db = createDatabase(dbPath, { readOnly: true }).db;
  try {
    return synthesizedEdges(db, 'main').filter(edge => edge.synthesizedBy === 'arkui-emitter').map(edge => `${edge.source}>${edge.target}`).sort();
  } finally {
    db.close();
  }
}

/**
 * A base build of BASE; in a second checkout, UNRELATED_EDIT synced (the prior
 * overlay), then MOVE_EDIT synced and compared with a fresh index of the tree
 * with both edits.
 */
async function scenario(): Promise<Scenario> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-arkui-manifest-'));
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    const shared = sharedFixture(directory, 'github.com/example/arkui-manifest', BASE);
    const targetPath = await freshIndex(shared, 'target', { ...UNRELATED_EDIT, ...MOVE_EDIT });
    const parentPath = await freshIndex(shared, 'parent', {});
    const edges = { base: emitterEdges(parentPath), edited: emitterEdges(targetPath) };
    const { generation } = await baseAndInit(shared);
    const checkout = await secondCheckout(shared, 'move', generation);
    writeFiles(checkout.root, UNRELATED_EDIT);
    const prior = await measuredSync(checkout, generation);
    if (prior.refused !== undefined) throw new Error(`UNKNOWN: the first (unrelated) sync refused: ${prior.refused}; routes ${routesText(prior)}`);
    writeFiles(checkout.root, MOVE_EDIT);
    const attempts: PatchAttempt[] = [];
    const tryDependencyPatch = dependencyPatch.tryDependencyPatch;
    const spy = vi.spyOn(dependencyPatch, 'tryDependencyPatch').mockImplementation(async options => {
      attempts.push({ forced: options.forceExactReplay === true, reason: options.sparsePublicationFallback, prior: options.previousOverlayPath !== undefined });
      return tryDependencyPatch(options);
    });
    const sync = await measuredSync(checkout, generation).finally(() => spy.mockRestore());
    let parity = 'not compared';
    if (sync.refused === undefined) {
      const target = createDatabase(targetPath, { readOnly: true }).db;
      const { connection, status } = openSharedIndex(checkout);
      try {
        if (!connection) throw new Error(`the published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
        compareRows(target, connection.getDb(), 'temp', `${PASS} module move overlay`, { published: true, zero: ['unresolved_refs'] });
        parity = 'equal';
      } catch (error) {
        parity = `differs: ${message(error)}`;
      } finally {
        connection?.close();
        target.close();
      }
    }
    return { sync, attempts, parity, edges };
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** Both rows read one run of the scenario. */
let moved: Promise<Scenario> | undefined;
const movedRun = (): Promise<Scenario> => (moved ??= scenario());

/** The edit changes the unchanged cart files' edges in fresh indexes (the cart edge at base, gone after), else the rows prove nothing. */
function requireCartChange(run: Scenario): void {
  if (!run.edges.base.includes(CART_EDGE) || run.edges.edited.includes(CART_EDGE)) {
    throw new Error(`UNKNOWN: the edit does not change the cart edge ${CART_EDGE} in fresh indexes ` +
      `(base ${JSON.stringify(run.edges.base)}, edited ${JSON.stringify(run.edges.edited)})`);
  }
}

test.runIf(process.platform === 'linux')(ROWS.growth, async () => {
  const run = await movedRun();
  requireCartChange(run);
  const forced = run.attempts.find(attempt => attempt.forced);
  if (forced || !run.attempts.length) {
    const why = forced ? `forced exact replay, ${forced.reason ?? 'no reason'} (${forced.prior ? 'prior overlay' : 'from the base'})` : 'tryDependencyPatch was not called';
    throw new Error(`no keyed attempt: ${why}; routes ${routesText(run.sync)}; parity ${run.parity}`);
  }
  const work = keyedWork(PASS, run.sync, run.parity);
  const selected = work.partitionsSelected ?? [];
  const other = OTHER_BUCKETS.filter(bucket => selected.includes(bucket));
  if (other.length || !selected.includes(CART_BUCKET) || run.sync.wholeGraphCalls !== 0 || run.parity !== 'equal') {
    throw new Error(`growth: selected other modules' buckets ${JSON.stringify(other)}; ${CART_BUCKET} selected ${selected.includes(CART_BUCKET)}; ` +
      `selected ${JSON.stringify(selected)}; whole-graph synthesis calls ${run.sync.wholeGraphCalls}; parity ${run.parity}`);
  }
}, 300_000);

test.runIf(process.platform === 'linux')(ROWS.parity, async () => {
  const run = await movedRun();
  requireCartChange(run);
  if (run.sync.refused !== undefined || run.parity !== 'equal') {
    throw new Error(`parity: refused ${run.sync.refused ?? 'no'}; routes ${routesText(run.sync)}; parity ${run.parity}`);
  }
}, 300_000);
