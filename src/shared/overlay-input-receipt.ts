import { createHash } from 'node:crypto';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { asUnreadableInput } from './edit-shape-exit';
import { IncompatibleOrDamaged, requireIntact, RetryOrRefuse } from './replay-refusals';
import type { InputFile } from './snapshot';

const TABLE = 'overlay_input_receipt';
const ROOT = 'shared_overlay_input_root_v1';

type Branch = readonly [prefix: string, digest: string];
type Payload = readonly [input: string | null, children: readonly Branch[]];

type Tree = {
  root: Branch;
  nodes: Pick<ReadonlyMap<string, Payload>, 'get'>;
};

interface Discovery {
  paths: string[];
  comparisons: number;
  branchesCompared: number;
  nodesVisited: number;
  priorRowsRead: number;
}

export interface OverlayInputReceipt {
  /** The changed inputs, unless the prior overlay's receipt could not be read. */
  discovery?: Discovery;
  /** Why the prior overlay's receipt could not be read: damage, or an unreadable database. */
  refusal?: IncompatibleOrDamaged | RetryOrRefuse;
  publish(db: SqliteDatabase, fromPrior: boolean): { metadataWritten: number; receiptWritten: number };
}

function digest(prefix: string, payload: Payload): string {
  return createHash('sha256').update(JSON.stringify([prefix, ...payload])).digest('hex');
}

// Snapshot paths are already sorted by JavaScript string order. Compress every
// chain with a single child into one prefix, so a lone edit visits only the
// branches that distinguish its path from other inputs.
function tree(inputs: readonly InputFile[]): Tree {
  const nodes = new Map<string, Payload>();
  function build(start: number, end: number, prefix: string): Branch {
    let input: string | null = null;
    if (start < end && inputs[start]![0] === prefix) input = inputs[start++]![1];
    const children: Branch[] = [];
    while (start < end) {
      const first = inputs[start]![0];
      const char = first[prefix.length];
      let after = start + 1;
      while (after < end && inputs[after]![0][prefix.length] === char) after++;
      const last = inputs[after - 1]![0];
      let common = prefix.length + 1;
      while (common < first.length && first[common] === last[common]) common++;
      children.push(build(start, after, first.slice(0, common)));
      start = after;
    }
    const payload: Payload = [input, children];
    const hash = digest(prefix, payload);
    nodes.set(hash, payload);
    return [prefix, hash];
  }
  return { root: build(0, inputs.length, ''), nodes };
}

function isBranch(value: unknown): value is Branch {
  return Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' &&
    typeof value[1] === 'string' && /^[a-f0-9]{64}$/.test(value[1]);
}

function readPayload(hash: string, value: unknown): Payload {
  // Each row is addressed by the digest of its content: a missing, malformed or
  // mismatched row is verified damage.
  requireIntact(typeof value === 'string', 'damaged-overlay-input-receipt');
  const row: unknown = JSON.parse(value);
  requireIntact(Array.isArray(row) && row.length === 3, 'damaged-overlay-input-receipt');
  const [prefix, input, children] = row;
  requireIntact(typeof prefix === 'string' && (input === null || typeof input === 'string') &&
    Array.isArray(children) && children.every(child => isBranch(child) &&
      child[0].length > prefix.length && child[0].startsWith(prefix)) &&
    digest(prefix, [input, children]) === hash, 'damaged-overlay-input-receipt');
  return [input, children];
}

function changedInputs(before: Tree, after: Tree, discovery: Discovery) {
  const removed = new Set<string>();
  const inserted = new Set<string>();
  const paths = new Set<string>();
  function compare(oldBranch?: Branch, newBranch?: Branch) {
    discovery.branchesCompared++;
    if (oldBranch?.[1] === newBranch?.[1]) return;
    discovery.nodesVisited++;
    const [oldPrefix, oldHash] = oldBranch ?? ['', ''];
    const [newPrefix, newHash] = newBranch ?? ['', ''];
    const [oldInput, oldChildren] = oldBranch ? before.nodes.get(oldHash)! : [null, []];
    const [newInput, newChildren] = newBranch ? after.nodes.get(newHash)! : [null, []];
    if (oldBranch && newBranch && oldPrefix === newPrefix) {
      removed.add(oldHash);
      inserted.add(newHash);
      if (oldInput !== null || newInput !== null) {
        discovery.comparisons++;
        if (oldInput !== newInput) paths.add(oldPrefix);
      }
      const children = new Map(newChildren.map(branch => [branch[0][newPrefix.length], branch]));
      for (const branch of oldChildren) {
        const key = branch[0][oldPrefix.length];
        compare(branch, children.get(key));
        children.delete(key);
      }
      for (const branch of children.values()) compare(undefined, branch);
    } else if (oldBranch && newBranch && newPrefix.startsWith(oldPrefix)) {
      removed.add(oldHash);
      if (oldInput !== null) { discovery.comparisons++; paths.add(oldPrefix); }
      const shared = oldChildren.find(branch => branch[0][oldPrefix.length] === newPrefix[oldPrefix.length]);
      compare(shared, newBranch);
      for (const branch of oldChildren) if (branch !== shared) compare(branch);
    } else if (oldBranch && newBranch && oldPrefix.startsWith(newPrefix)) {
      inserted.add(newHash);
      if (newInput !== null) { discovery.comparisons++; paths.add(newPrefix); }
      const shared = newChildren.find(branch => branch[0][newPrefix.length] === oldPrefix[newPrefix.length]);
      compare(oldBranch, shared);
      for (const branch of newChildren) if (branch !== shared) compare(undefined, branch);
    } else if (oldBranch && newBranch) {
      compare(oldBranch);
      compare(undefined, newBranch);
    } else if (oldBranch) {
      removed.add(oldHash);
      if (oldInput !== null) { discovery.comparisons++; paths.add(oldPrefix); }
      for (const branch of oldChildren) compare(branch);
    } else if (newBranch) {
      inserted.add(newHash);
      if (newInput !== null) { discovery.comparisons++; paths.add(newPrefix); }
      for (const branch of newChildren) compare(undefined, branch);
    }
  }
  compare(before.root, after.root);
  discovery.paths = [...paths].sort();
  return { removed, inserted };
}

