import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ExtractionOrchestrator } from '../extraction';
import { getSupportedLanguages, SHOPIFY_THEME_MARKERS } from '../extraction/grammars';
import { kernelRoutes } from '../extraction/kernel';
import { getKernel } from '../extraction/kernel/loader';
import { loadExtensionOverrides } from '../project-config';
import type { Snapshot } from './snapshot';

export function extractionContextDigest(root: string, inputs: Snapshot, orchestrator: ExtractionOrchestrator): string {
  const directories = new Set(['']);
  for (const [file] of inputs.inputs) {
    for (let slash = file.lastIndexOf('/'); slash >= 0; slash = file.lastIndexOf('/', slash - 1)) {
      const dir = file.slice(0, slash);
      if (directories.has(dir)) break;
      directories.add(dir);
    }
  }
  const ordered = [...directories].sort();
  const themes: string[] = [];
  for (const directory of ordered) {
    const absolute = path.join(root, directory);
    if (SHOPIFY_THEME_MARKERS.some(marker => fs.existsSync(path.join(absolute, marker)))) themes.push(directory);
  }
  const kernelLanguages = getSupportedLanguages().filter(kernelRoutes).sort();
  const context = {
    extensions: Object.entries(loadExtensionOverrides(root)).sort(([a], [b]) => a.localeCompare(b)),
    themes,
    frameworks: orchestrator.extractionFrameworkContext(ordered),
    kernel: kernelLanguages.length ? { version: getKernel()?.contractInfo().kernelVersion, languages: kernelLanguages } : null,
  };
  return createHash('sha256').update(JSON.stringify(context)).digest('hex');
}
