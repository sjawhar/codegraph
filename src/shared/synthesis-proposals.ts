import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { GoFuncFieldProof } from '../resolution/go-func-field-inputs';
import { EDGE_KINDS, type Edge } from '../types';
import { startSharedPhase } from './phases';
import { stageGoFuncFieldDependencies } from './synthesis-dependencies';

// Bump when the receipt format or the proposal selection rules change.
const VERSION = 2;
const GO_STRUCTURAL_PASSES = ['goMethodContains', 'goImplements'] as const;
const EDGE_KIND_SET: ReadonlySet<unknown> = new Set(EDGE_KINDS);
const BATCH_SIZE = 2000;

type PassOutput = { name: string; edges: readonly Edge[] };

export interface SynthesisRun {
  passes: readonly PassOutput[];
  goMethodContains: readonly Edge[];
  goImplements: readonly Edge[];
  goFuncFieldProof?: GoFuncFieldProof;
}

export interface SynthesisProposal {
  pass: string;
  ordinal: number;
  edge: Edge;
}

export interface SynthesisProposalReceipt {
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
    for (const [table, passes] of [
      ['synthesis_proposals', run.passes.map(pass => pass.edges)],
      ['synthesis_go_structural', [run.goMethodContains, run.goImplements]],
    ] as const) {
      db.exec(`CREATE TABLE main.${table} (
        pair_key TEXT NOT NULL, pass_index INTEGER NOT NULL, ordinal INTEGER NOT NULL, edge TEXT NOT NULL,
        PRIMARY KEY (pair_key, pass_index, ordinal)
      ) STRICT, WITHOUT ROWID`);
      const insert = db.prepare(`INSERT INTO main.${table} VALUES (?, ?, ?, ?)`);
      const writeBatch = db.transaction((edges: readonly Edge[], pass: number, start: number) => {
        const end = Math.min(start + BATCH_SIZE, edges.length);
        for (let i = start; i < end; i++) {
          const edge = edges[i]!;
          insert.run(synthesisProposalKey(edge.source, edge.target), pass, i, JSON.stringify(edge));
        }
        proposals += end - start;
      });
      for (const [pass, edges] of passes.entries()) {
        for (let start = 0; start < edges.length; start += BATCH_SIZE) {
          writeBatch(edges, pass, start);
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
        .run(VERSION, JSON.stringify(run.passes.map(pass => pass.name)), process.versions.icu ?? '');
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

/** The scheduler opens the last sealed base once, then reads only changed pairs. */
export function openSynthesisProposalReceipt(
  db: SqliteDatabase,
  expectedRegistry: readonly string[],
  schema: 'base' | 'main' = 'base',
): SynthesisProposalReceipt | undefined {
  try {
    const registry = [...expectedRegistry];
    const header = db.prepare(`SELECT version, registry, icu FROM ${schema}.synthesis_proposal_receipt LIMIT 2`).all();
    if (header.length !== 1 || header[0].version !== VERSION || header[0].registry !== JSON.stringify(registry) ||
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
            const edge: unknown = JSON.parse(row.edge);
            if (!isProposalEdge(edge) || synthesisProposalKey(edge.source, edge.target) !== key) return undefined;
            proposals.push({ pass, ordinal: row.ordinal, edge });
          }
          return proposals;
        } catch {
          return undefined;
        }
      };
    };
    return {
      seek: prepareSeek('synthesis_proposals', registry),
      seekGoStructural: prepareSeek('synthesis_go_structural', GO_STRUCTURAL_PASSES),
    };
  } catch {
    // Compatible older bases and interrupted seals have no usable receipt.
    return undefined;
  }
}
