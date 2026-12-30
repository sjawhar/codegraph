import type { QueryBuilder } from '../db/queries';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { Edge } from '../types';
import type { MaybeYield } from '../resolution/cooperative-yield';
import {
  goFuncFieldDigest, GoFuncFieldInputs, isGoFuncFieldProof, type GoFuncFieldInputKind, type GoFuncFieldProof,
} from '../resolution/go-func-field-inputs';
import type { ResolutionContext } from '../resolution/types';
import { startSharedPhase } from './phases';
import { sealSynthesisProposals, type SynthesisRun } from './synthesis-proposals';
import { captureSynthesisEdgeSpan } from './synthesis-edge-span';

export const GO_FUNC_FIELD_PROPOSALS_KEY = 'shared_go_func_field_proposals';
const VERSION = 1;

export interface GoFuncFieldSynthesis {
  seal?: (edges: Edge[], proof: GoFuncFieldProof) => (() => void) | undefined;
  reuse?: (queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield) => Promise<Edge[] | undefined>;
  sealProposals?: (run: SynthesisRun, betweenBatches: () => Promise<void>) => Promise<void>;
  captureEdgeSpan?: () => () => void;
}

export interface GoFuncFieldReplayWork {
  result: 'not-attempted' | 'unavailable' | 'mismatch' | 'reused';
  changedInput?: GoFuncFieldInputKind;
  checks: number;
  edgeSeeks: number;
  nodeSeeks: number;
  proposals: number;
}

export function captureGoFuncFieldSynthesis(queries: QueryBuilder, db: SqliteDatabase): GoFuncFieldSynthesis {
  return {
    captureEdgeSpan: () => captureSynthesisEdgeSpan(db),
    sealProposals: (run, betweenBatches) => sealSynthesisProposals(db, run, betweenBatches),
    seal(edges, proof) {
      try {
        if (!isGoFuncFieldProof(proof)) return undefined;
        const record = JSON.stringify({ version: VERSION, icu: process.versions.icu, edges, proof,
          digest: goFuncFieldDigest([edges, proof]) });
        return () => {
          try { queries.setMetadata(GO_FUNC_FIELD_PROPOSALS_KEY, record); } catch { /* An unsealed base uses the exact pass. */ }
        };
      } catch {
        // A proposal record that cannot be serialized must leave normal synthesis intact.
        return undefined;
      }
    },
  };
}

function isProposal(value: unknown): value is Edge {
  if (value === null || typeof value !== 'object') return false;
  const e = value as Partial<Edge>;
  const m = e.metadata;
  return typeof e.source === 'string' && e.source.length > 0 && typeof e.target === 'string' && e.target.length > 0 &&
    e.kind === 'calls' && e.provenance === 'heuristic' && typeof e.line === 'number' && Number.isSafeInteger(e.line) && e.line > 0 &&
    Object.keys(e).length === 6 && m !== undefined && m !== null && typeof m === 'object' &&
    m.synthesizedBy === 'go-func-field' && typeof m.field === 'string' && typeof m.registeredAt === 'string' &&
    (m.via === undefined || typeof m.via === 'string') && Object.keys(m).length === (m.via === undefined ? 3 : 4);
}

function readDonor(db: SqliteDatabase): { edges: Edge[]; proof: GoFuncFieldProof } | undefined {
  try {
    const row = db.prepare('SELECT value FROM base.project_metadata WHERE key = ?').get(GO_FUNC_FIELD_PROPOSALS_KEY);
    if (typeof row?.value !== 'string') return undefined;
    const { version, icu, edges, proof, digest } = JSON.parse(row.value);
    if (version !== VERSION || icu !== process.versions.icu ||
        !Array.isArray(edges) || !edges.every(isProposal) || !isGoFuncFieldProof(proof) ||
        digest !== goFuncFieldDigest([edges, proof])) return undefined;
    return { edges, proof };
  } catch {
    // This optional record can be missing or unreadable in a compatible base.
    return undefined;
  }
}

export function replayGoFuncFieldSynthesis(db: SqliteDatabase, work: GoFuncFieldReplayWork): GoFuncFieldSynthesis {
  return {
    async reuse(queries, ctx, onYield) {
      const finishRead = startSharedPhase('go-func-field-read-proof');
      const donor = readDonor(db);
      finishRead();
      if (!donor) {
        work.result = 'unavailable';
        return undefined;
      }
      const inputs = new GoFuncFieldInputs(queries, ctx);
      const finishVerify = startSharedPhase('go-func-field-verify-proof');
      try {
        work.changedInput = await inputs.firstChanged(donor.proof, onYield, kind => {
          work.checks++;
          if (kind === 'calls' || kind === 'functionValues' || kind === 'members' || kind === 'instances') work.edgeSeeks++;
          if (kind === 'name' || kind === 'fileNodes' || kind === 'node') work.nodeSeeks++;
        });
        if (work.changedInput === undefined) {
          work.result = 'reused';
          work.proposals = donor.edges.length;
          return donor.edges;
        }
      } catch {
        // Unreadable proof inputs require the exact pass. The ordinary replay
        // input verifier still reports any source change observed by a check.
      } finally {
        finishVerify();
      }
      work.result = 'mismatch';
      return undefined;
    },
  };
}
