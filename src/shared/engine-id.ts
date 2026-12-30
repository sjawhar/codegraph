import { createHash } from 'node:crypto';
import { CURRENT_SCHEMA_VERSION } from '../db/migrations';
import { EXTRACTION_VERSION } from '../extraction/extraction-version';
import { resolveParseTimeoutMs } from '../extraction/parse-budget';
import { resolveAmbiguousNameCeiling, resolveValueRefsEnabled } from '../index-settings';
import { CodeGraphPackageVersion } from '../mcp/version';

export const engine = {
  cli: CodeGraphPackageVersion,
  extraction: EXTRACTION_VERSION,
  schema: CURRENT_SCHEMA_VERSION,
  search: 1,
  resolutionInputs: 4,
  overlay: 2,
  baseFormat: 2,
  retirementContent: 2,
  ambiguousNameCeiling: resolveAmbiguousNameCeiling(process.env.CODEGRAPH_AMBIGUOUS_NAME_CEILING),
  settings: {
    CODEGRAPH_PARSE_TIMEOUT_MS: resolveParseTimeoutMs(process.env.CODEGRAPH_PARSE_TIMEOUT_MS),
    CODEGRAPH_VALUE_REFS: resolveValueRefsEnabled(process.env.CODEGRAPH_VALUE_REFS),
  },
};

export const engineId = JSON.stringify(engine);
export const engineHash = createHash('sha256').update(engineId).digest('hex');
