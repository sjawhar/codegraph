import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { GoFuncFieldProof } from '../resolution/go-func-field-inputs';
import { EDGE_KINDS, type Edge } from '../types';
import type { GoImplementsPartition } from '../resolution/go-implements-synthesis';
import type { OwnershipPartition } from '../resolution/go-method-contains-synthesizer';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import { asUnreadableInput } from './edit-shape-exit';
import { startSharedPhase } from './phases';
import { IncompatibleOrDamaged } from './replay-refusals';
import { stageGoFuncFieldDependencies } from './synthesis-dependencies';
import { seekDerivedReadsByPartition, writeDerivedReads, type DerivedRead } from './resolution-dependencies';
import { compareSynthesisPaths, EMITTER_PASS, type EventEmitterProposalOrder } from '../resolution/event-emitter-synthesizer';
import { TIER_PASS } from '../resolution/tier-synthesizer';
import {
  readSynthPassReceipt, synthPassEvaluators, synthPassReceiptReads, type StoredSynthesisProposal, type SynthPassCapture,
} from '../resolution/synthesis-pass-evaluators';

// Bump when the receipt format or the proposal selection rules change. Version 5
// (INFRA-6812 R9 PR c3, ruling 211): every registry pass stores its reads, a
// receipt and its gate reads. A base sealed at versions 2 to 4 has reads for 12
// passes only, so it opens no receipt and its next scoped sync refuses synthesis.
const SYNTHESIS_RECEIPT_VERSION = 5;
const GO_STRUCTURAL_PASSES = ['goMethodContains', 'goImplements'] as const;
const EDGE_KIND_SET: ReadonlySet<unknown> = new Set(EDGE_KINDS);
const BATCH_SIZE = 2000;

export interface OrderedSynthesisPass {
  readonly attempts: readonly SynthesisProposal[];
  readonly derivedPartitions: readonly DerivedPartitionUpdate[];
}

export interface SynthesisRun {
  /** Every registry pass's reads and proposals, in registry order. */
  passes: readonly SynthPassCapture[];
  goMethodContains: readonly Edge[];
  goImplements: readonly Edge[];
  goFuncFieldProof?: GoFuncFieldProof;
  /** goMethodContains partitions: their reads, and each proposal with its ownership order. */
  goOwnership?: readonly OwnershipPartition[];
  goImplementsPartitions?: readonly GoImplementsPartition[];
  admissionReads?: readonly DerivedRead[];
  inputMembershipReads?: readonly DerivedRead[];
}

type SynthesisProposalOrder = EventEmitterProposalOrder & { priority?: number; tie?: string };

export function compareSynthesisProposalOrders(a: SynthesisProposalOrder, b: SynthesisProposalOrder): number {
  return (a.priority ?? 0) - (b.priority ?? 0) ||
    compareSynthesisPaths(a.file, b.file) || a.offset - b.offset ||
    compareSynthesisPaths(a.tie ?? '', b.tie ?? '') || a.ordinal - b.ordinal;
}

export interface SynthesisProposal {
  pass: string;
  ordinal: number;
  edge: Edge;
  order?: SynthesisProposalOrder;
}

export interface SynthesisProposalReplacement {
  pass: string;
  partition: string;
  proposals: readonly SynthesisProposal[];
}

export function synthesisProposalPartition(proposal: SynthesisProposal): string {
  if (proposal.order) return proposal.order.partition;
  if (proposal.pass === GO_STRUCTURAL_PASSES[1]) return proposal.edge.target;
  return JSON.stringify([proposal.edge.source, proposal.edge.target]);
}

export interface SynthesisProposalReceipt {
  readonly scopedEmitter: boolean;
  readonly scopedTier?: boolean;
  /** Undefined requests exact synthesis. An empty array is a certified miss. */
  seek(source: string, target: string): SynthesisProposal[] | undefined;
  /** Structural attempts already passed through separate ordered graph inserts. */
  seekGoStructural(source: string, target: string): SynthesisProposal[] | undefined;
}

