import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { GoFuncFieldInputKind } from '../resolution/go-func-field-inputs';
import { sealSynthesisProposals, type SynthesisRun } from './synthesis-proposals';
import { captureSynthesisEdgeSpan } from './synthesis-edge-span';

export interface GoFuncFieldSynthesis {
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

export function captureGoFuncFieldSynthesis(db: SqliteDatabase): GoFuncFieldSynthesis {
  return {
    captureEdgeSpan: () => captureSynthesisEdgeSpan(db),
    sealProposals: (run, betweenBatches) => sealSynthesisProposals(db, run, betweenBatches),
  };
}
