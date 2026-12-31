// D1 audit retypes (R9 repair plan 1.3; PR b1, tax wave 8). The audit
// (tax6-taxaudit.md, B1Lead's decisions in tax8.md) found refusal sites that
// check a stored receipt, the base or the checkout, not the edit, so ruling
// 136 §5 gives each a typed class.
//
// Each row puts the fault its site checks into a real shared checkout, or
// injects the read result at the site where the engine's own writers cannot
// store that state (named in its comment), syncs once with a census directory
// and a sync record, and asserts every census line (class, reason, §5
// condition, the site's file:line found from its own source text), the record
// route (the first exit decides) and how the sync ended. A census line at the
// expected line proves the row reached its site; an injected fault also
// proves it fired. The second batch of sites is in
// shared-d1-audit-retypes-2.test.ts.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import * as callbackSynthesizer from '../src/resolution/callback-synthesizer';
import { FIELD_CHANNEL_BOUNDARY, FIELD_CHANNEL_PAIR, FIELD_CHANNEL_PASS } from '../src/resolution/field-channel-synthesizer';
import { REACT_RENDER_BOUNDARY, REACT_RENDER_OWNER, REACT_RENDER_PAIR, REACT_RENDER_PASS } from '../src/resolution/react-render-synthesizer';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { BUNDLE_REFERENCE_ORDER_TABLES } from '../src/shared/replay-bundle-coordinates';
import * as derivedDependencies from '../src/shared/replay-derived-dependencies';
import * as flowOutputOrder from '../src/shared/replay-flow-output-order';
import { REPLAY_EDGE_ORDER_ANCHORS, REPLAY_EDGE_ORDER_RECEIPT } from '../src/shared/replay-logical-order';
import { IncompatibleOrDamaged, RetryOrRefuse } from '../src/shared/replay-refusals';
import * as resolutionDependencies from '../src/shared/resolution-dependencies';
import * as resolutionProducers from '../src/shared/resolution-producers';
import * as fieldChannel from '../src/shared/scoped-field-channel-synthesis';
import * as reactRender from '../src/shared/scoped-react-render-synthesis';
import { generationDirectory, overlayPath } from '../src/shared/store';

const repo = 'github.com/example/d1-audit-retypes';
const providerPath = 'changing_provider.py';
const provider = 'def existing_action():\n    return 1\n';
const reader = 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n';
const withCall = `${provider}\ndef new_action():\n    return 2\n`;
const helper = 'import changing_provider\n\ndef helper():\n    return changing_provider.existing_action()\n';
const methods = 'package background\nfunc (*Alpha) First() {}\nfunc (*Beta) Second() {}\n';
const thisFile = '__tests__/shared-d1-audit-retypes.test.ts';
const repositoryRoot = path.resolve(__dirname, '..');
const { DEPENDENCY_POSTINGS, DERIVED_LOOKUP_POSTING_KIND, DERIVED_PARTITION_POSTING_KIND } = resolutionDependencies;
const [, , , ORDER_RECEIPT] = BUNDLE_REFERENCE_ORDER_TABLES;
// Private names in the engine; each row that uses one first proves it exists.
const REFERENCE_RECEIPT = 'overlay_reference_order_receipt';
const DEPENDENCY_SCHEDULE = 'resolution_dependency_schedule';
const PROPOSAL_REPLACEMENTS = 'synthesis_proposal_replacements';
const GO_STRUCTURAL_PROPOSALS = 'synthesis_go_structural';
const directories: string[] = [];

beforeEach(() => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/**
 * - `clean`: base, init and an unchanged sync: the next edit replays from the base.
 * - `established`: then two new Go files and a keyed sync: the next edit has a
 *   prior overlay with its receipts and a bundle order.
 * - `established-call`: the same, plus a new Python file with a call, so the
 *   prior overlay holds that file's extraction receipt and raw references.
 * - `go`: the clean shape over Go types whose methods the structural passes synthesize.
 * - `go-established`: the `go` base, then a keyed sync that adds a method, so
 *   the prior overlay holds synthesis proposal replacements.
 * The setup's own exits go to a census of their own, so strict mode does not throw in it.
 */
type FixtureKind = 'clean' | 'established' | 'established-call' | 'go' | 'go-established';

interface Fixture {
  checkout: SharedCheckout;
  generation: string;
  root: string;
  directory: string;
  base: string;
  overlay: string;
}

function createCheckout(kind: FixtureKind, background: number) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-d1-audit-retypes-'));
  directories.push(directory);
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
  const files: Record<string, string> = { 'reader.py': reader, [providerPath]: provider, 'go.mod': 'module example.com/background\n\ngo 1.22\n' };
  if (kind === 'go' || kind === 'go-established') {
    files['owners.go'] = 'package background\ntype Alpha struct{}\ntype Beta struct{}\ntype Firster interface{ First() }\n';
    files['methods.go'] = methods;
  }
  for (let i = 0; i < background; i++) {
    files[`background${i}.go`] = `package background\nfunc background${i}() { unrelatedTarget${i}() }\n`;
  }
  for (const [file, source] of Object.entries(files)) fs.writeFileSync(path.join(root, file), source);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('Shared fixture was not configured');
  return { directory, root, checkout };
}