/** Match the registry's first-seen key, which ignores edge kind and location. */
export function synthesisProposalKey(source: string, target: string): string {
  return `${source}>${target}`;
}

export async function sealSynthesisProposals(
  db: SqliteDatabase,
  run: SynthesisRun,
  betweenBatches: () => Promise<void>,
): Promise<void> {
  // A failed seal fails the base build (B1Lead decision D-c): a base built without
  // its receipt would rebuild on every sync, reported as an older receipt format
  // (replay-bundle-synthesis.ts).
  const finish = startSharedPhase('synthesis-proposal-seal');
  let proposals = 0;
  // No catch: a failed seal fails the base build (risk 7.5). A base with a partial
  // seal and no receipt would otherwise read as one whose passes read nothing.
  function* memberships(): IterableIterator<DerivedRead> {
    for (const pass of run.passes) {
      yield* pass.reads;
      yield* synthPassReceiptReads(pass);
    }
    for (const partition of run.goOwnership ?? []) yield* partition.reads;
    for (const partition of run.goImplementsPartitions ?? []) yield* partition.reads;
    yield* run.admissionReads ?? [];
    yield* run.inputMembershipReads ?? [];
  }
  let batch: DerivedRead[] = [];
  for (const read of memberships()) {
    batch.push(read);
    if (batch.length < BATCH_SIZE) continue;
    writeDerivedReads(db, batch);
    batch = [];
    await betweenBatches();
  }
  if (batch.length) {
    writeDerivedReads(db, batch);
    await betweenBatches();
  }
  type StoredProposal = StoredSynthesisProposal;
  // Keyed replay keys a Go ownership proposal by its partition, file and line (withStructuralOrder), and
  // the exact-replay seed replaces a changed partition only with that order: store it with each row.
  function* goMethodContainsCandidates(): IterableIterator<StoredProposal> {
    const orders = new Map<string, SynthesisProposalOrder>();
    for (const partition of run.goOwnership ?? []) {
      for (const { edge, order } of partition.proposals) orders.set(synthesisProposalKey(edge.source, edge.target), order);
    }
    for (const edge of run.goMethodContains) yield { edge, order: orders.get(synthesisProposalKey(edge.source, edge.target)) };
  }
  function* goImplementsCandidates(): IterableIterator<StoredProposal> {
    if (!run.goImplementsPartitions) {
      for (const edge of run.goImplements) yield { edge };
      return;
    }
    for (const partition of run.goImplementsPartitions) yield* partition.proposals;
  }
  for (const [table, passes] of [
    ['synthesis_proposals', run.passes.map(pass => pass.proposals)],
    ['synthesis_go_structural', [goMethodContainsCandidates(), goImplementsCandidates()]],
  ] as const) {
    db.exec(`CREATE TABLE main.${table} (
      pair_key TEXT NOT NULL, pass_index INTEGER NOT NULL, ordinal INTEGER NOT NULL, edge TEXT NOT NULL,
      PRIMARY KEY (pair_key, pass_index, ordinal)
    ) STRICT, WITHOUT ROWID`);
    const insert = db.prepare(`INSERT INTO main.${table} VALUES (?, ?, ?, ?)`);
    const writeBatch = db.transaction((batch: readonly StoredProposal[], pass: number, start: number) => {
      for (const [i, { edge, order }] of batch.entries()) {
        insert.run(synthesisProposalKey(edge.source, edge.target), pass, start + i, JSON.stringify(order ? { edge, order } : edge));
      }
      proposals += batch.length;
    });
    for (const [pass, entries] of (passes as readonly Iterable<StoredProposal>[]).entries()) {
      let batch: StoredProposal[] = [];
      let start = 0;
      for (const proposal of entries) {
        batch.push(proposal);
        if (batch.length < BATCH_SIZE) continue;
        writeBatch(batch, pass, start);
        start += batch.length;
        batch = [];
        await betweenBatches();
      }
      if (batch.length) {
        writeBatch(batch, pass, start);
        await betweenBatches();
      }
    }
  }
  const sealGoDependencies = run.goFuncFieldProof &&
    await stageGoFuncFieldDependencies(db, run.goFuncFieldProof, betweenBatches);
  // The base database is fresh and private. A reader may trust a miss only
  // after this final transaction seals both completely written tables.
  db.transaction(() => {
    db.exec(`CREATE TABLE main.synthesis_proposal_receipt (version INTEGER NOT NULL, registry TEXT NOT NULL, icu TEXT NOT NULL) STRICT;
      ${['synthesis_proposals', 'synthesis_go_structural'].flatMap(table => ['INSERT', 'UPDATE', 'DELETE'].map(op =>
        `CREATE TRIGGER ${table}_invalidate_${op.toLowerCase()} AFTER ${op} ON ${table}
          BEGIN DELETE FROM synthesis_proposal_receipt; END;`)).join('\n')}`);
    db.prepare('INSERT INTO main.synthesis_proposal_receipt VALUES (?, ?, ?)')
      .run(SYNTHESIS_RECEIPT_VERSION, JSON.stringify(run.passes.map(pass => pass.pass)), process.versions.icu ?? '');
    sealGoDependencies?.();
  })();
  finish(undefined, { proposals, sealed: 1 });
}

