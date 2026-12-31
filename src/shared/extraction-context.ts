import { createHash } from 'node:crypto';
import { getSupportedLanguages } from '../extraction/grammars';
import { kernelRoutes } from '../extraction/kernel';
import { getKernel } from '../extraction/kernel/loader';
import { extractionParseOptions } from '../extraction/parse-budget';
import { loadExtensionOverrides } from '../project-config';

export function extractionContextDigest(root: string, version: 'current' | 'legacy' = 'current'): string {
  const languages = getSupportedLanguages().filter(kernelRoutes).sort();
  const legacy = {
    extensions: Object.entries(loadExtensionOverrides(root)).sort(([a], [b]) => a.localeCompare(b)),
    kernel: languages.length ? { version: getKernel()?.contractInfo().kernelVersion, languages } : null,
  };
  const context = version === 'legacy' ? legacy : { ...legacy, options: extractionParseOptions() };
  return createHash('sha256').update(JSON.stringify(context)).digest('hex');
}
