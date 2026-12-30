import type * as Coordinates from './replay-bundle-coordinates';

let loaded: typeof Coordinates | undefined;

// The usual attached read path has no replay order receipts. Vitest replaces
// this module with static imports so its transform can load the source readers.
export function replayOrderReaders(): typeof Coordinates {
  return (loaded ??= require('./replay-bundle-coordinates') as typeof Coordinates);
}