function isProposalEdge(value: unknown): value is Edge {
  if (value === null || typeof value !== 'object') return false;
  const e = value as Partial<Edge>;
  return typeof e.source === 'string' && e.source.length > 0 && typeof e.target === 'string' && e.target.length > 0 &&
    EDGE_KIND_SET.has(e.kind) && (e.line === undefined || Number.isSafeInteger(e.line)) &&
    (e.column === undefined || Number.isSafeInteger(e.column)) &&
    (e.provenance === undefined || e.provenance === 'heuristic' || e.provenance === 'tree-sitter' || e.provenance === 'scip') &&
    (e.metadata === undefined || (e.metadata !== null && typeof e.metadata === 'object' && !Array.isArray(e.metadata)));
}

function isSynthesisProposalOrder(value: unknown): value is SynthesisProposalOrder {
  if (value === null || typeof value !== 'object') return false;
  const order = value as Partial<SynthesisProposalOrder>;
  return typeof order.partition === 'string' && typeof order.file === 'string' &&
    typeof order.offset === 'number' && Number.isSafeInteger(order.offset) && order.offset >= 0 &&
    typeof order.ordinal === 'number' && Number.isSafeInteger(order.ordinal) && order.ordinal >= 0 &&
    (order.priority === undefined || (Number.isSafeInteger(order.priority) && order.priority >= 0)) &&
    (order.tie === undefined || typeof order.tie === 'string');
}

/** Decode both the original edge payload and the ordered partition proposal format. */
export function decodeSynthesisProposal(
  pass: string, ordinal: unknown, payload: unknown, pairKey: string, ordered: boolean | 'optional',
): SynthesisProposal | undefined {
  if (typeof ordinal !== 'number' || !Number.isSafeInteger(ordinal) || ordinal < 0 || typeof payload !== 'string') return undefined;
  const value: unknown = JSON.parse(payload);
  if (ordered !== false && value !== null && typeof value === 'object' && 'edge' in value && 'order' in value) {
    const { edge, order } = value;
    if (!isProposalEdge(edge) || synthesisProposalKey(edge.source, edge.target) !== pairKey || !isSynthesisProposalOrder(order)) return undefined;
    if (pass === EMITTER_PASS && (edge.metadata?.synthesizedBy !== 'event-emitter' ||
        edge.metadata.event !== order.partition)) return undefined;
    if (pass === GO_STRUCTURAL_PASSES[0] && (edge.metadata?.synthesizedBy !== 'go-method-contains' ||
        edge.line !== order.offset)) return undefined;
    if (pass === TIER_PASS) {
      const channel = order.priority === 0 ? 'http-client' : order.priority === 1 ? 'queue-job'
        : order.priority === 2 ? 'event-bus' : undefined;
      if (channel === undefined || edge.metadata?.synthesizedBy !== channel) return undefined;
    }
    return { pass, ordinal, edge, order };
  }
  if (ordered === true || !isProposalEdge(value) || synthesisProposalKey(value.source, value.target) !== pairKey) return undefined;
  return { pass, ordinal, edge: value };
}