async function fixture(kind: FixtureKind, background: number): Promise<Fixture> {
  const { directory, root, checkout } = createCheckout(kind, background);
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  const established = kind === 'established' || kind === 'established-call';
  if (established) {
    for (let i = 0; i < background; i++) {
      fs.writeFileSync(path.join(root, `established${i}.go`), `package background\nfunc unrelatedTarget${i}() {}\n`);
    }
  }
  if (kind === 'established-call') fs.writeFileSync(path.join(root, 'helper.py'), helper);
  if (kind === 'go-established') fs.writeFileSync(path.join(root, 'methods.go'), `${methods}func (*Beta) Third() {}\n`);
  expect(await syncShared(checkout)).toBe(generation);
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', undefined);
  const setupExits = JSON.stringify(census(path.join(directory, 'setup-census')).map(line => [line.class, line.reason, line.site]));
  const overlay = overlayPath(checkout);
  if (established) {
    readDatabase(overlay, db => expect(hasTable(db, ORDER_RECEIPT), `the overlay has a bundle order receipt; setup exits ${setupExits}`).toBe(true));
  }
  if (kind === 'go-established') {
    readDatabase(overlay, db => expect(hasTable(db, PROPOSAL_REPLACEMENTS),
      `the overlay has synthesis proposal replacements; setup exits ${setupExits}`).toBe(true));
  }
  const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  return { checkout, generation, root, directory, base, overlay };
}

