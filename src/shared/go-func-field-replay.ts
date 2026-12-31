import type { QueryBuilder } from '../db/queries';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { Edge } from '../types';
import type { MaybeYield } from '../resolution/cooperative-yield';
import {
  goFuncFieldDigest, isGoFuncFieldProof, type GoFuncFieldInputKind, type GoFuncFieldProof,
} from '../resolution/go-func-field-inputs';
import type { ResolutionContext } from '../resolution/types';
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
