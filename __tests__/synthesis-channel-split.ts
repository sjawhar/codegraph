/**
 * Shared check for the channel passes split in place for INFRA-6812 R9 (D6,
 * PR c4): a pass's per-channel function, given only the files that hold that
 * channel's sites, gives that channel's edges of the pass's own run, and reads
 * the text of no other file. A scoped re-run passes a channel only the files
 * its stored reads name plus the changed files, so a channel that needs another
 * file's text would re-run wrong.
 */
import { expect } from 'vitest';
import type { CodeGraph } from '../src';
import type { QueryBuilder } from '../src/db/queries';
import { SYNTH_PASSES, type ChannelEdge, type ChannelSite } from '../src/resolution/callback-synthesizer';
import type { ResolutionContext } from '../src/resolution/types';
import type { Edge } from '../src/types';

/** The index's queries and the resolver's context, as the synthesis passes get them. */
export function indexedView(cg: CodeGraph): { queries: QueryBuilder; ctx: ResolutionContext } {
  const internal = cg as unknown as { queries: QueryBuilder; resolver: { getResolutionContext(): ResolutionContext } };
  return { queries: internal.queries, ctx: internal.resolver.getResolutionContext() };
}

/** `ctx`, except that reading the text of a file outside `files` throws. */
export function readingOnly(ctx: ResolutionContext, files: readonly string[]): ResolutionContext {
  const allowed = new Set(files);
  return new Proxy(ctx, {
    get(target, prop) {
      if (prop === 'readFile') {
        return (file: string) => {
          if (!allowed.has(file)) throw new Error(`read ${file}, outside the channel's site files ${JSON.stringify(files)}`);
          return target.readFile(file);
        };
      }
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** The pass's own run: its `SYNTH_PASSES` entry over the index. */
export async function passRun(pass: string, cg: CodeGraph): Promise<Edge[]> {
  const def = SYNTH_PASSES.find((p) => p.name === pass);
  if (!def) throw new Error(`no synthesis pass ${pass}`);
  const { queries, ctx } = indexedView(cg);
  return def.run(queries, ctx, async () => {});
}

/**
 * Each channel found by `scan` over `domain`, given only its site files (every
 * other file unreadable), gives edges that together are exactly the pass's run,
 * and at least `minChannels` channels give edges.
 */
export function expectChannelsFromSiteFiles<S extends ChannelSite>(options: {
  ctx: ResolutionContext;
  domain: readonly string[];
  scan: (file: string, ctx: ResolutionContext) => readonly S[];
  channel: (key: string, files: readonly string[], ctx: ResolutionContext) => readonly ChannelEdge[];
  run: readonly Edge[];
  minChannels: number;
}): void {
  const { ctx, domain, scan, channel, run, minChannels } = options;
  const keyFiles = new Map<string, string[]>();
  for (const file of domain) {
    for (const site of scan(file, ctx)) {
      const files = keyFiles.get(site.key) ?? [];
      if (!files.includes(file)) files.push(file);
      keyFiles.set(site.key, files);
    }
  }
  const fromSites: string[] = [];
  let withEdges = 0;
  for (const [key, files] of keyFiles) {
    const edges = channel(key, files, readingOnly(ctx, files));
    if (edges.length > 0) withEdges++;
    for (const { edge } of edges) fromSites.push(JSON.stringify(edge));
  }
  expect(run.length, 'the pass emits edges on this fixture').toBeGreaterThan(0);
  expect(withEdges, `channels with edges among ${JSON.stringify([...keyFiles])}`).toBeGreaterThanOrEqual(minChannels);
  expect(fromSites.sort()).toEqual(run.map((edge) => JSON.stringify(edge)).sort());
}
