/**
 * The `route-prefix` key family (ruling 216) of the SvelteKit route-table readers,
 * svelteKitLinkEdges and svelteKitPageEdges. A table route (`inSvelteKitTable`)
 * under app root R is filed at each of its addresses (`svelteKitRouteAddresses`);
 * for an address `a` with n segments and static prefix P (its literal segments
 * before the first parameter), the route touches:
 *
 * - `["root", R]`: any table route of R (the link reader's "is R an app root").
 * - `["address", R, a]`: each address it can be filed under, whether or not it wins it.
 * - `["prefix", R, n, P]`: each address with a parameter.
 * - `["open", R, n, Q]`: each address with a parameter, for each proper prefix Q of P.
 *
 * The page reader posts only `address` keys, so its family touches only those.
 * Pure functions of the row; no import of the synthesizer (see synthesis-keys.ts).
 */
import type { Node } from '../../types';
import { appRootFor } from '../frameworks/expo-router';
import { inSvelteKitTable, svelteKitRouteAddresses } from '../frameworks/sveltekit-router';
import type { SynthesisKeyFamily } from './synthesis-keys';

export const ROUTE_PREFIX_FAMILY = 'route-prefix';

export type RoutePrefixParts =
  | readonly ['root', string]
  | readonly ['address', string, string]
  | readonly ['prefix' | 'open', string, number, readonly string[]];

/** The family key of one `route-prefix` key. */
export function routePrefixKey(parts: RoutePrefixParts): string {
  return ROUTE_PREFIX_FAMILY + ':' + JSON.stringify(parts);
}

/** The literal segments of a route address before its first parameter. */
export function staticPrefix(segs: readonly string[]): string[] {
  const first = segs.findIndex(seg => seg.startsWith(':'));
  return segs.slice(0, first < 0 ? segs.length : first);
}

/** Every `route-prefix` key a table route row touches (none for a row the table does not hold). */
export function* routePrefixKeysOfRow(row: Node, addressesOnly = false): Generator<string> {
  if (!inSvelteKitTable(row)) return;
  const root = appRootFor(row.filePath);
  if (!addressesOnly) yield routePrefixKey(['root', root]);
  for (const address of svelteKitRouteAddresses(row.name)) {
    yield routePrefixKey(['address', root, address]);
    if (addressesOnly || !address.includes(':')) continue;
    const segs = address.split('/').slice(1);
    const prefix = staticPrefix(segs);
    yield routePrefixKey(['prefix', root, segs.length, prefix]);
    for (let k = 0; k < prefix.length; k++) yield routePrefixKey(['open', root, segs.length, prefix.slice(0, k)]);
  }
}

export const ROUTE_PREFIX_FAMILIES: readonly SynthesisKeyFamily[] = [
  { pass: 'svelteKitLinkEdges', family: ROUTE_PREFIX_FAMILY, touchedByRow: row => routePrefixKeysOfRow(row) },
  { pass: 'svelteKitPageEdges', family: ROUTE_PREFIX_FAMILY, touchedByRow: row => routePrefixKeysOfRow(row, true) },
];
