/** Scratch probe v3 (C2RLRest, not for a branch): every resolver site that posts ('source-order',''), by route. */
import { afterAll, expect } from 'vitest';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';
import { ReferenceResolver } from '../src/resolution/index';

Error.stackTraceLimit = 80;
type Row = { count: number; producers: Set<number>; tests: Set<string> };
const sites = new Map<string, Row>();
const seen = new Set<unknown>();
type Probe = { resolutionProducers?: { dependencies?: unknown }; referenceDependencies?: { capture?: unknown; captureDeferred?: boolean }; replayPythonRoots?: unknown; replayContentClasses?: unknown };
const rproto = ReferenceResolver.prototype as unknown as { resolveFullIndex(...args: unknown[]): Promise<unknown> };
const resolveFullIndex = rproto.resolveFullIndex;
const running: Probe[] = [];
rproto.resolveFullIndex = async function (this: Probe, ...args: unknown[]) {
  running.push(this);
  seen.add(this);
  try { return await resolveFullIndex.apply(this, args); } finally { running.splice(running.lastIndexOf(this), 1); }
};
function routeOf(capture: unknown): string {
  for (const r of [...running].reverse()) {
    if (r.resolutionProducers?.dependencies === capture) return 'base';
    if (r.referenceDependencies?.capture === capture) {
      const kind = 'captureDeferred' in r.referenceDependencies ? 'keyed' : 'exact-replay';
      return `${kind}${r.replayPythonRoots ? '+stagedRoots' : ''}${r.replayContentClasses ? '+stagedClasses' : ''}`;
    }
  }
  for (const r of seen as Set<Probe>) {
    if (r.resolutionProducers?.dependencies === capture) return 'base(outside resolveFullIndex)';
    if (r.referenceDependencies?.capture === capture) return `${'captureDeferred' in r.referenceDependencies ? 'keyed' : 'exact-replay'}(outside resolveFullIndex)`;
  }
  return `unknown(running ${running.length})`;
}
const proto = ResolutionDependencyCapture.prototype as unknown as { read(kind: string, key: string, empty?: boolean): void };
const original = proto.read;
proto.read = function (this: { active?: { producer: number; dependencies?: unknown } }, kind: string, key: string, empty?: boolean) {
  if (kind === 'source-order' && this.active?.dependencies) {
    const frames = (new Error().stack ?? '').split('\n').slice(2)
      .map(line => line.trim())
      .filter(line => /\/src\//.test(line) && !/resolution-dependencies\.ts/.test(line))
      .map(line => line.replace(/^at /, '').replace(/\(?\S*\/src\//, 'src/').replace(/\)$/, ''));
    const site = `${routeOf(this)} | ${frames.slice(0, 7).join(' <- ')}`;
    let row = sites.get(site);
    if (!row) sites.set(site, (row = { count: 0, producers: new Set(), tests: new Set() }));
    row.count++;
    row.producers.add(this.active.producer);
    let test = '?';
    try { test = expect.getState().currentTestName ?? '?'; } catch { /* outside a test */ }
    row.tests.add(test.slice(0, 160));
  }
  return original.call(this, kind, key, empty);
};

afterAll(() => {
  const rows = [...sites].map(([site, row]) => ({ site, count: row.count, producers: row.producers.size, tests: [...row.tests].slice(0, 12) }));
  console.log(`SOURCE-ORDER-PROBE3 ${JSON.stringify({ rows })}`);
});