function readPrior(db: SqliteDatabase, base: Tree, discovery: Discovery): Tree {
  const value = db.prepare('SELECT value FROM main.project_metadata WHERE key = ?').get(ROOT)?.value;
  // Every publication with a delta writes the root, and a trigger deletes it
  // when any receipt row changes: a missing root is verified damage.
  requireIntact(typeof value === 'string', 'damaged-overlay-input-receipt');
  const root: unknown = JSON.parse(value);
  requireIntact(isBranch(root) && root[0] === '', 'damaged-overlay-input-receipt');
  const read = db.prepare(`SELECT payload FROM main.${TABLE} WHERE digest = ?`);
  const loaded = new Map<string, Payload>();
  return { root, nodes: {
    get(hash: string) {
      const existing = base.nodes.get(hash) ?? loaded.get(hash);
      if (existing) return existing;
      const row = read.get(hash);
      discovery.priorRowsRead++;
      const payload = readPayload(hash, row?.payload);
      loaded.set(hash, payload);
      return payload;
    },
  } };
}

export function prepareOverlayInputReceipt(
  baseInputs: readonly InputFile[], currentInputs: readonly InputFile[], donor?: SqliteDatabase,
): OverlayInputReceipt {
  const base = tree(baseInputs);
  const current = tree(currentInputs);
  const discovery: Discovery = { paths: [], comparisons: 0, branchesCompared: 0, nodesVisited: 0, priorRowsRead: 0 };
  let edits: ReturnType<typeof changedInputs> | undefined;
  let refusal: IncompatibleOrDamaged | RetryOrRefuse | undefined;
  try {
    edits = changedInputs(donor ? readPrior(donor, base, discovery) : base, current, discovery);
  } catch (error) {
    // The sync rebuilds from a damaged receipt and refuses on an unreadable one;
    // any other error is a defect (M5).
    const typed = error instanceof SyntaxError ? new IncompatibleOrDamaged('damaged-overlay-input-receipt') : asUnreadableInput(error);
    if (!(typed instanceof IncompatibleOrDamaged || typed instanceof RetryOrRefuse)) throw typed;
    refusal = typed;
  }
  return {
    discovery: edits && discovery,
    refusal,
    publish(db, fromPrior) {
      const deleteRoot = db.prepare('DELETE FROM main.project_metadata WHERE key = ?').run(ROOT);
      let receiptWritten = 0;
      const write = db.prepare('INSERT OR REPLACE INTO main.project_metadata VALUES (?, ?, ?)');
      if (!fromPrior) {
        db.exec(`CREATE TABLE main.${TABLE} (
          digest TEXT PRIMARY KEY, payload TEXT NOT NULL
        ) STRICT, WITHOUT ROWID;
          ${['INSERT', 'UPDATE', 'DELETE'].map(op => `CREATE TRIGGER ${TABLE}_invalidate_${op.toLowerCase()}
            AFTER ${op} ON ${TABLE} BEGIN DELETE FROM project_metadata WHERE key = '${ROOT}'; END;`).join('\n')}`);
      } else {
        if (!edits) throw new Error('Patched overlay lacks a proved input receipt');
        const remove = db.prepare(`DELETE FROM main.${TABLE} WHERE digest = ?`);
        for (const hash of edits.removed) if (!base.nodes.get(hash)) receiptWritten += remove.run(hash).changes;
      }
      const insert = db.prepare(`INSERT INTO main.${TABLE} VALUES (?, ?)`);
      function add(branch: Branch, descend: boolean) {
        const [prefix, hash] = branch;
        if (base.nodes.get(hash)) return;
        const payload = current.nodes.get(hash)!;
        receiptWritten += insert.run(hash, JSON.stringify([prefix, ...payload])).changes;
        if (descend) for (const child of payload[1]) add(child, true);
      }
      if (fromPrior) {
        for (const branch of changedBranches(current, edits!.inserted)) add(branch, false);
      } else {
        add(current.root, true);
      }
      const rootWrite = write.run(ROOT, JSON.stringify(current.root), Date.now());
      return { metadataWritten: deleteRoot.changes + rootWrite.changes, receiptWritten };
    },
  };
}

function* changedBranches(current: Tree, inserted: ReadonlySet<string>, branch = current.root): Iterable<Branch> {
  if (!inserted.has(branch[1])) return;
  yield branch;
  for (const child of current.nodes.get(branch[1])![1]) yield* changedBranches(current, inserted, child);
}
