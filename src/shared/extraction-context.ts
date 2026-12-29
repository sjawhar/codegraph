import { createHash } from 'node:crypto';
import { getSupportedLanguages } from '../extraction/grammars';
import { kernelRoutes } from '../extraction/kernel';
import { getKernel } from '../extraction/kernel/loader';
import { loadExtensionOverrides } from '../project-config';

export function extractionContextDigest(root: string): string {
  const kernelLanguages = getSupportedLanguages().filter(kernelRoutes).sort();
  const context = {
    extensions: Object.entries(loadExtensionOverrides(root)).sort(([a], [b]) => a.localeCompare(b)),
    kernel: kernelLanguages.length ? { version: getKernel()?.contractInfo().kernelVersion, languages: kernelLanguages } : null,
  };
  return createHash('sha256').update(JSON.stringify(context)).digest('hex');
}
