import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { GoFuncFieldProof } from '../resolution/go-func-field-inputs';
import { EDGE_KINDS, type Edge } from '../types';
import { startSharedPhase } from './phases';
import { stageGoFuncFieldDependencies } from './synthesis-dependencies';
import { writeDerivedReads, type DerivedRead } from './resolution-dependencies';
import type { EventEmitterPartition, EventEmitterProposalOrder } from '../resolution/event-emitter-synthesizer';

// Bump when the receipt format or the proposal selection rules change.
const LEGACY_VERSION = 2;
const SCOPED_EMITTER_VERSION = 3;
const GO_STRUCTURAL_PASSES = ['goMethodContains', 'goImplements'] as const;
const EDGE_KIND_SET: ReadonlySet<unknown> = new Set(EDGE_KINDS);
const BATCH_SIZE = 2000;

type PassOutput = { name: string; edges: readonly Edge[] };

export interface SynthesisRun {
  passes: readonly PassOutput[];
  goMethodContains: readonly Edge[];
  goImplements: readonly Edge[];
  goFuncFieldProof?: GoFuncFieldProof;
  emitterPartitions?: readonly EventEmitterPartition[];
  goOwnershipReads?: readonly (readonly DerivedRead[])[];
}

export interface SynthesisProposal {
  pass: string;
  ordinal: number;
  edge: Edge;
  order?: EventEmitterProposalOrder;
}

export interface SynthesisProposalReceipt {
  readonly scopedEmitter: boolean;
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
  const finish = startSharedPhase('synthesis-proposal-seal');
  let proposals = 0;
  let sealed = false;
  try {
    const emitterPartitions = run.emitterPartitions;
    function* memberships(): IterableIterator<DerivedRead> {
      for (const partition of emitterPartitions ?? []) yield* partition.reads;
      for (const reads of run.goOwnershipReads ?? []) yield* reads;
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
    type StoredProposal = { edge: Edge; order?: EventEmitterProposalOrder };
    function* candidates(pass: PassOutput): IterableIterator<StoredProposal> {
      if (pass.name === 'emitterEdges' && emitterPartitions) {
        for (const partition of emitterPartitions) yield* partition.proposals;
      } else {
        for (const edge of pass.edges) yield { edge };
      }
    }
    for (const [table, passes] of [
      ['synthesis_proposals', run.passes.map(candidates)],
      ['synthesis_go_structural', [
        candidates({ name: GO_STRUCTURAL_PASSES[0], edges: run.goMethodContains }),
        candidates({ name: GO_STRUCTURAL_PASSES[1], edges: run.goImplements }),
      ]],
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
      for (const [pass, entries] of passes.entries()) {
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
        .run(emitterPartitions ? SCOPED_EMITTER_VERSION : LEGACY_VERSION,
          JSON.stringify(run.passes.map(pass => pass.name)), process.versions.icu ?? '');
      sealGoDependencies?.();
    })();
    sealed = true;
  } catch {
    // A failed optional receipt leaves the synthesized graph usable.
  }
  finish(undefined, { proposals, sealed: Number(sealed) });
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

function isEmitterProposalOrder(value: unknown): value is EventEmitterProposalOrder {
  if (value === null || typeof value !== 'object') return false;
  const order = value as Partial<EventEmitterProposalOrder>;
  return typeof order.partition === 'string' && typeof order.file === 'string' &&
    typeof order.offset === 'number' && Number.isSafeInteger(order.offset) && order.offset >= 0 &&
    typeof order.ordinal === 'number' && Number.isSafeInteger(order.ordinal) && order.ordinal >= 0;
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
    if (header.length !== 1 || (version !== LEGACY_VERSION && version !== SCOPED_EMITTER_VERSION) ||
        header[0].registry !== JSON.stringify(registry) ||
        header[0].icu !== (process.versions.icu ?? '')) return undefined;
    const prepareSeek = (table: string, passes: readonly string[]) => {
      const statement = db.prepare(`SELECT pass_index, ordinal, edge FROM ${schema}.${table}
        INDEXED BY sqlite_autoindex_${table}_1 WHERE pair_key = ? ORDER BY pass_index, ordinal`);
      return (source: string, target: string): SynthesisProposal[] | undefined => {
        try {
          const key = synthesisProposalKey(source, target);
          const proposals: SynthesisProposal[] = [];
          for (const row of statement.iterate(key)) {
            const pass = passes[row.pass_index];
            if (!Number.isSafeInteger(row.pass_index) || pass === undefined ||
                !Number.isSafeInteger(row.ordinal) || row.ordinal < 0 || typeof row.edge !== 'string') return undefined;
            const value: unknown = JSON.parse(row.edge);
            if (version === SCOPED_EMITTER_VERSION && pass === 'emitterEdges') {
              if (value === null || typeof value !== 'object' || !('edge' in value) || !('order' in value)) return undefined;
              const { edge, order } = value;
              if (!isProposalEdge(edge) || synthesisProposalKey(edge.source, edge.target) !== key ||
                  !isEmitterProposalOrder(order) || edge.metadata?.synthesizedBy !== 'event-emitter' ||
                  edge.metadata.event !== order.partition) return undefined;
              proposals.push({ pass, ordinal: row.ordinal, edge, order });
            } else {
              if (!isProposalEdge(value) || synthesisProposalKey(value.source, value.target) !== key) return undefined;
              proposals.push({ pass, ordinal: row.ordinal, edge: value });
            }
          }
          return proposals;
        } catch {
          return undefined;
        }
      };
    };
    return {
      scopedEmitter: version === SCOPED_EMITTER_VERSION,
      seek: prepareSeek('synthesis_proposals', registry),
      seekGoStructural: prepareSeek('synthesis_go_structural', GO_STRUCTURAL_PASSES),
    };
  } catch {
    // Compatible older bases and interrupted seals have no usable receipt.
    return undefined;
  }
}