function hasTable(db: SqliteDatabase, name: string): boolean {
  return db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

function readDatabase(file: string, read: (db: SqliteDatabase) => void): void {
  const { db } = createDatabase(file, { readOnly: true });
  try { read(db); } finally { db.close(); }
}

function writeOverlay(file: string, write: (db: SqliteDatabase) => void): void {
  const { db } = createDatabase(file);
  try { write(db); } finally { db.close(); }
}

/** The base is published read-only; open it for one write. */
function writeBase(file: string, write: (db: SqliteDatabase) => void): void {
  const mode = fs.statSync(file).mode;
  fs.chmodSync(file, mode | 0o200);
  try {
    const { db } = createDatabase(file);
    try {
      write(db);
      db.pragma('journal_mode = DELETE');
    } finally { db.close(); }
  } finally { fs.chmodSync(file, mode); }
}

/** Run one statement and require that it changed `changes` rows (at least one when unset). */
function change(db: SqliteDatabase, sql: string, changes?: number): void {
  const written = Number(db.prepare(sql).run().changes);
  if (changes === undefined) expect(written, sql).toBeGreaterThan(0);
  else expect(written, sql).toBe(changes);
}

/**
 * Write a table with its triggers dropped, then put them back from their own
 * SQL: the seal rows stay, so only a check of the rows themselves can see the write.
 */
function withoutTriggers(db: SqliteDatabase, table: string, write: () => void): void {
  const triggers = db.prepare(`SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?`)
    .all(table) as { name: string; sql: string }[];
  db.transaction(() => {
    for (const { name } of triggers) db.exec(`DROP TRIGGER main."${name.replaceAll('"', '""')}"`);
    write();
    for (const { sql } of triggers) db.exec(sql);
  })();
  const after = db.prepare(`SELECT count(*) AS n FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?`).get(table);
  expect(after.n, `${table} triggers restored`).toBe(triggers.length);
}

/** The function on the stack just below the spied call, by name and file. */
function calledFrom(name: string, file: string): RegExp {
  return new RegExp(`\\b${name} \\([^)]*${file.replaceAll('.', '\\.')}:\\d+`);
}

/** The first engine module on a stack (the spy's own frames are in the test and in vitest). */
function firstSharedFile(stack: string): string | undefined {
  return /src[\\/]shared[\\/]([\w-]+\.[jt]s):\d+/.exec(stack)?.[1];
}

/** Make `owner[name]` return `value` once, on the first call that `when` accepts; every other call runs the original. */
function injectReturn<T extends object>(owner: T, name: string, value: unknown,
  when: (stack: string, args: unknown[]) => boolean): { fired: number } {
  const state = { fired: 0 };
  const methods = owner as Record<string, (...args: unknown[]) => unknown>;
  const original = methods[name]!;
  vi.spyOn(methods, name).mockImplementation(function (this: unknown, ...args: unknown[]) {
    if (state.fired === 0 && when(new Error().stack ?? '', args)) {
      state.fired++;
      return value;
    }
    return original.apply(this, args);
  });
  return state;
}

type DerivedRead = resolutionDependencies.DerivedRead;
interface PriorReads {
  byLookup(boundary: string, pass: string, kind: string, key: string): Iterable<DerivedRead>;
  byPartition(boundary: string, pass: string, partition: string): Iterable<DerivedRead>;
}

/**
 * Prior reads that also return `extra` reads: `lookup` adds members of a lookup,
 * `partition` adds memberships of a partition. `state.fired` counts the calls
 * where `count` added a read (the read that carries the fault).
 */
function withExtraReads(reads: PriorReads, state: { fired: number }, extra: {
  lookup?: (kind: string, key: string) => DerivedRead[];
  partition?: (partition: string) => DerivedRead[];
  count: 'lookup' | 'partition';
}): PriorReads {
  return new Proxy(reads, {
    get(target, property, receiver) {
      if (property === 'byLookup' && extra.lookup) {
        return (boundary: string, pass: string, kind: string, key: string) => {
          const added = extra.lookup!(kind, key);
          if (added.length && extra.count === 'lookup') state.fired++;
          return [...target.byLookup(boundary, pass, kind, key), ...added];
        };
      }
      if (property === 'byPartition' && extra.partition) {
        return (boundary: string, pass: string, partition: string) => {
          const added = extra.partition!(partition);
          if (added.length && extra.count === 'partition') state.fired++;
          return [...target.byPartition(boundary, pass, partition), ...added];
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** [file, text on the site's line, text of a line before it when the site's text is not unique]. */
type SiteAnchor = readonly [file: string, text: string, after?: string];

/** The site's file:line, or a description of the anchor problem (compared, never thrown, so a diff shows every line). */
function siteOf([file, text, after]: SiteAnchor): string {
  const lines = fs.readFileSync(path.join(repositoryRoot, file), 'utf8').split('\n');
  const find = (needle: string, from: number) => lines.flatMap((line, i) => i >= from && line.includes(needle) ? [i] : []);
  let from = 0;
  if (after !== undefined) {
    const starts = find(after, 0);
    if (starts.length !== 1) return `${file}: anchor "${after}" matched ${starts.length} lines`;
    from = starts[0]!;
  }
  const matches = find(text, from);
  if (after === undefined && matches.length !== 1) return `${file}: anchor "${text}" matched ${matches.length} lines`;
  if (!matches.length) return `${file}: no "${text}" after "${after}"`;
  return `${file}:${matches[0]! + 1}`;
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

interface Exit {
  class: 'IncompatibleOrDamaged' | 'RetryOrRefuse' | 'edit-shape';
  reason: string;
  /** Ruling 136 §5 condition; null for an edit shape. */
  condition: 'engine-format' | 'receipt-format' | 'verified-corruption' | 'concurrent-change' | null;
  site: SiteAnchor;
}

type Edit = 'provider' | 'methods' | 'helper';

interface Row {
  /** The test title; at most 40 characters (vitest cuts longer interpolated titles). */
  label: string;
  /** The changed site (file:line on this branch) this row reaches. */
  site: string;
  fixture: FixtureKind;
  background: number;
  edit: Edit;
  /** Put the fault in; returns a reach counter when the fault is an injected call. */
  fault(context: Fixture): { readonly fired: number } | void;
  /** Every census line the faulted sync writes, in order. */
  exits: Exit[];
  /** The record route; null when the sync fails with no exit. */
  route: string | null;
  /** The sync publishes the base generation unless this says how it fails. */
  rejects?: {
    message: RegExp;
    /** The refusal class the thrown error is; `Error` for a plain Error (a defect), null for another error. */
    kind: 'IncompatibleOrDamaged' | 'Error' | null;
    /** Nothing was published over the overlay. */
    keepsOverlay?: boolean;
  };
}

const SNAPSHOT = 'src/shared/snapshot.ts';
const LOGICAL = 'src/shared/replay-logical-order.ts';
const DERIVED = 'src/shared/resolution-dependencies.ts';
const PROPOSALS = 'src/shared/synthesis-proposals.ts';
const PRIOR_PROPOSALS = 'src/shared/replay-synthesis-proposals.ts';
const REACT = 'src/shared/scoped-react-render-synthesis.ts';
const FIELD = 'src/shared/scoped-field-channel-synthesis.ts';
const FLOW = 'src/shared/replay-flow-output-order.ts';
const ARBITRATION = 'src/shared/replay-edge-arbitration.ts';
const PUBLICATION = 'src/shared/replay-dependency-publication.ts';
const BUNDLES = 'src/shared/replay-reference-bundles.ts';
const FORGED = 'forged-partition';

const intact = (reason: string, site: SiteAnchor, condition: Exit['condition'] = 'verified-corruption'): Exit =>
  ({ class: 'IncompatibleOrDamaged', reason, condition, site });

/** An IncompatibleOrDamaged exit of the keyed route: the sync rebuilds from the base and publishes. */
const rebuildRow = (label: string, site: string, fixture: FixtureKind, edit: Edit, fault: Row['fault'], exit: Exit): Row => ({
  label, site, fixture, background: fixture === 'clean' || fixture === 'go' || fixture === 'go-established' ? 0 : 2,
  edit, fault, exits: [exit], route: `rebuild:${exit.reason}`,
});

/** The prior overlay's published logical order, opened when the sync attaches it (the D-b sink rebuilds). */
const logicalRow = (label: string, site: string, fault: (context: Fixture) => void, reason: string, anchor: SiteAnchor,
  condition: Exit['condition'] = 'verified-corruption'): Row =>
  rebuildRow(label, site, 'established', 'provider', fault, intact(reason, anchor, condition));

/** Rewrite every derived posting key of `kind` in the base; `fields` are the `${count}:${hex}` halves of the key. */
function rewriteDerivedKeys(kind: string, rewrite: (key: string, parts: string[]) => string) {
  return ({ base }: Fixture) => writeBase(base, db => withoutTriggers(db, DEPENDENCY_POSTINGS, () => {
    const keys = db.prepare(`SELECT key FROM ${DEPENDENCY_POSTINGS} WHERE kind = ? AND producer = 0`).all(kind) as { key: string }[];
    expect(keys.length, `the base has ${kind} postings`).toBeGreaterThan(0);
    const update = db.prepare(`UPDATE ${DEPENDENCY_POSTINGS} SET key = ? WHERE kind = ? AND key = ? AND producer = 0`);
    for (const { key } of keys) {
      const next = rewrite(key, key.split(':'));
      expect(next, 'the rewrite changed the key').not.toBe(key);
      expect(Number(update.run(next, kind, key).changes)).toBe(1);
    }
  }));
}

const derivedSite = (text: string, after?: string): SiteAnchor => [DERIVED, text, after];
const DECODE = 'function decodeDerivedField(';

/** Forge reads of the React render planner's prior reads. */
function reactReads(extra: Parameters<typeof withExtraReads>[2]): { fired: number } {
  const state = { fired: 0 };
  const plan = reactRender.planScopedReactRenderSynthesis;
  vi.spyOn(reactRender, 'planScopedReactRenderSynthesis').mockImplementation(input =>
    plan(state.fired ? input : { ...input, priorReads: withExtraReads(input.priorReads as PriorReads, state, extra) as typeof input.priorReads }));
  return state;
}

const read = (boundary: string, pass: string, partition: string, lookupKind: string, lookupKey: string, empty = false): DerivedRead =>
  ({ boundary, pass, partition, lookupKind, lookupKey, empty });
/** The edited file's source lookup names a class partition the base never wrote. */
const forgedClass = (kind: string, key: string) =>
  kind === 'source' && key === providerPath ? [read(REACT_RENDER_BOUNDARY, REACT_RENDER_PASS, FORGED, 'source', providerPath)] : [];

/** Forge the field-channel planner's prior reads of the edited file's partition. */
function fieldReads(pair: string): { fired: number } {
  const state = { fired: 0 };
  const plan = fieldChannel.planScopedFieldChannelSynthesis;
  vi.spyOn(fieldChannel, 'planScopedFieldChannelSynthesis').mockImplementation(input =>
    plan(state.fired ? input : { ...input, priorReads: withExtraReads(input.priorReads as PriorReads, state, {
      partition: partition => partition === providerPath
        ? [read(FIELD_CHANNEL_BOUNDARY, FIELD_CHANNEL_PASS, providerPath, FIELD_CHANNEL_PAIR, pair)] : [],
      count: 'partition',
    }) as typeof input.priorReads }));
  return state;
}

/**
 * The prior overlay's published logical order reads its callers' flow outputs
 * when its metadata says it has them (openPublishedReplayLogicalOrder, at the
 * sync's open). Mark the overlay so, and ask the order for one forged caller
 * whose stored output key is `key`; the prior reads return it.
 */
function flowOutput(key: string) {
  return ({ overlay }: Fixture): { fired: number } => {
    writeOverlay(overlay, db => withoutTriggers(db, 'project_metadata', () => change(db,
      `INSERT OR REPLACE INTO project_metadata (key, value, updated_at) VALUES ('${flowOutputOrder.REPLAY_FLOW_ORDER_KEY}', '1', 0)`, 1)));
    const state = { fired: 0 };
    const prior = derivedDependencies.priorDerivedReads;
    vi.spyOn(derivedDependencies, 'priorDerivedReads').mockImplementation((...args) => {
      const reads = prior(...args);
      return new Proxy(reads, {
        get(target, property, receiver) {
          if (property === 'byPartition') {
            return (boundary: string, pass: string, partition: string) => partition === FORGED
              ? [read(boundary, pass, FORGED, 'order', key)] : target.byPartition(boundary, pass, partition);
          }
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      });
    });
    const open = flowOutputOrder.openReplayFlowOutputOrder;
    vi.spyOn(flowOutputOrder, 'openReplayFlowOutputOrder').mockImplementation((db, table, readOutputs) => {
      if (state.fired === 0) {
        state.fired++;
        readOutputs(FORGED);
      }
      return open(db, table, readOutputs);
    });
    return state;
  };
}

const ROWS: Row[] = [
  // snapshot.ts: the checkout changed between the sync's snapshot and its reads (ruling 136 §5: refuse, publish nothing).
  {
    label: 'snapshot: source changed in the sync', site: 'snapshot.ts:183', fixture: 'clean', background: 0, edit: 'provider',
    fault: ({ root }) => {
      const state = { fired: 0 };
      const original = replay.replayOverlay;
      vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
        if (state.fired === 0) {
          state.fired++;
          fs.writeFileSync(path.join(root, providerPath), `${withCall}\n# changed during the sync\n`);
        }
        return original(options);
      });
      return state;
    },
    exits: [{ class: 'RetryOrRefuse', reason: 'checkout-changed-during-sync', condition: 'concurrent-change',
      site: [SNAPSHOT, "throw Object.assign(new RetryOrRefuse('checkout-changed-during-sync'),", 'export function verifySourceReads'] }],
    route: 'refused:checkout-changed-during-sync',
    rejects: { message: /needs-rebase: Sync refused \(checkout-changed-during-sync\)/, kind: null, keepsOverlay: true },
  },
  // replay-logical-order.ts (item A): the prior overlay's published reference and edge order receipts.
  // Their seals write each receipt with its rows and tables (sealReplayEdgeOrder, publishBundleOrder).
  logicalRow('logical: edge receipt, no order', 'replay-logical-order.ts:279', ({ overlay }) => writeOverlay(overlay, db => {
    expect(hasTable(db, REPLAY_EDGE_ORDER_RECEIPT), 'the overlay has an edge order receipt').toBe(true);
    expect(hasTable(db, REFERENCE_RECEIPT), 'the overlay has a reference order receipt').toBe(true);
    db.exec(`DROP TABLE ${REFERENCE_RECEIPT}`);
  }), 'damaged-edge-order-receipt', [LOGICAL, "if (edgeReceipt) throw new IncompatibleOrDamaged('damaged-edge-order-receipt')"]),
  logicalRow('logical: order receipt row gone', 'replay-logical-order.ts:287', ({ overlay }) => writeOverlay(overlay, db =>
    withoutTriggers(db, REFERENCE_RECEIPT, () => change(db, `DELETE FROM ${REFERENCE_RECEIPT} WHERE version = 1`, 1))),
  'incompatible-bundle-reference-order', [LOGICAL, "if (!version) throw new IncompatibleOrDamaged('incompatible-bundle-reference-order')"],
  'receipt-format'),
  logicalRow('logical: base schedule row gone', 'replay-logical-order.ts:290', ({ base }) => writeBase(base, db =>
    withoutTriggers(db, DEPENDENCY_SCHEDULE, () => change(db, `DELETE FROM ${DEPENDENCY_SCHEDULE}`, 1))),
  'missing-base-dependency-schedule', [LOGICAL, "if (!referenceOrder) throw new IncompatibleOrDamaged('missing-base-dependency-schedule')"],
  'receipt-format'),
  logicalRow('logical: edge receipt row gone', 'replay-logical-order.ts:302', ({ overlay }) => writeOverlay(overlay, db =>
    withoutTriggers(db, REPLAY_EDGE_ORDER_RECEIPT, () => change(db, `DELETE FROM ${REPLAY_EDGE_ORDER_RECEIPT} WHERE version = 1`, 1))),
  'damaged-edge-order-receipt', [LOGICAL, "throw new IncompatibleOrDamaged('damaged-edge-order-receipt');", 'WHERE version = 1`).get()) {']),
  logicalRow('logical: edge anchors table gone', 'replay-logical-order.ts:305', ({ overlay }) => writeOverlay(overlay, db => {
    expect(hasTable(db, REPLAY_EDGE_ORDER_ANCHORS), 'the overlay has edge order anchors').toBe(true);
    db.exec(`DROP TABLE ${REPLAY_EDGE_ORDER_ANCHORS}`);
  }), 'damaged-edge-order-receipt', [LOGICAL, "throw new IncompatibleOrDamaged('damaged-edge-order-receipt');", '[REPLAY_EDGE_ORDER_WINNERS, REPLAY_EDGE_ORDER_ANCHORS].every(']),
  // resolution-dependencies.ts (item B): insertDerivedReads is the only writer of derived posting keys.
  rebuildRow('derived: partition key junk', 'resolution-dependencies.ts:138', 'clean', 'provider',
    rewriteDerivedKeys(DERIVED_PARTITION_POSTING_KIND, key => `${key}x`),
    intact('damaged-derived-dependency-posting', derivedSite("throw new IncompatibleOrDamaged('damaged-derived-dependency-posting')", 'export function* seekDerivedReadsByPartition('))),
  rebuildRow('derived: count not canonical', 'resolution-dependencies.ts:93', 'clean', 'provider',
    rewriteDerivedKeys(DERIVED_PARTITION_POSTING_KIND, (_key, parts) => [...parts.slice(0, 6), `0${parts[6]}`, ...parts.slice(7)].join(':')),
    intact('damaged-derived-dependency-posting', derivedSite("throw new IncompatibleOrDamaged('damaged-derived-dependency-posting')", DECODE))),
  rebuildRow('derived: count past the field', 'resolution-dependencies.ts:96', 'clean', 'provider',
    rewriteDerivedKeys(DERIVED_PARTITION_POSTING_KIND, (_key, parts) => [...parts.slice(0, 6), String(Number(parts[6]) - 1), ...parts.slice(7)].join(':')),
    intact('damaged-derived-dependency-posting', derivedSite("if (key[end] !== ':') throw new IncompatibleOrDamaged"))),
  rebuildRow('derived: field not hex', 'resolution-dependencies.ts:98', 'clean', 'provider',
    rewriteDerivedKeys(DERIVED_PARTITION_POSTING_KIND, (_key, parts) => [...parts.slice(0, 7), `zz${parts[7]!.slice(2)}`, ...parts.slice(8)].join(':')),
    intact('damaged-derived-dependency-posting', derivedSite('if (/[^0-9a-f]/.test(hex)) throw new IncompatibleOrDamaged'))),
  rebuildRow('derived: lookup key junk', 'resolution-dependencies.ts:125', 'go', 'methods',
    rewriteDerivedKeys(DERIVED_LOOKUP_POSTING_KIND, key => `${key}x`),
    intact('damaged-derived-dependency-posting', derivedSite("throw new IncompatibleOrDamaged('damaged-derived-dependency-posting')", 'export function* seekDerivedReadsByLookup('))),
  // synthesis-proposals.ts / replay-synthesis-proposals.ts (item B): both writers store JSON.stringify output.
  rebuildRow('proposals: base payload not JSON', 'synthesis-proposals.ts:266', 'go', 'methods',
    ({ base }) => writeBase(base, db => withoutTriggers(db, GO_STRUCTURAL_PROPOSALS, () =>
      change(db, `UPDATE ${GO_STRUCTURAL_PROPOSALS} SET edge = '{'`))),
    intact('damaged-synthesis-proposal-receipt', [PROPOSALS, 'if (error instanceof SyntaxError) throw Object.assign(new IncompatibleOrDamaged(']),
  ),
  rebuildRow('proposals: prior payload not JSON', 'replay-synthesis-proposals.ts:89', 'go-established', 'methods',
    ({ overlay }) => writeOverlay(overlay, db => withoutTriggers(db, PROPOSAL_REPLACEMENTS, () =>
      change(db, `UPDATE ${PROPOSAL_REPLACEMENTS} SET proposal = '{' WHERE ordinal >= 0`))),
    intact('damaged-synthesis-proposal-receipt', [PRIOR_PROPOSALS, 'if (error instanceof SyntaxError) throw Object.assign(new IncompatibleOrDamaged(']),
  ),
  // scoped-react-render-synthesis.ts: the base build and the keyed publication store every read inside a class partition.
  rebuildRow('react: member with no partition', 'scoped-react-render-synthesis.ts:64', 'clean', 'provider',
    () => reactReads({ count: 'lookup', lookup: (kind, key) =>
      kind === 'source' && key === providerPath ? [read(REACT_RENDER_BOUNDARY, REACT_RENDER_PASS, '', 'source', providerPath)] : [] }),
    intact('damaged-synthesis-derived-read', [REACT, "requireIntact(read.partition, 'damaged-synthesis-derived-read')"])),
  rebuildRow('react: empty render owner read', 'scoped-react-render-synthesis.ts:120', 'clean', 'provider',
    () => reactReads({ count: 'partition', lookup: forgedClass, partition: partition =>
      partition === FORGED ? [read(REACT_RENDER_BOUNDARY, REACT_RENDER_PASS, FORGED, REACT_RENDER_OWNER, 'render', true)] : [] }),
    intact('damaged-synthesis-derived-read', [REACT, "requireIntact(!read.empty && read.lookupKey, 'damaged-synthesis-derived-read')"])),
  rebuildRow('react: pair key of one id', 'scoped-react-render-synthesis.ts:141', 'clean', 'provider',
    () => reactReads({ count: 'partition', lookup: forgedClass, partition: partition =>
      partition === FORGED ? [read(REACT_RENDER_BOUNDARY, REACT_RENDER_PASS, FORGED, REACT_RENDER_PAIR, '["x"]')] : [] }),
    intact('damaged-synthesis-derived-read', [REACT, "requireIntact(Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string' && !read.empty,"])),
  rebuildRow('react: pair key not JSON', 'scoped-react-render-synthesis.ts:140', 'clean', 'provider',
    () => reactReads({ count: 'partition', lookup: forgedClass, partition: partition =>
      partition === FORGED ? [read(REACT_RENDER_BOUNDARY, REACT_RENDER_PASS, FORGED, REACT_RENDER_PAIR, '["x"')] : [] }),
    intact('damaged-synthesis-derived-read', [REACT, 'const pair = parseIntact(read.lookupKey'])),
  // scoped-field-channel-synthesis.ts: the capture writes every pair read as JSON of two node IDs.
  rebuildRow('field: pair key of one id', 'scoped-field-channel-synthesis.ts:82', 'clean', 'provider', () => fieldReads('["x"]'),
    intact('damaged-synthesis-derived-read', [FIELD, "requireIntact(Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' &&"])),
  rebuildRow('field: pair key not JSON', 'scoped-field-channel-synthesis.ts:81', 'clean', 'provider', () => fieldReads('["x"'),
    intact('damaged-synthesis-derived-read', [FIELD, 'const pair = parseIntact(row.lookupKey'])),
  // replay-flow-output-order.ts: outputUpdate is the only writer of a stored output order (a Ruby flow pass;
  // the fixture has none, so the overlay's open is asked for one forged caller).
  rebuildRow('flow: output of no kind', 'replay-flow-output-order.ts:31', 'established', 'provider',
    flowOutput(JSON.stringify(['neither', 1, 1, 'x', 0])),
    intact('damaged-ruby-flow-receipt', [FLOW, "requireIntact(lookupKind === 'order' && !empty && (kind === 'edge' || kind === 'failure') &&"])),
  rebuildRow('flow: output key not JSON', 'replay-flow-output-order.ts:30', 'established', 'provider',
    flowOutput('["edge", 1'),
    intact('damaged-ruby-flow-receipt', [FLOW, 'const [kind, line, column, value, index] ='])),
  // replay-edge-arbitration.ts: the keyed plan's base candidate lookup reads the base schedule.
  rebuildRow('arbitration: no base schedule', 'replay-edge-arbitration.ts:63', 'established', 'provider',
    () => injectReturn(resolutionProducers, 'prepareResolutionEdgeCandidateLookup', undefined,
      stack => calledFrom('openReferenceEdgeArbitration', 'replay-edge-arbitration.ts').test(stack)),
    intact('missing-base-dependency-schedule', [ARBITRATION, "(seekBase, 'missing-base-dependency-schedule')", 'export function openReferenceEdgeArbitration('],
      'receipt-format')),
  // replay-dependency-publication.ts: the apply proved the predecessor's seal; at publication it is gone (a concurrent change).
  {
    label: 'publication: predecessor seal gone', site: 'replay-dependency-publication.ts:163', fixture: 'established', background: 2,
    edit: 'provider',
    fault: () => injectReturn(resolutionDependencies, 'dependencyReceipt', 'damaged',
      (stack, args) => args[1] === 'main' && firstSharedFile(stack) === 'replay-dependency-publication.ts'),
    exits: [{ class: 'RetryOrRefuse', reason: 'predecessor-changed-during-sync', condition: 'concurrent-change',
      site: [PUBLICATION, "dependencyReceipt(db, 'main') === 'sealed'"] }],
    route: 'refused:predecessor-changed-during-sync',
    rejects: { message: /needs-rebase: Sync refused \(predecessor-changed-during-sync\)/, kind: null, keepsOverlay: true },
  },
  // replay-reference-bundles.ts: an extraction receipt's reference range holds only its own file's references.
  rebuildRow('bundles: another file in a range', 'replay-reference-bundles.ts:71', 'established-call', 'helper',
    ({ overlay }) => writeOverlay(overlay, db => withoutTriggers(db, 'raw_unresolved_refs', () =>
      change(db, "UPDATE raw_unresolved_refs SET file_path = 'reader.py' WHERE file_path = 'helper.py'"))),
    intact('damaged-overlay-extraction-receipt', [BUNDLES, "requireIntact(found.every(ref => ref.file_path === path)"])),
];

test('the audit retype table has one row per reachable site', () => {
  expect(ROWS).toHaveLength(24);
  expect(new Set(ROWS.map(row => row.label)).size).toBe(ROWS.length);
  expect(new Set(ROWS.map(row => row.site)).size, 'one row per site').toBe(ROWS.length);
  for (const row of ROWS) expect(row.label.length, row.label).toBeLessThanOrEqual(40);
});

function applyEdit(root: string, edit: Edit): void {
  if (edit === 'provider') fs.writeFileSync(path.join(root, providerPath), withCall);
  else if (edit === 'helper') fs.writeFileSync(path.join(root, 'helper.py'), `${helper}\ndef helper_again():\n    return 3\n`);
  else fs.appendFileSync(path.join(root, 'methods.go'), 'func (*Beta) Edited() {}\n');
}

test.runIf(process.platform === 'linux').each(ROWS.map(row => [row.label, row] as const))('%s', async (_label, row) => {
  const context = await fixture(row.fixture, row.background);
  const { checkout, generation, root, directory, overlay } = context;
  const exits = path.join(directory, 'census');
  const record = path.join(directory, 'record.json');
  const before = fs.statSync(overlay).ino;
  const reach = row.fault(context);
  vi.stubEnv('CODEGRAPH_EDIT_SHAPE_CENSUS', exits);
  vi.stubEnv('CODEGRAPH_SYNC_RECORD', record);
  applyEdit(root, row.edit);
  const result = await syncShared(checkout).then(value => ({ value }), (error: unknown) => ({ error }));
  const lines = census(exits);
  const observed = {
    outcome: 'error' in result ? `${(result.error as Error)?.constructor?.name}: ${(result.error as Error)?.message}` : result.value,
    census: lines.map(({ class: kind, reason, condition, site, sink }) => ({ class: kind, reason, condition, site, sink })),
    record: fs.existsSync(record) ? JSON.parse(fs.readFileSync(record, 'utf8')) as { route: string | null; reason: string | null } : null,
  };
  if (reach) expect(reach.fired, `the injected fault fired; observed ${JSON.stringify(observed)}`).toBe(1);

  expect(lines.map(({ class: kind, reason, condition, site }) => ({ class: kind, reason, condition, site })),
    `census lines; observed ${JSON.stringify(observed)}`)
    .toEqual(row.exits.map(exit => ({ class: exit.class, reason: exit.reason, condition: exit.condition, site: siteOf(exit.site) })));
  for (const line of lines) {
    expect(line).toMatchObject({ version: 1, testFile: thisFile, testName: expect.getState().currentTestName,
      pid: process.pid, inSharedSync: true });
  }
  expect(observed.record, `record; observed ${JSON.stringify(observed)}`).toMatchObject({
    route: row.route, reason: row.route === null ? null : row.exits[0]!.reason });

  if (row.rejects) {
    const { message, kind, keepsOverlay } = row.rejects;
    if (!('error' in result)) throw new Error(`the sync published ${result.value}; expected ${message}; observed ${JSON.stringify(observed)}`);
    const { error } = result;
    if (!(error instanceof Error)) throw new Error(`the sync failed with a non-Error: ${String(error)}`);
    expect(error.message, error.stack).toMatch(message);
    expect(error instanceof IncompatibleOrDamaged, 'IncompatibleOrDamaged').toBe(kind === 'IncompatibleOrDamaged');
    expect(error instanceof RetryOrRefuse, 'RetryOrRefuse').toBe(false);
    if (kind === 'Error') expect(Object.getPrototypeOf(error), 'a plain Error').toBe(Error.prototype);
    if (keepsOverlay) expect(fs.statSync(overlay).ino, 'nothing was published over the overlay').toBe(before);
  } else {
    if ('error' in result) throw result.error;
    expect(result.value).toBe(generation);
  }
}, 120_000);

// callback-synthesizer.ts (item C): a shared base build seals the synthesis proposal
// receipt from every pass, so a worker failure at a scale where the main-thread
// retry is not tried fails the build instead of skipping the pass. A real shared
// base build has no pool (the resolver sets none with reference witnesses), so
// the test gives the synthesis a pool whose workers fail, and reports a graph past
// the retry limit to that function only.
test.runIf(process.platform === 'linux')('a failed worker pass fails a shared base build', async () => {
  const { checkout } = createCheckout('clean', 0);
  const calls: string[] = [];
  const pool = { size: 2, runSynthPass: async (name: string): Promise<{ edges: never[]; ms: number }> => {
    calls.push(name);
    throw new Error('injected worker failure');
  } };
  const synthesize = callbackSynthesizer.synthesizeCallbackEdges;
  vi.spyOn(callbackSynthesizer, 'synthesizeCallbackEdges').mockImplementation((...args) => {
    const sealing = (args[6] as { sealProposals?: unknown } | undefined)?.sealProposals;
    if (sealing) args[3] = pool;
    return synthesize(...args);
  });
  const count = QueryBuilder.prototype.getNodeAndEdgeCount;
  vi.spyOn(QueryBuilder.prototype, 'getNodeAndEdgeCount').mockImplementation(function (this: QueryBuilder) {
    const real = count.call(this);
    return /\bsynthesizeCallbackEdges\b/.test(new Error().stack ?? '') ? { ...real, nodes: 2_000_000 } : real;
  });
  const built = await buildBase(repo).then(manifest => ({ manifest }), (error: unknown) => ({ error }));
  expect(calls.length, 'a pass ran on the failing pool').toBeGreaterThan(0);
  expect('error' in built ? (built.error as Error).message : `published ${built.manifest.generation}`).toBe('injected worker failure');
  expect(fs.existsSync(path.join(checkout.repoDir, 'newest')), 'no base was published').toBe(false);
}, 120_000);
