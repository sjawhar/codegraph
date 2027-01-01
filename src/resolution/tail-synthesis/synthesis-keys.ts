/**
 * The `synthesis-key` read kind (INFRA-6812 R9, ruling 216): ONE registry of the
 * keys a synthesis pass's reader posts for what it looks up in its own file, and
 * the keys a changed node row or path touches. A stored `synthesis-key` read of a
 * partition is met when the change touches its full key, so an edit re-runs only
 * the readers whose look-ups it can change (contract: c4 `key-contract.md`).
 *
 * Full key = pass + U+001F + family key; family key = `<family>:` + JSON of its
 * parts. Family modules import little: `shared/replay-synthesis-inputs.ts`
 * imports this registry at load, and a cycle through `callback-synthesizer.ts`
 * breaks at module load.
 */
import type { QueryBuilder } from '../../db/queries';
import type { Node } from '../../types';
import type { CapturedView } from '../synthesis-pass-evaluators';
import type { ResolutionContext } from '../types';
import { ROUTE_PREFIX_FAMILIES } from './route-prefix-keys';

export const SYNTHESIS_KEY_KIND = 'synthesis-key';

/** A pass's full `synthesis-key` key for one family key. */
export function synthesisKey(pass: string, familyKey: string): string {
  return pass + '\u001f' + familyKey;
}

/** A family key: `<family>:` + the JSON of its parts. */
export function familyKey(family: string, parts: readonly unknown[]): string {
  return family + ':' + JSON.stringify(parts);
}

export interface SynthesisKeyFamily {
  /** The SYNTH_PASSES name whose reader posts this family's keys. */
  readonly pass: string;
  /** 'route-prefix', 'route-literal', 'nuxt-tag', 'workspace-dir', 'tauri-app-root', 'js-callee', C++ families. */
  readonly family: string;
  /** Family keys one changed node row touches. Called for the old row and for the new row separately. Pure. */
  touchedByRow?(row: Node): Iterable<string>;
  /** Family keys one changed path touches (each end of a rename, an added or removed path, a path that enters or leaves the indexed set). Pure. */
  touchedByPath?(path: string): Iterable<string>;
}

/** THE list of key families. Tests enumerate it at run time. */
export const SYNTHESIS_KEY_FAMILIES: readonly SynthesisKeyFamily[] = [
  ...ROUTE_PREFIX_FAMILIES,
];

/** Full `synthesis-key` keys of the change: every family, every old and new row, every changed path. */
export function touchedSynthesisKeys(rows: Iterable<Node>, paths: Iterable<string>): string[] {
  const keys = new Set<string>();
  const rowList = [...rows];
  const pathList = [...paths];
  for (const family of SYNTHESIS_KEY_FAMILIES) {
    if (family.touchedByRow) {
      for (const row of rowList) for (const key of family.touchedByRow(row)) keys.add(synthesisKey(family.pass, key));
    }
    if (family.touchedByPath) {
      for (const path of pathList) for (const key of family.touchedByPath(path)) keys.add(synthesisKey(family.pass, key));
    }
  }
  return [...keys];
}

/** Post `synthesis-key` reads of `pass` in the active partition, for keys known after a look-up ran. */
export function postSynthesisKeys(view: CapturedView, pass: string, familyKeys: Iterable<string>): void {
  for (const key of familyKeys) view.reads.read(SYNTHESIS_KEY_KIND, synthesisKey(pass, key));
}

/**
 * A reader's keyed look-up: post each family key as a `synthesis-key` read of the
 * active partition, then run `lookup` with no read recorded. `lookup` uses index
 * range or exact queries only; it never builds a table or scans a population.
 */
export function lookUpSynthesisKeys<T>(view: CapturedView, pass: string, familyKeys: Iterable<string>,
  lookup: (queries: QueryBuilder, ctx: ResolutionContext) => T): T {
  postSynthesisKeys(view, pass, familyKeys);
  return view.reads.lookUp(() => lookup(view.queries, view.ctx));
}