/** Every registry pass has one receipt, of its current evaluator's version. */
function synthPassReceiptsCurrent(db: SqliteDatabase, schema: 'base' | 'main', registry: readonly string[]): boolean {
  const versions = new Map(synthPassEvaluators().map(evaluator => [evaluator.pass, evaluator.version]));
  const stored = { byPartition: (boundary: string, pass: string, partition: string) =>
    seekDerivedReadsByPartition(db, schema, boundary, pass, partition) };
  return registry.every(pass => versions.has(pass) && readSynthPassReceipt(stored, pass)?.version === versions.get(pass));
}

/** The scheduler opens the last sealed base once, then reads only changed pairs. */
export function openSynthesisProposalReceipt(
  db: SqliteDatabase,
  expectedRegistry: readonly string[],
  schema: 'base' | 'main' = 'base',
): SynthesisProposalReceipt | undefined {
  try {
    const registry = [...expectedRegistry];
    const header = db.prepare(`SELECT version, registry, icu FROM ${schema}.synthesis_proposal_receipt LIMIT 2`).all();
    const version = header[0]?.version;
    if (header.length !== 1 || version !== SYNTHESIS_RECEIPT_VERSION ||
        header[0].registry !== JSON.stringify(registry) ||
        header[0].icu !== (process.versions.icu ?? '') ||
        !synthPassReceiptsCurrent(db, schema, registry)) return undefined;
    const prepareSeek = (table: string, passes: readonly string[]) => {
      const statement = db.prepare(`SELECT pass_index, ordinal, edge FROM ${schema}.${table}
        INDEXED BY sqlite_autoindex_${table}_1 WHERE pair_key = ? ORDER BY pass_index, ordinal`);
      return (source: string, target: string): SynthesisProposal[] | undefined => {
        try {
          const key = synthesisProposalKey(source, target);
          const proposals: SynthesisProposal[] = [];
          for (const row of statement.iterate(key)) {
            const pass = passes[row.pass_index];
            if (!Number.isSafeInteger(row.pass_index) || pass === undefined) return undefined;
            const ordered = pass === EMITTER_PASS || pass === TIER_PASS ? true : 'optional';
            const proposal = decodeSynthesisProposal(pass, row.ordinal, row.edge, key, ordered);
            if (!proposal) return undefined;
            proposals.push(proposal);
          }
          return proposals;
        } catch (error) {
          // A pair read that fails proves nothing about the pair (B1Lead decision D-c):
          // a busy or unreadable read refuses the sync, a schema error in the sealed
          // receipt is damage, and any other error is a defect (M5). Only the open
          // reads around an older receipt format (the outer catch). A payload
          // that is not JSON is damage: the seal stores JSON.stringify output.
          if (error instanceof SyntaxError) throw Object.assign(new IncompatibleOrDamaged('damaged-synthesis-proposal-receipt'), { cause: error });
          throw asUnreadableInput(error);
        }
      };
    };
    return {
      scopedEmitter: true,
      scopedTier: true,
      seek: prepareSeek('synthesis_proposals', registry),
      seekGoStructural: prepareSeek('synthesis_go_structural', GO_STRUCTURAL_PASSES),
    };
  } catch (error) {
    // Compatible older bases and interrupted seals have no usable receipt: a
    // SQLite schema error ("no such table", index or column) is a format read
    // around. A busy or unreadable read refuses the sync, and any other error
    // is a defect (M5); neither is a receipt format.
    const typed = asUnreadableInput(error);
    if (typed !== error && typed instanceof IncompatibleOrDamaged) return undefined;
    throw typed;
  }
}
