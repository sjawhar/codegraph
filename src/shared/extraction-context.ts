import { createHash } from 'node:crypto';
import { getSupportedLanguages } from '../extraction/grammars';
import { kernelRoutes } from '../extraction/kernel';
import { getKernel } from '../extraction/kernel/loader';
import { extractionParseOptions } from '../extraction/parse-budget';
import { loadExtensionOverrides } from '../project-config';

export interface ExtractionParseInput {
  /** The input's place in the hashed object: a top-level key, or `group.key`. */
  readonly name: string;
  /** Whether the first digest version (`legacy`, before the parser options) hashed it. */
  readonly legacy: boolean;
  readonly read: (root: string) => unknown;
}

/** The languages the native parser extracts in this process, sorted. */
const kernelLanguages = () => getSupportedLanguages().filter(kernelRoutes).sort();

/**
 * The parse inputs: configuration that extraction reads and that can change what a file parses to while its
 * bytes stay the same. `base build` and `base update` hash exactly these, in this order, into the manifest's
 * `extractionContextDigest`; a parent whose digest differs refuses the update with `extraction_context`.
 *
 * Not listed: inputs that a base compares one file at a time before it parses that file again, and reparses
 * the file when they differ (src/shared/base-reuse.ts:54). Those are the per-file signature that
 * `ExtractionOrchestrator.extractionSignature` writes (src/extraction/index.ts:2644): the file's extension
 * mapping, its detected language with the Shopify theme markers (src/extraction/grammars.ts:264 and :608), and
 * the framework extractors that apply to it, from framework detection (src/extraction/index.ts:2604) and the
 * app dependency gate (src/extraction/index.ts:2636). Scope inputs (`include`, `exclude`, `includeIgnored`,
 * ignore files) decide which paths are parsed, not what a path parses to.
 */
export const EXTRACTION_PARSE_INPUTS: readonly ExtractionParseInput[] = [
  // codegraph.json `extensions`: loadExtensionOverrides, src/project-config.ts:410; extraction maps a file's
  // extension through it in detectLanguage, src/extraction/grammars.ts:612.
  { name: 'extensions', legacy: true, read: root => Object.entries(loadExtensionOverrides(root)).sort(([a], [b]) => a.localeCompare(b)) },
  // The native parser's contract version: getKernel, src/extraction/kernel/loader.ts:148, loads the binary
  // that CODEGRAPH_KERNEL_PATH names first, src/extraction/kernel/loader.ts:109.
  { name: 'kernel.version', legacy: true, read: () => kernelLanguages().length ? getKernel()?.contractInfo().kernelVersion : undefined },
  // The languages the native parser extracts: kernelRoutes, src/extraction/kernel/index.ts:217, from
  // CODEGRAPH_KERNEL_LANGS (src/extraction/kernel/index.ts:207), CODEGRAPH_KERNEL
  // (src/extraction/kernel/loader.ts:175) and the loaded binary's languages (src/extraction/kernel/loader.ts:162).
  { name: 'kernel.languages', legacy: true, read: kernelLanguages },
  // CODEGRAPH_PARSE_TIMEOUT_MS: extractionParseOptions, src/extraction/parse-budget.ts:47.
  { name: 'options.parseTimeoutMs', legacy: false, read: () => extractionParseOptions().parseTimeoutMs },
  // CODEGRAPH_VALUE_REFS: extractionParseOptions, src/extraction/parse-budget.ts:48.
  { name: 'options.valueReferences', legacy: false, read: () => extractionParseOptions().valueReferences },
];

export function extractionContextDigest(root: string, version: 'current' | 'legacy' = 'current'): string {
  const context: Record<string, unknown> = {};
  for (const input of EXTRACTION_PARSE_INPUTS) {
    if (version === 'legacy' && !input.legacy) continue;
    const [group, key] = input.name.split('.') as [string, string | undefined];
    if (key === undefined) context[group] = input.read(root);
    else ((context[group] ??= {}) as Record<string, unknown>)[key] = input.read(root);
  }
  // With no language routed to it, the native parser parses nothing, and the context names no kernel.
  const kernel = context.kernel as { languages?: unknown[] } | undefined;
  if (kernel && kernel.languages?.length === 0) context.kernel = null;
  return createHash('sha256').update(JSON.stringify(context)).digest('hex');
}
