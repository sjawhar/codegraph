import type { QueryBuilder } from '../db/queries';
import { isStoredOverSourceLimit } from '../file-limits';
import type { MaybeYield } from '../resolution/cooperative-yield';
import type { ResolutionContext } from '../resolution/types';
import type { DerivedPartitionUpdate } from './replay-derived-dependencies';
import { requirePatch } from './replay-patch-proof';
import { requireStable } from './replay-refusals';
import type { ScopedSynthesisInput } from './scoped-synthesis';
import type { DerivedRead } from './resolution-dependencies';

export const SYNTHESIS_MEMBERSHIP = {
  boundary: 'callback-input', pass: 'membership', partition: '',
  lookupKind: 'format', lookupKey: '1', empty: false,
} as const satisfies DerivedRead;

export const SYNTHESIS_MEMBER = 'member';

export interface SynthesisInputFile {
  members: Iterable<string>;
  reads: readonly DerivedRead[];
}

interface SynthesisMembershipInput {
  queries: Pick<QueryBuilder, 'getFileByPath'>;
  context: Pick<ResolutionContext, 'fileExists' | 'readFile'>;
  priorReads: ScopedSynthesisInput['prior'];
  changedFiles: Iterable<string>;
  changedLookups: ScopedSynthesisInput['changedLookups'];
  onYield: MaybeYield;
}

/** Update membership only where a source's own or imported contributions could change. */
export async function planScopedSynthesisMembership(
  input: SynthesisMembershipInput, evaluate: (file: string, source: string) => SynthesisInputFile,
) {
  const { boundary, pass, lookupKind, lookupKey } = SYNTHESIS_MEMBERSHIP;
  const { context, onYield, priorReads, queries } = input;
  const [format, extra] = priorReads.byPartition(boundary, pass, '');
  requirePatch(format && !extra && format.lookupKind === lookupKind && format.lookupKey === lookupKey && !format.empty,
    'unproved-synthesis-input-membership');

  const affected = new Set(input.changedFiles);
  const owners = new Set(affected);
  const sought = new Set<string>();
  function select(kind: string, key: string, onlyChangedExistence = false): void {
    const address = JSON.stringify([kind, key]);
    if (sought.has(address)) return;
    sought.add(address);
    let exists: boolean | undefined;
    for (const read of priorReads.byLookup(boundary, pass, kind, key)) {
      if (onlyChangedExistence) {
        exists ??= context.fileExists(key);
        if (read.empty === !exists) continue;
      }
      owners.add(read.partition);
    }
  }
  // Seek the actual file contacts before checking whether any parent directory
  // probe changed. The same address can occur in both groups.
  const directories = new Set<string>();
  for (const { kind, key } of input.changedLookups) {
    select(kind, key);
    if (kind === 'graph-file') owners.add(key);
    if (kind !== 'path-exists') continue;
    for (let end = key.lastIndexOf('/'); end > 0; end = key.lastIndexOf('/', end - 1)) {
      directories.add(key.slice(0, end));
    }
  }
  for (const directory of directories) select('path-exists', directory, true);

  const partitions: DerivedPartitionUpdate[] = [];
  const members = new Set<string>();
  for (const file of owners) {
    const pause = onYield();
    if (pause) await pause;
    const previous = [...priorReads.byPartition(boundary, pass, file)];
    for (const read of previous) if (read.lookupKind === SYNTHESIS_MEMBER) affected.add(read.lookupKey);
    let current: SynthesisInputFile | undefined;
    const row = queries.getFileByPath(file);
    const source = row ? context.readFile(file) : null;
    // A file over the source size limit reads as null by design; the full pass
    // reads it as no content and takes no member and no read from it.
    if (row && (source !== null || !isStoredOverSourceLimit(row))) {
      requireStable(source !== null, 'unreadable-required-input');
      current = evaluate(file, source);
      requirePatch(!current.reads.some(read => read.lookupKind === 'source-order' ||
        read.lookupKind === 'workspace-manifest-inventory' || read.lookupKind === 'project-package-inventory'),
        'global-synthesis-reads: input-membership');
      for (const member of current.members) {
        affected.add(member);
        members.add(member);
      }
    }
    if (previous.length || current?.reads.length) {
      partitions.push({ boundary, pass, partition: file, reads: current?.reads ?? [] });
    }
  }

  const updates = new Map<string, boolean>();
  for (const file of affected) {
    if (!queries.getFileByPath(file)) {
      updates.set(file, false);
      continue;
    }
    let retained = members.has(file);
    if (!retained) {
      for (const read of priorReads.byLookup(boundary, pass, SYNTHESIS_MEMBER, file)) {
        if (owners.has(read.partition)) continue;
        retained = true;
        break;
      }
    }
    updates.set(file, retained);
  }
  return { partitions, updates };
}
