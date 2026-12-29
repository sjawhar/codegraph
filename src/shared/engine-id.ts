import { createHash } from 'node:crypto';
import { CURRENT_SCHEMA_VERSION } from '../db/migrations';
import { EXTRACTION_VERSION } from '../extraction/extraction-version';
import { resolveParseTimeoutMs } from '../extraction/parse-budget';
import { CodeGraphPackageVersion } from '../mcp/version';

const ambiguousNameCeiling = Number.parseInt(process.env.CODEGRAPH_AMBIGUOUS_NAME_CEILING ?? '', 10);

export const engine = {
  cli: CodeGraphPackageVersion,
  extraction: EXTRACTION_VERSION,
  schema: CURRENT_SCHEMA_VERSION,
  search: 1,
  resolutionInputs: 2,
  overlay: 1,
  // Keep these predicates in step with name-matcher.ts and tree-sitter.ts.
  ambiguousNameCeiling: Number.isFinite(ambiguousNameCeiling) && ambiguousNameCeiling > 0 ? ambiguousNameCeiling : 500,
  settings: {
    CODEGRAPH_PARSE_TIMEOUT_MS: resolveParseTimeoutMs(process.env.CODEGRAPH_PARSE_TIMEOUT_MS),
    CODEGRAPH_VALUE_REFS: process.env.CODEGRAPH_VALUE_REFS !== '0',
  },
};

export const engineId = JSON.stringify(engine);
export const engineHash = createHash('sha256').update(engineId).digest('hex');
